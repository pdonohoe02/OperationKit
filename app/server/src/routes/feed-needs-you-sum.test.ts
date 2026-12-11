// obj 902670 — the Feed and the Needs you badge add up.
//
// The badge (GET /api/decisions/queue/count) counts every open decision a person can answer, on any
// card. The Feed (GET /api/loops/feed) only lists loops, so on 2026-12-08 it showed nothing needing
// the owner while the badge said 7: the decisions sat on cards linked to no loop. Now the Feed's
// first page carries `decisions` = the badge's own list split in two: `on_loops` (shown on a
// "Needs a decision" row) and `outside` (everything else). Read through both real routes on a real
// initDb() database, for an admin and for a member:
//
//     on_loops + outside === the badge, id for id
//
// including the cases that made the two pages disagree: a card in no loop, a card in a closed or
// dropped loop, a finished card still linked to an open loop, a loop with several decisions, and a
// member who can see a loop but cannot answer every decision on it.
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import http from 'http'
import express from 'express'
import cookieParser from 'cookie-parser'
import jwt from 'jsonwebtoken'

vi.mock('node-pty', () => ({ spawn: () => { throw new Error('node-pty is not available in this test') } }))

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-feed-needs-you-sum-'))
process.env.DB_PATH = path.join(TMP, 'db.sqlite')
process.env.JWT_SECRET = 'test-secret-feed-needs-you-sum-xxxxxxxx'
process.env.TRANSCRIPT_DIR = TMP
process.env.AGENT_FILES_DIR = fs.mkdtempSync(path.join(TMP, 'agents-'))
process.env.AGENT_CHAT_BUILTINS = '0'

const { getDb, initDb } = await import('../db/index.js')
const { default: decisionsRouter } = await import('./decisions.js')
const { default: loopsRouter, setLoopBotDepsForTest } = await import('./loops.js')
const { agentKeyGuard } = await import('../middleware/agent-key-guard.js')
type Loose = any

const A = 'ws-alpha'
const B = 'ws-bravo'
const ADMIN = 1
const MEMBER = 2 // member of A, sees every loop in A, answers only decisions on their own cards

let server: http.Server
let base: string
const d: Record<string, number> = {}
const l: Record<string, number> = {}

const cookie = (id: number) => ({
  Cookie: `token=${jwt.sign({ id, username: `user${id}`, role: id === ADMIN ? 'admin' : 'member' }, process.env.JWT_SECRET as string, { expiresIn: '1h' })}`,
})
async function get(as: number, url: string): Promise<{ status: number; json: Loose }> {
  const res = await fetch(`${base}${url}`, { headers: cookie(as) })
  return { status: res.status, json: (await res.json()) as Loose }
}

function card(workspace: string, owner: number, status = 'working'): number {
  return Number(getDb().prepare(
    `INSERT INTO objectives (title, description, workspace, status, type, category, created_by, assigned_user_id, origin, updated_at)
     VALUES ('Card', '', ?, ?, 'task', 'general', ?, ?, 'manual', datetime('now'))`,
  ).run(workspace, status, owner, owner).lastInsertRowid)
}
function loop(title: string, state: 'open' | 'review' | 'closed' | 'dropped', workspace = A, owner = 'dev-bot'): number {
  const at = new Date().toISOString()
  return Number(getDb().prepare(
    `INSERT INTO loops (workspace, title, goal, state, owner_bot, requested_by_user_id, origin_kind, last_activity_at, created_at, updated_at)
     VALUES (?, ?, 'A goal', ?, ?, ?, 'manual', ?, ?, ?)`,
  ).run(workspace, title, state, owner, ADMIN, at, at, at).lastInsertRowid)
}
const link = (loopId: number, cardId: number) => getDb().prepare('INSERT INTO loop_cards (objective_id, loop_id) VALUES (?, ?)').run(cardId, loopId)
const OPTIONS = '[{"key":"A","label":"Yes"},{"key":"B","label":"No"}]'
function decide(on: { card?: number; loop?: number }, workspace = A, state = 'open'): number {
  return Number(getDb().prepare(
    `INSERT INTO decisions (objective_id, loop_id, workspace, source, state, question, options) VALUES (?, ?, ?, 'worker', ?, 'Which way do we go?', ?)`,
  ).run(on.card ?? null, on.loop ?? null, workspace, state, OPTIONS).lastInsertRowid)
}
const sorted = (xs: number[]) => [...xs].sort((a, b) => a - b)

/** Both routes, read as one person; asserts the sum and returns the parts. */
async function bothPages(as: number, feedQuery = '') {
  const badge = await get(as, '/api/decisions/queue/count')
  const feed = await get(as, `/api/loops/feed${feedQuery}`)
  expect(badge.status).toBe(200)
  expect(feed.status).toBe(200)
  const split = feed.json.decisions as { total: number; on_loops: number[]; outside: number[] }
  // The acceptance line of this card: decisions on loops + decisions outside loops = the badge.
  expect(split.on_loops.length + split.outside.length).toBe(badge.json.count)
  expect(split.total).toBe(badge.json.count)
  expect(sorted([...split.on_loops, ...split.outside])).toEqual(sorted(badge.json.ids))
  // No decision is in both halves.
  expect(new Set([...split.on_loops, ...split.outside]).size).toBe(split.on_loops.length + split.outside.length)
  // What the "Needs a decision" rows count is exactly the on-loops half.
  const shown = (feed.json.pinned as Loose[]).reduce((n, row) => n + row.open_decisions, 0)
  expect(shown).toBe(split.on_loops.length)
  return { badge: badge.json, feed: feed.json, split }
}

beforeAll(async () => {
  initDb()
  const db = getDb()
  db.prepare(`INSERT OR REPLACE INTO users (id, username, password_hash, role) VALUES (1, 'user1', 'x', 'admin'), (2, 'user2', 'x', 'member')`).run()
  for (const ws of [A, B]) db.prepare('INSERT OR IGNORE INTO workspaces (slug, name) VALUES (?, ?)').run(ws, ws)
  db.prepare(`INSERT INTO user_workspaces (user_id, workspace, role, objective_visibility) VALUES (?, ?, 'member', 'all')`).run(MEMBER, A)
  db.prepare(`INSERT INTO settings (key, value) VALUES ('loops_enabled', '1') ON CONFLICT(key) DO UPDATE SET value = '1'`).run()
  setLoopBotDepsForTest({
    installedBotSlugs: () => ['dev-bot', 'other-bot'],
    botWorkspaceAllowlist: () => null,
    botMayUseWorkspace: () => true,
  })

  // Outside any loop (the 2026-12-08 case), in two workspaces.
  d.noLoopA = decide({ card: card(A, ADMIN) })
  d.noLoopB = decide({ card: card(B, ADMIN) }, B)
  // An open loop with two decisions on two cards, and one the member owns.
  l.open = loop('Open loop', 'open')
  const c1 = card(A, ADMIN); link(l.open, c1); d.open1 = decide({ card: c1 })
  const c2 = card(A, ADMIN); link(l.open, c2); d.open2 = decide({ card: c2 })
  const cm = card(A, MEMBER); link(l.open, cm); d.openMember = decide({ card: cm })
  // A decision on a loop as a whole, in review.
  l.review = loop('Review loop', 'review', A, 'other-bot')
  d.loopOnly = decide({ loop: l.review })
  // Cards in a closed and in a dropped loop: on the badge, not on any Feed row.
  l.closed = loop('Closed loop', 'closed')
  const c3 = card(A, ADMIN); link(l.closed, c3); d.inClosed = decide({ card: c3 })
  l.dropped = loop('Dropped loop', 'dropped')
  const c4 = card(A, ADMIN); link(l.dropped, c4); d.inDropped = decide({ card: c4 })
  // A finished card still linked to an open loop: not on the badge, so it must not pin its loop either.
  l.finishedOnly = loop('Open loop whose only ask is on a finished card', 'open')
  const c5 = card(A, ADMIN, 'done'); link(l.finishedOnly, c5); d.onDoneCard = decide({ card: c5 })
  // The member's own card outside any loop, and an answered decision (never counted anywhere).
  d.memberNoLoop = decide({ card: card(A, MEMBER) })
  d.answered = decide({ card: card(A, ADMIN) }, A, 'decided')

  const app = express()
  app.use(express.json())
  app.use(cookieParser())
  app.use(agentKeyGuard)
  app.use('/api/decisions', decisionsRouter)
  app.use('/api/loops', loopsRouter)
  server = http.createServer(app)
  await new Promise<void>(resolve => server.listen(0, resolve))
  const addr = server.address()
  base = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`
})

afterAll(async () => {
  setLoopBotDepsForTest(null)
  await new Promise<void>(resolve => server.close(() => resolve()))
  fs.rmSync(TMP, { recursive: true, force: true })
})

describe('Feed: decisions on loops + decisions outside loops = the Needs you badge (obj 902670)', () => {
  it('admin: the two halves are the badge, id for id', async () => {
    const { badge, feed, split } = await bothPages(ADMIN)
    expect(badge.count).toBe(9)
    expect(split.on_loops).toEqual(sorted([d.open1, d.open2, d.openMember, d.loopOnly]))
    // No loop, another workspace's no-loop card, a closed loop, a dropped loop, the member's no-loop card.
    expect(split.outside).toEqual(sorted([d.noLoopA, d.noLoopB, d.inClosed, d.inDropped, d.memberNoLoop]))
    expect(split.outside).not.toContain(d.onDoneCard)
    expect(split.outside).not.toContain(d.answered)
    // Two loops are pinned; the one with three decisions says 3, not 1.
    expect(feed.pinned_total).toBe(2)
    const rows = Object.fromEntries((feed.pinned as Loose[]).map(r => [r.id, r.open_decisions]))
    expect(rows).toEqual({ [l.open]: 3, [l.review]: 1 })
  })

  it('a loop whose only open decision is on a finished card is not pinned: the badge does not count it', async () => {
    const { feed } = await bothPages(ADMIN)
    expect((feed.pinned as Loose[]).map(r => r.id)).not.toContain(l.finishedOnly)
    expect((feed.loops as Loose[]).map(r => r.id)).toContain(l.finishedOnly)
  })

  it('member: sees the loop, but its row counts only the decision they can answer', async () => {
    const { badge, feed, split } = await bothPages(MEMBER)
    expect(badge.count).toBe(2)
    expect(split.on_loops).toEqual([d.openMember])
    expect(split.outside).toEqual([d.memberNoLoop])
    expect((feed.pinned as Loose[]).map(r => [r.id, r.open_decisions, r.decision?.id])).toEqual([[l.open, 1, d.openMember]])
    // The review loop holds a decision only its requester or an admin answers: listed, not pinned.
    expect((feed.loops as Loose[]).map(r => r.id)).toContain(l.review)
  })

  it('the page filters narrow the rows, never the split: it stays the badge', async () => {
    const all = await bothPages(ADMIN)
    for (const q of ['?owner_bot=other-bot', `?workspace=${B}`, '?requested_by=me']) {
      const badge = await get(ADMIN, '/api/decisions/queue/count')
      const feed = await get(ADMIN, `/api/loops/feed${q}`)
      expect(feed.status).toBe(200)
      expect(feed.json.decisions).toEqual(all.split)
      expect(feed.json.decisions.on_loops.length + feed.json.decisions.outside.length).toBe(badge.json.count)
    }
    const filtered = await get(ADMIN, '/api/loops/feed?owner_bot=other-bot')
    expect((filtered.json.pinned as Loose[]).map(r => r.id)).toEqual([l.review])
  })

  it('later pages carry no split (first page only, like pinned)', async () => {
    const first = await get(ADMIN, '/api/loops/feed?limit=1')
    expect(first.json.decisions.total).toBe(9)
    const next = await get(ADMIN, `/api/loops/feed?limit=1&cursor=${encodeURIComponent(first.json.next_cursor)}`)
    expect(next.status).toBe(200)
    expect(next.json.decisions).toBeNull()
  })

  it('a card that joins an open loop moves its decision from outside to on a loop; the sum holds', async () => {
    const before = await bothPages(ADMIN)
    const cardId = (getDb().prepare('SELECT objective_id FROM decisions WHERE id = ?').get(d.noLoopA) as { objective_id: number }).objective_id
    link(l.review, cardId)
    const after = await bothPages(ADMIN)
    expect(after.badge.count).toBe(before.badge.count)
    expect(after.split.on_loops).toContain(d.noLoopA)
    expect(after.split.outside).not.toContain(d.noLoopA)
    getDb().prepare('DELETE FROM loop_cards WHERE objective_id = ?').run(cardId)
  })

  it('with nothing outside a loop the outside half is empty (the Feed line is absent)', async () => {
    const db = getDb()
    const ids = [d.noLoopA, d.noLoopB, d.inClosed, d.inDropped, d.memberNoLoop]
    db.prepare(`UPDATE decisions SET state = 'decided' WHERE id IN (${ids.map(() => '?').join(',')})`).run(...ids)
    const { badge, split } = await bothPages(ADMIN)
    expect(badge.count).toBe(4)
    expect(split.outside).toEqual([])
    expect(split.on_loops).toHaveLength(4)
  })
})
