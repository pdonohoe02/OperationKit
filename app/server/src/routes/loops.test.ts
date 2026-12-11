import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import http from 'http'
import express from 'express'
import cookieParser from 'cookie-parser'
import jwt from 'jsonwebtoken'

/*
 * Loops REST API (obj 902218, card 2 of docs/design/LOOPS.md §5.1, §10).
 *
 * The REAL router behind the REAL agentKeyGuard, on a temp DB. What this file
 * proves:
 *   - kill switch: everything but GET /status is 403 loops_disabled until loops_enabled='1';
 *   - visibility: a loop outside the caller's view is a 404, never a 403
 *     (other workspace, own-cards member, key outside its list, as_bot whose
 *     bot may not work there);
 *   - bot writes: as_bot from a key only, checked (installed, allowed in the
 *     workspace); only the owner links / hands off / completes; a helper's post
 *     is a helper_reply; key id + label are recorded on the event;
 *   - close / send back / drop / reopen: a person in the browser who is a
 *     workspace admin or the person who asked; never a key or a bearer token;
 *   - duplicate guard: same idempotency key = the same loop; a near-identical
 *     open title is possible_duplicate until file_anyway;
 *   - unknown query params are a 400.
 */
// db/index.ts's import graph reaches node-pty; nothing here opens a terminal.
vi.mock('node-pty', () => ({ spawn: () => { throw new Error('node-pty is not available in this test') } }))

process.env.JWT_SECRET = 'test-secret-loops-routes-xxxxxxxxxx'
const TMP_DB = path.join(os.tmpdir(), `cc-loops-routes-${process.pid}-${Date.now()}.db`)
process.env.DB_PATH = TMP_DB
const TMP_AGENTS = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-loops-routes-agents-'))
process.env.AGENT_FILES_DIR = TMP_AGENTS
process.env.AGENT_CHAT_BUILTINS = '0'

const { initDb, getDb } = await import('../db/index.js')
const { default: loopsRouter, setLoopBotDepsForTest } = await import('./loops.js')
const { agentKeyGuard, requiredScope } = await import('../middleware/agent-key-guard.js')
const { createAgentKey } = await import('../lib/agent-keys.js')

const A = 'ws-alpha'
const B = 'ws-bravo'
const ADMIN = 1 // install admin
const WS_ADMIN = 2 // admin of A (workspace role), sees all of A
const MEMBER = 3 // member of A, sees all of A
const OWN = 4 // member of A, own cards only
const ONLY_B = 5 // member of B only

const BOT_LISTS: Record<string, string[] | null> = { 'dev-bot': null, 'legal-bot': [A], 'bravo-bot': [B] }

let server: http.Server
let baseUrl: string
const cards: Record<string, number> = {}

type Res = { status: number; json: Record<string, any> }

function token(as: number): string {
  const role = as === ADMIN ? 'admin' : 'member'
  return jwt.sign({ id: as, username: `user${as}`, role }, process.env.JWT_SECRET as string, { expiresIn: '1h' })
}
const asUser = (id: number) => ({ Cookie: `token=${token(id)}` })
const asBearer = (id: number) => ({ Authorization: `Bearer ${token(id)}` })

async function call(method: string, url: string, headers: Record<string, string>, body?: unknown): Promise<Res> {
  const res = await fetch(`${baseUrl}${url}`, {
    method,
    headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  })
  return { status: res.status, json: (await res.json().catch(() => ({}))) as Record<string, any> }
}

function card(key: string, workspace: string, owner: number, status = 'working', parent: number | null = null) {
  const r = getDb()
    .prepare(
      `INSERT INTO objectives (title, description, workspace, status, type, category, created_by, assigned_user_id, origin, parent_id, updated_at)
       VALUES (?, '', ?, ?, 'task', 'general', ?, ?, 'manual', ?, datetime('now'))`,
    )
    .run(key, workspace, status, owner, owner, parent)
  cards[key] = Number(r.lastInsertRowid)
  return cards[key]
}

function key(label: string, workspaces: string[] | null, scopes?: string[]): string {
  const issued = createAgentKey({ id: ADMIN, role: 'admin' }, { label, workspaces, ...(scopes ? { scopes } : {}) })
  if (!issued.ok) throw new Error(issued.error)
  return issued.key.token
}
const bearer = (t: string) => ({ Authorization: `Bearer ${t}` })

async function startLoop(as: Record<string, string>, body: Record<string, unknown>): Promise<Res> {
  return call('POST', '/api/loops', as, { workspace: A, owner_bot: 'dev-bot', goal: 'Every part is done', ...body })
}

let keyA: string
let keyB: string
let keyAll: string
let keyReadOnly: string

beforeAll(async () => {
  if (fs.existsSync(TMP_DB)) fs.unlinkSync(TMP_DB)
  initDb()
  const db = getDb()
  for (const [id, role] of [[ADMIN, 'admin'], [WS_ADMIN, 'member'], [MEMBER, 'member'], [OWN, 'member'], [ONLY_B, 'member']] as const) {
    db.prepare(`INSERT OR REPLACE INTO users (id, username, password_hash, role) VALUES (?, ?, 'x', ?)`).run(id, `user${id}`, role)
  }
  for (const ws of [A, B]) db.prepare(`INSERT OR IGNORE INTO workspaces (slug, name) VALUES (?, ?)`).run(ws, ws)
  const member = db.prepare(`INSERT INTO user_workspaces (user_id, workspace, role, objective_visibility) VALUES (?, ?, ?, ?)`)
  member.run(WS_ADMIN, A, 'admin', 'all')
  member.run(MEMBER, A, 'member', 'all')
  member.run(OWN, A, 'member', 'own')
  member.run(ONLY_B, B, 'member', 'all')

  setLoopBotDepsForTest({
    installedBotSlugs: () => Object.keys(BOT_LISTS),
    botWorkspaceAllowlist: slug => (slug in BOT_LISTS ? BOT_LISTS[slug] : []),
    botMayUseWorkspace: (slug, ws) => {
      const l = slug in BOT_LISTS ? BOT_LISTS[slug] : []
      return l === null || l.includes(ws)
    },
  })

  keyA = key('alpha connector', [A])
  keyB = key('bravo connector', [B])
  keyAll = key('no list', null)
  keyReadOnly = key('reader', [A], ['board:read'])

  const app = express()
  app.use(express.json())
  app.use(cookieParser())
  app.use(agentKeyGuard)
  app.use('/api/loops', loopsRouter)
  await new Promise<void>(resolve => { server = app.listen(0, () => resolve()) })
  const addr = server.address()
  baseUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`
})

afterAll(async () => {
  setLoopBotDepsForTest(null)
  await new Promise<void>(resolve => server.close(() => resolve()))
  try { fs.unlinkSync(TMP_DB) } catch { /* gone */ }
})

describe('kill switch', () => {
  it('every route but GET /status is 403 loops_disabled while loops_enabled is off (the seeded default)', async () => {
    expect((getDb().prepare("SELECT value FROM settings WHERE key = 'loops_enabled'").get() as { value: string }).value).toBe('0')
    for (const [m, u] of [['GET', '/api/loops'], ['GET', '/api/loops/summary'], ['GET', '/api/loops/feed'], ['POST', '/api/loops'], ['POST', '/api/loops/1/close']] as const) {
      const r = await call(m, u, asUser(ADMIN), m === 'POST' ? {} : undefined)
      expect(r.status, `${m} ${u}`).toBe(403)
      expect(r.json.code).toBe('loops_disabled')
    }
    // The one exception: the status probe the nav, bot page and card chips ask first, always a
    // 200, so an install with loops off logs no 403 on an ordinary page (obj 902222, 902255).
    const off = await call('GET', '/api/loops/status', asUser(MEMBER))
    expect(off.status).toBe(200)
    expect(off.json).toEqual({ enabled: false })
    expect((await call('GET', '/api/loops/status', {})).status).toBe(401)
    expect((await call('GET', '/api/loops/status?workspace=x', asUser(MEMBER))).status).toBe(400)
    expect((await call('GET', '/api/loops/by-card?ids=1', asUser(MEMBER))).status).toBe(403)
    getDb().prepare("UPDATE settings SET value = '1' WHERE key = 'loops_enabled'").run()
    expect((await call('GET', '/api/loops/status', asUser(MEMBER))).json).toEqual({ enabled: true })
  })
})

describe('starting a loop', () => {
  it('a member starts one for a bot; the server sets requester and origin', async () => {
    const r = await startLoop(asUser(MEMBER), { title: 'Knowledge base update', context: 'why', origin_why: 'asked in chat' })
    expect(r.status).toBe(201)
    expect(r.json).toMatchObject({ created: true, ref: expect.stringMatching(/^L-\d+$/) })
    expect(r.json.url).toMatch(/\/loops\/\d+$/)
    expect(r.json.loop).toMatchObject({ workspace: A, owner_bot: 'dev-bot', state: 'open', display_status: 'working', origin_kind: 'manual', requested_by: { id: MEMBER } })
    expect(r.json.loop.timeline.events[0]).toMatchObject({ kind: 'created', actor_type: 'person', actor: String(MEMBER) })
  })

  it('a person must name an owner bot, and that bot must be installed and allowed in the workspace', async () => {
    expect((await startLoop(asUser(MEMBER), { title: 'No owner', owner_bot: undefined })).status).toBe(400)
    const outside = await startLoop(asUser(MEMBER), { title: 'Wrong bot', owner_bot: 'bravo-bot' })
    expect(outside.status).toBe(403)
    expect(outside.json.code).toBe('not_allowed')
    const ghost = await startLoop(asUser(MEMBER), { title: 'Ghost bot', owner_bot: 'ghost-bot' })
    expect(ghost.status).toBe(403)
  })

  it('a non-member cannot start a loop in the workspace', async () => {
    const r = await startLoop(asUser(ONLY_B), { title: 'Sneaky' })
    expect(r.status).toBe(403)
    expect(r.json.code).toBe('not_allowed')
  })

  it('a near-identical open title is a possible duplicate until file_anyway', async () => {
    const dup = await startLoop(asUser(MEMBER), { title: 'Knowledge-base update' })
    expect(dup.status).toBe(409)
    expect(dup.json.code).toBe('possible_duplicate')
    expect(dup.json.possible_duplicate).toMatchObject({ title: 'Knowledge base update', ref: expect.stringMatching(/^L-/) })
    const anyway = await startLoop(asUser(MEMBER), { title: 'Knowledge-base update', file_anyway: true })
    expect(anyway.status).toBe(201)
  })

  it('the same idempotency key returns the same loop; reused for other work it is refused', async () => {
    const first = await startLoop(asUser(MEMBER), { title: 'Email setup for Acme', idempotency_key: 'k-email-1' })
    expect(first.status).toBe(201)
    const again = await startLoop(asUser(MEMBER), { title: 'Email setup for Acme', idempotency_key: 'k-email-1' })
    expect(again.status).toBe(200)
    expect(again.json).toMatchObject({ created: false, reused: true })
    expect(again.json.loop.id).toBe(first.json.loop.id)
    const other = await startLoop(asUser(MEMBER), { title: 'Something else entirely', idempotency_key: 'k-email-1' })
    expect(other.status).toBe(409)
    expect(other.json.code).toBe('idempotency_key_reused')
    // The raw key is never stored, only a fingerprint.
    const meta = getDb().prepare("SELECT meta FROM loop_events WHERE loop_id = ? AND kind = 'created'").get(first.json.loop.id) as { meta: string }
    expect(meta.meta).not.toContain('k-email-1')
    expect(JSON.parse(meta.meta).idem).toMatch(/^[0-9a-f]{40}$/)
  })

  it('card_ids are linked on create, and only cards the caller can open', async () => {
    const mine = card('own-card', A, OWN)
    const theirs = card('member-card', A, MEMBER)
    const hidden = await startLoop(asUser(OWN), { title: 'Own loop with a hidden card', card_ids: [theirs] })
    expect(hidden.status).toBe(404)
    expect(hidden.json.code).toBe('not_found')
    const ok = await startLoop(asUser(OWN), { title: 'Own loop', card_ids: [mine] })
    expect(ok.status).toBe(201)
    expect(ok.json.cards.linked).toEqual([mine])
  })
})

describe('reading: a loop outside your view is a 404, never a 403', () => {
  let loopId: number
  beforeAll(async () => {
    const r = await startLoop(asUser(MEMBER), { title: 'Cloudflare Access for the API' })
    loopId = r.json.loop.id
  })

  it('a member of another workspace gets 404 and does not see it in the feed', async () => {
    const r = await call('GET', `/api/loops/${loopId}`, asUser(ONLY_B))
    expect(r.status).toBe(404)
    expect(r.json.code).toBe('not_found')
    const feed = await call('GET', '/api/loops', asUser(ONLY_B))
    expect(feed.status).toBe(200)
    expect(feed.json.loops).toEqual([])
    // Same answer as a loop that does not exist at all.
    expect(r.json).toEqual({ error: `Loop ${loopId} not found`, code: 'not_found' })
    expect((await call('GET', '/api/loops/999999', asUser(ONLY_B))).json).toEqual({ error: 'Loop 999999 not found', code: 'not_found' })
  })

  it('an own-cards member sees loops they asked for or that link a card they can open — nothing else', async () => {
    expect((await call('GET', `/api/loops/${loopId}`, asUser(OWN))).status).toBe(404)
    const mine = card('own-card-2', A, OWN, 'done')
    const link = await call('POST', `/api/loops/${loopId}/cards`, asUser(MEMBER), { card_ids: [mine] })
    expect(link.status).toBe(200)
    const seen = await call('GET', `/api/loops/${loopId}`, asUser(OWN))
    expect(seen.status).toBe(200)
    expect(seen.json.cards.map((c: { id: number }) => c.id)).toEqual([mine])
    // A card they cannot open shows as a count, and its timeline item has no card id or body.
    const theirs = card('member-card-2', A, MEMBER)
    await call('POST', `/api/loops/${loopId}/cards`, asUser(MEMBER), { card_ids: [theirs] })
    const again = await call('GET', `/api/loops/${loopId}`, asUser(OWN))
    expect(again.json.hidden_cards).toBe(1)
    expect(again.json.cards.map((c: { id: number }) => c.id)).toEqual([mine])
    expect(again.json.card_counts.total).toBe(2)
    const hiddenItem = again.json.timeline.events.find((e: { kind: string; hidden_card?: boolean }) => e.kind === 'card_linked' && e.hidden_card)
    expect(hiddenItem).toBeTruthy()
    expect(hiddenItem.objective_id).toBeUndefined()
    expect(JSON.stringify(again.json)).not.toContain('member-card-2')
  })

  it('a listed key outside the workspace gets 404; inside it reads (unchanged by obj 902335)', async () => {
    expect((await call('GET', `/api/loops/${loopId}`, bearer(keyB))).status).toBe(404)
    const okA = await call('GET', `/api/loops/${loopId}`, bearer(keyA))
    expect(okA.status).toBe(200)
    // An explicit other workspace is refused by the guard, as on the board.
    expect((await call('GET', `/api/loops?workspace=${B}`, bearer(keyA))).status).toBe(403)
  })

  it('as_bot narrows the view to the bot\'s workspaces: a bot that may not work in A sees 404', async () => {
    expect((await call('GET', `/api/loops/${loopId}?as_bot=dev-bot`, bearer(keyA))).status).toBe(200)
    expect((await call('GET', `/api/loops/${loopId}?as_bot=bravo-bot`, bearer(keyA))).status).toBe(404)
    const ghost = await call('GET', `/api/loops?as_bot=ghost-bot`, bearer(keyA))
    expect(ghost.status).toBe(403)
    expect(ghost.json.code).toBe('bot_refused')
  })

  it('unknown query params are a 400 that lists the supported ones', async () => {
    const r = await call('GET', '/api/loops?parentId=3', asUser(MEMBER))
    expect(r.status).toBe(400)
    expect(r.json.code).toBe('unknown_params')
    expect(r.json.unknown_params).toEqual(['parentId'])
    expect(r.json.supported_params).toContain('owner_bot')
    expect((await call('GET', `/api/loops/${loopId}?foo=1`, asUser(MEMBER))).status).toBe(400)
    expect((await call('GET', '/api/loops?status=bogus', asUser(MEMBER))).status).toBe(400)
  })

  it('summary counts and status filters agree with the display status', async () => {
    const s = await call('GET', `/api/loops/summary?workspace=${A}`, asUser(MEMBER))
    expect(s.status).toBe(200)
    const working = await call('GET', `/api/loops?workspace=${A}&status=working&limit=50`, asUser(MEMBER))
    expect(working.json.loops.length).toBe(s.json.counts.working)
    expect(working.json.loops.every((l: { display_status: string }) => l.display_status === 'working')).toBe(true)
    // The loop with a working card that has a blocker needs the person.
    getDb().prepare('UPDATE objectives SET has_blockers = 1 WHERE id = ?').run(cards['member-card-2'])
    const needs = await call('GET', `/api/loops?workspace=${A}&status=needs_you`, asUser(MEMBER))
    expect(needs.json.loops.map((l: { id: number }) => l.id)).toContain(loopId)
    const s2 = await call('GET', `/api/loops/summary?workspace=${A}`, asUser(MEMBER))
    expect(s2.json.counts.needs_you).toBe(s.json.counts.needs_you + 1)
    expect(s2.json.needs_person).toBe(s2.json.counts.needs_you + s2.json.counts.review)
    getDb().prepare('UPDATE objectives SET has_blockers = 0 WHERE id = ?').run(cards['member-card-2'])
  })

  it('summary takes owner_bot: the counts of one bot\'s own loops (its Loops tab strip, obj 902222)', async () => {
    const started = await startLoop(asUser(MEMBER), { title: 'Contract template refresh for the summary test', owner_bot: 'legal-bot' })
    expect(started.status).toBe(201)
    const all = await call('GET', `/api/loops/summary?workspace=${A}`, asUser(MEMBER))
    const legal = await call('GET', `/api/loops/summary?workspace=${A}&owner_bot=legal-bot`, asUser(MEMBER))
    expect(legal.status).toBe(200)
    const feed = await call('GET', `/api/loops?workspace=${A}&owner_bot=legal-bot&status=active&limit=50`, asUser(MEMBER))
    expect(legal.json.active).toBe(feed.json.loops.length)
    expect(legal.json.active).toBeGreaterThanOrEqual(1)
    expect(legal.json.active).toBeLessThan(all.json.active)
    expect(feed.json.loops.every((l: { owner_bot: string }) => l.owner_bot === 'legal-bot')).toBe(true)
    expect((await call('GET', `/api/loops/summary?owner_bot=Not%20A%20Slug`, asUser(MEMBER))).status).toBe(400)
    await call('POST', `/api/loops/${started.json.loop.id}/drop`, asUser(MEMBER), { note: 'test loop' })
  })

  it('summary carries the same counts per owner bot, for the bot list labels (obj 902315)', async () => {
    const started = await startLoop(asUser(MEMBER), { title: 'Per-bot count check for the bot list', owner_bot: 'legal-bot' })
    expect(started.status).toBe(201)
    const all = await call('GET', `/api/loops/summary?workspace=${A}`, asUser(MEMBER))
    const legal = await call('GET', `/api/loops/summary?workspace=${A}&owner_bot=legal-bot`, asUser(MEMBER))
    const byOwner = all.json.by_owner as Record<string, { active: number; needs_you: number; review: number; closed: number }>
    expect(byOwner['legal-bot'].active).toBe(legal.json.active)
    expect(byOwner['legal-bot'].needs_you).toBe(legal.json.counts.needs_you)
    expect(byOwner['legal-bot'].review).toBe(legal.json.counts.review)
    expect(byOwner['legal-bot'].closed).toBe(legal.json.counts.closed)
    // Every active loop is counted under exactly one owner.
    expect(Object.values(byOwner).reduce((n, o) => n + o.active, 0)).toBe(all.json.active)
    expect(Object.keys(legal.json.by_owner)).toEqual(['legal-bot'])
    await call('POST', `/api/loops/${started.json.loop.id}/drop`, asUser(MEMBER), { note: 'test loop' })
  })

  it('the feed pages with next_before', async () => {
    const p1 = await call('GET', `/api/loops?workspace=${A}&limit=2`, asUser(MEMBER))
    expect(p1.json.loops).toHaveLength(2)
    expect(typeof p1.json.next_before).toBe('string')
    const p2 = await call('GET', `/api/loops?workspace=${A}&limit=2&before=${encodeURIComponent(p1.json.next_before)}`, asUser(MEMBER))
    const ids1 = p1.json.loops.map((l: { id: number }) => l.id)
    for (const l of p2.json.loops) expect(ids1).not.toContain(l.id)
  })

  // obj 902316: the Feed page's paged feed (services/loops/feed-page.test.ts covers the order).
  it('GET /feed pages with next_cursor, pins loops with an open decision, and never repeats them', async () => {
    const asked = await startLoop(asUser(MEMBER), { title: 'Pricing page refresh for the feed test' })
    const askedId = asked.json.loop.id
    getDb().prepare("INSERT INTO decisions (loop_id, workspace, source, state, question, options) VALUES (?, ?, 'bot', 'open', 'Raise Pro to $59?', '[{\"key\":\"A\",\"label\":\"Yes\"},{\"key\":\"B\",\"label\":\"No\"}]')").run(askedId, A)
    const p1 = await call('GET', `/api/loops/feed?workspace=${A}&limit=1`, asUser(MEMBER))
    expect(p1.status).toBe(200)
    expect(p1.json.limit).toBe(1)
    expect(p1.json.loops).toHaveLength(1)
    expect(p1.json.pinned.map((l: { id: number }) => l.id)).toEqual([askedId])
    expect(p1.json.pinned[0].decision).toMatchObject({ question: 'Raise Pro to $59?' })
    expect(p1.json.pinned_total).toBe(1)
    const seen = new Set<number>()
    let cursor: string | null = p1.json.next_cursor
    for (const l of p1.json.loops) seen.add(l.id)
    for (let i = 0; cursor && i < 50; i++) {
      const p = await call('GET', `/api/loops/feed?workspace=${A}&limit=1&cursor=${encodeURIComponent(cursor)}`, asUser(MEMBER))
      expect(p.status).toBe(200)
      expect(p.json.pinned).toBeNull()
      for (const l of p.json.loops) {
        expect(seen.has(l.id)).toBe(false)
        seen.add(l.id)
      }
      cursor = p.json.next_cursor
    }
    expect(cursor).toBeNull()
    expect(seen.has(askedId)).toBe(false)
    expect(seen.size).toBeGreaterThan(1)
    getDb().prepare('DELETE FROM decisions WHERE loop_id = ?').run(askedId)
  })

  it('GET /feed checks its params: unknown ones, a bad cursor and a limit past 50 are 400s', async () => {
    const unknown = await call('GET', '/api/loops/feed?status=open', asUser(MEMBER))
    expect(unknown.status).toBe(400)
    expect(unknown.json.code).toBe('unknown_params')
    expect(unknown.json.supported_params).toEqual(['workspace', 'owner_bot', 'requested_by', 'cursor', 'limit'])
    expect((await call('GET', '/api/loops/feed?cursor=nope', asUser(MEMBER))).status).toBe(400)
    expect((await call('GET', '/api/loops/feed?limit=51', asUser(MEMBER))).status).toBe(400)
    expect((await call('GET', '/api/loops/feed?limit=0', asUser(MEMBER))).status).toBe(400)
    expect((await call('GET', '/api/loops/feed?requested_by=someone', asUser(MEMBER))).status).toBe(400)
    expect((await call('GET', '/api/loops/feed?requested_by=me', asUser(MEMBER))).status).toBe(200)
  })

  it('GET /feed shows a member of another workspace nothing', async () => {
    // Same as GET /api/loops: a known workspace outside your view is an empty 200, not a leak.
    const r = await call('GET', `/api/loops/feed?workspace=${A}`, asUser(ONLY_B))
    expect(r.status).toBe(200)
    expect(r.json).toMatchObject({ loops: [], pinned: [], pinned_total: 0, next_cursor: null })
    const mine = await call('GET', '/api/loops/feed', asUser(ONLY_B))
    expect(mine.status).toBe(200)
    expect(mine.json.loops.every((l: { workspace: string }) => l.workspace === B)).toBe(true)
    expect(mine.json.pinned.every((l: { workspace: string }) => l.workspace === B)).toBe(true)
  })
})

describe('bot writes through a key (as_bot)', () => {
  let loopId: number
  beforeAll(async () => {
    const r = await startLoop(asUser(MEMBER), { title: 'Legal review of the contract' })
    loopId = r.json.loop.id
  })

  it('as_bot is for keys only: in the browser you act as yourself', async () => {
    const r = await call('POST', `/api/loops/${loopId}/updates`, asUser(MEMBER), { body: 'hi', as_bot: 'dev-bot' })
    expect(r.status).toBe(400)
    expect(r.json.code).toBe('as_bot_needs_key')
  })

  it('the owner bot posts an update; the key id and label are on the event', async () => {
    const r = await call('POST', `/api/loops/${loopId}/updates`, bearer(keyA), { body: 'Done: draft. Next: review.', as_bot: 'dev-bot' })
    expect(r.status).toBe(201)
    expect(r.json.kind).toBe('update')
    const e = getDb().prepare('SELECT actor_type, actor, meta FROM loop_events WHERE id = ?').get(r.json.event_id) as { actor_type: string; actor: string; meta: string }
    expect(e).toMatchObject({ actor_type: 'bot', actor: 'dev-bot' })
    expect(JSON.parse(e.meta)).toMatchObject({ key_label: 'alpha connector', acts_for_user_id: ADMIN })
  })

  it('a bot that is neither owner nor helper is refused; once a helper, its post is a helper_reply', async () => {
    const before = await call('POST', `/api/loops/${loopId}/updates`, bearer(keyA), { body: 'hello', as_bot: 'legal-bot' })
    expect(before.status).toBe(403)
    const add = await call('POST', `/api/loops/${loopId}/helpers`, bearer(keyA), { bot: 'legal-bot', as_bot: 'dev-bot' })
    expect(add.status).toBe(200)
    expect(add.json.added).toBe(true)
    const after = await call('POST', `/api/loops/${loopId}/updates`, bearer(keyA), { body: 'Clause 4 needs a change', as_bot: 'legal-bot' })
    expect(after.status).toBe(201)
    expect(after.json.kind).toBe('helper_reply')
  })

  it('a helper cannot link cards, hand off or complete; only the owner can', async () => {
    const c = card('legal-card', A, ADMIN)
    const link = await call('POST', `/api/loops/${loopId}/cards`, bearer(keyA), { card_ids: [c], as_bot: 'legal-bot' })
    expect(link.status).toBe(403)
    expect(link.json.code).toBe('not_owner')
    const hand = await call('POST', `/api/loops/${loopId}/handoff`, bearer(keyA), { to_bot: 'legal-bot', as_bot: 'legal-bot' })
    expect(hand.status).toBe(403)
    const ownerLink = await call('POST', `/api/loops/${loopId}/cards`, bearer(keyA), { card_ids: [c], as_bot: 'dev-bot' })
    expect(ownerLink.status).toBe(200)
    expect(ownerLink.json.linked).toEqual([c])
  })

  it('a card in another workspace is "not found" when linking', async () => {
    const other = card('bravo-card', B, ONLY_B)
    const r = await call('POST', `/api/loops/${loopId}/cards`, bearer(keyA), { card_ids: [other], as_bot: 'dev-bot' })
    expect(r.status).toBe(404)
  })

  it('a handoff target must pass the bot checks', async () => {
    const bad = await call('POST', `/api/loops/${loopId}/handoff`, bearer(keyA), { to_bot: 'bravo-bot', as_bot: 'dev-bot' })
    expect(bad.status).toBe(403)
    expect(bad.json.code).toBe('not_allowed')
    const good = await call('POST', `/api/loops/${loopId}/handoff`, bearer(keyA), { to_bot: 'legal-bot', note: 'It is legal work', as_bot: 'dev-bot' })
    expect(good.status).toBe(200)
    expect(good.json.loop.owner_bot).toBe('legal-bot')
    expect(good.json.loop.helpers).toContain('dev-bot')
  })

  it('complete: never a person, refused while a card is running, then the owner moves it to review', async () => {
    const asPerson = await call('POST', `/api/loops/${loopId}/complete`, bearer(keyA), { summary: 's', outcomes: [{ criterion: 'c', evidence: 'e' }] })
    expect(asPerson.status).toBe(403)
    expect(asPerson.json.code).toBe('not_owner')
    const running = await call('POST', `/api/loops/${loopId}/complete`, bearer(keyA), { summary: 's', outcomes: [{ criterion: 'c', evidence: 'e' }], as_bot: 'legal-bot' })
    expect(running.status).toBe(409)
    expect(running.json.code).toBe('cards_running')
    getDb().prepare("UPDATE objectives SET status = 'done' WHERE id = ?").run(cards['legal-card'])
    const ok = await call('POST', `/api/loops/${loopId}/complete`, bearer(keyA), { summary: 'Contract reviewed', outcomes: [{ criterion: 'Reviewed', evidence: 'card #1' }], as_bot: 'legal-bot' })
    expect(ok.status).toBe(200)
    expect(ok.json.loop).toMatchObject({ state: 'review', display_status: 'review' })
  })

  it('a read-only key cannot write (board:write)', async () => {
    const r = await call('POST', `/api/loops/${loopId}/updates`, bearer(keyReadOnly), { body: 'x', as_bot: 'dev-bot' })
    expect(r.status).toBe(403)
    expect(r.json.missing_scope).toBe('board:write')
  })
})

describe('close, send back, drop, reopen: a person in the browser only', () => {
  let loopId: number
  beforeAll(async () => {
    const r = await startLoop(asUser(OWN), { title: 'Reporting dashboard' })
    loopId = r.json.loop.id
    await call('POST', `/api/loops/${loopId}/complete`, bearer(keyA), { summary: 'Built', outcomes: [{ criterion: 'Dashboard', evidence: 'PR' }], as_bot: 'dev-bot' })
  })

  it('an agent key never reaches these routes (off the key surface)', async () => {
    for (const action of ['close', 'send-back', 'drop', 'reopen']) {
      const r = await call('POST', `/api/loops/${loopId}/${action}`, bearer(keyA), { note: 'n' })
      expect(r.status, action).toBe(403)
      expect(r.json.missing_scope).toBeNull()
    }
  })

  it('a bearer token, even for an admin, is refused: browser only', async () => {
    const r = await call('POST', `/api/loops/${loopId}/close`, asBearer(ADMIN), {})
    expect(r.status).toBe(403)
    expect(r.json.code).toBe('browser_only')
  })

  it('a member who is neither a workspace admin nor the requester is refused', async () => {
    const r = await call('POST', `/api/loops/${loopId}/close`, asUser(MEMBER), {})
    expect(r.status).toBe(403)
    expect(r.json.code).toBe('not_allowed')
  })

  it('outside the workspace it is a 404, not a 403', async () => {
    expect((await call('POST', `/api/loops/${loopId}/close`, asUser(ONLY_B), {})).status).toBe(404)
  })

  it('the person who asked sends it back (note required); a workspace admin closes it and it is logged', async () => {
    expect((await call('POST', `/api/loops/${loopId}/send-back`, asUser(OWN), {})).status).toBe(400)
    const back = await call('POST', `/api/loops/${loopId}/send-back`, asUser(OWN), { note: 'Add the weekly view' })
    expect(back.status).toBe(200)
    expect(back.json.loop).toMatchObject({ state: 'open', sent_back_count: 1 })
    await call('POST', `/api/loops/${loopId}/complete`, bearer(keyA), { summary: 'Built + weekly', outcomes: [{ criterion: 'Dashboard', evidence: 'PR' }], as_bot: 'dev-bot' })
    const closed = await call('POST', `/api/loops/${loopId}/close`, asUser(WS_ADMIN), { note: 'Looks good' })
    expect(closed.status).toBe(200)
    expect(closed.json.loop).toMatchObject({ state: 'closed', display_status: 'closed', closed_by: { id: WS_ADMIN } })
    const log = getDb().prepare("SELECT metadata FROM activity_log WHERE metadata LIKE '%loop_closed%' ORDER BY id DESC LIMIT 1").get() as { metadata: string }
    expect(JSON.parse(log.metadata)).toMatchObject({ kind: 'loop_closed', loop_id: loopId, user_id: WS_ADMIN })
  })

  it('a closed loop takes no bot writes until a person reopens it', async () => {
    const r = await call('POST', `/api/loops/${loopId}/updates`, bearer(keyA), { body: 'more', as_bot: 'dev-bot' })
    expect(r.status).toBe(409)
    expect(r.json.code).toBe('not_active')
    const reopened = await call('POST', `/api/loops/${loopId}/reopen`, asUser(OWN), {})
    expect(reopened.status).toBe(200)
    expect(reopened.json.loop.state).toBe('open')
    const dropped = await call('POST', `/api/loops/${loopId}/drop`, asUser(ADMIN), { note: 'Not doing this' })
    expect(dropped.status).toBe(200)
    expect(dropped.json.loop.state).toBe('dropped')
  })
})

describe('agent-key scope map for /api/loops', () => {
  it('reads are board:read, writes board:write, sign-off actions off the surface', () => {
    expect(requiredScope('GET', '/api/loops', {})).toEqual({ kind: 'scope', scope: 'board:read' })
    expect(requiredScope('GET', '/api/loops/summary', {})).toEqual({ kind: 'scope', scope: 'board:read' })
    expect(requiredScope('GET', '/api/loops/status', {})).toEqual({ kind: 'scope', scope: 'board:read' })
    expect(requiredScope('GET', '/api/loops/12', {})).toEqual({ kind: 'scope', scope: 'board:read' })
    expect(requiredScope('GET', '/api/loops/L-12/timeline', {})).toEqual({ kind: 'scope', scope: 'board:read' })
    // The Feed page's paged feed (obj 902316) is read by the MCP loop_feed tool too (obj 902338).
    expect(requiredScope('GET', '/api/loops/feed', {})).toEqual({ kind: 'scope', scope: 'board:read' })
    for (const [m, p] of [
      ['POST', '/api/loops'], ['PATCH', '/api/loops/12'], ['POST', '/api/loops/12/updates'], ['POST', '/api/loops/12/cards'],
      ['DELETE', '/api/loops/12/cards/902177'], ['POST', '/api/loops/12/helpers'], ['DELETE', '/api/loops/12/helpers/legal-bot'],
      ['POST', '/api/loops/12/handoff'], ['POST', '/api/loops/12/complete'],
    ] as const) expect(requiredScope(m, p, {}), `${m} ${p}`).toEqual({ kind: 'scope', scope: 'board:write' })
    for (const a of ['close', 'send-back', 'drop', 'reopen', 'Close/']) {
      expect(requiredScope('POST', `/api/loops/12/${a}`, {}), a).toEqual({ kind: 'off_surface' })
    }
    expect(requiredScope('DELETE', '/api/loops/12', {})).toEqual({ kind: 'off_surface' })
  })
})

/*
 * obj 902335: a named agent key with NO workspace list (the shared connector key) acts as
 * its person — never wider. An admin's key sees every workspace (the same as /api/objectives);
 * a member's key sees only the workspaces the member is in. A key WITH a list is unchanged.
 */
describe('a key with no workspace list acts as its person (obj 902335)', () => {
  let loopA = 0
  let loopB = 0
  let memberKey = ''
  let onlyBKey = ''

  beforeAll(async () => {
    getDb().prepare("INSERT INTO settings (key, value) VALUES ('loops_enabled', '1') ON CONFLICT(key) DO UPDATE SET value = '1'").run()
    const a = await call('POST', '/api/loops', asUser(ADMIN), { workspace: A, owner_bot: 'dev-bot', title: 'Null-list alpha loop', goal: 'Alpha is done' })
    const b = await call('POST', '/api/loops', asUser(ADMIN), { workspace: B, owner_bot: 'dev-bot', title: 'Null-list bravo loop', goal: 'Bravo is done' })
    expect(a.status).toBe(201)
    expect(b.status).toBe(201)
    loopA = a.json.loop.id
    loopB = b.json.loop.id
    const m = createAgentKey({ id: MEMBER, role: 'member' }, { label: 'member shared key', workspaces: null })
    const o = createAgentKey({ id: ONLY_B, role: 'member' }, { label: 'bravo member shared key', workspaces: null })
    if (!m.ok || !o.ok) throw new Error('key mint failed')
    memberKey = m.key.token
    onlyBKey = o.key.token
  })

  it("an admin's null-list key lists and reads loops in every workspace", async () => {
    const feed = await call('GET', '/api/loops?status=all&limit=50', bearer(keyAll))
    expect(feed.status).toBe(200)
    const ids = feed.json.loops.map((l: { id: number }) => l.id)
    expect(ids).toEqual(expect.arrayContaining([loopA, loopB]))
    expect((await call('GET', `/api/loops/${loopB}`, bearer(keyAll))).status).toBe(200)
    const sum = await call('GET', `/api/loops/summary?workspace=${B}`, bearer(keyAll))
    expect(sum.status).toBe(200)
    expect(sum.json.counts.working + sum.json.counts.needs_you + sum.json.counts.stuck).toBeGreaterThan(0)
  })

  it("an admin's null-list key starts a loop as a bot in any workspace that exists", async () => {
    const r = await call('POST', '/api/loops', bearer(keyAll), { workspace: B, as_bot: 'dev-bot', title: 'Started by the shared admin key', goal: 'It exists' })
    expect(r.status).toBe(201)
    expect(r.json.loop).toMatchObject({ workspace: B, owner_bot: 'dev-bot' })
  })

  it("a member's null-list key sees only the member's own workspaces — never a loop elsewhere", async () => {
    const feed = await call('GET', '/api/loops?status=all&limit=50', bearer(memberKey))
    expect(feed.status).toBe(200)
    const rows = feed.json.loops as Array<{ id: number; workspace: string }>
    expect(rows.map(l => l.id)).toContain(loopA)
    expect(rows.every(l => l.workspace === A)).toBe(true)
    // Another workspace's loop is a 404 (existence does not leak), by id and by filter.
    const other = await call('GET', `/api/loops/${loopB}`, bearer(memberKey))
    expect(other.status).toBe(404)
    expect(other.json.code).toBe('not_found')
    const filtered = await call('GET', `/api/loops?workspace=${B}&status=all`, bearer(memberKey))
    expect(filtered.status).toBe(200)
    expect(filtered.json.loops).toEqual([])
    const sum = await call('GET', `/api/loops/summary?workspace=${B}`, bearer(memberKey))
    expect(Object.values(sum.json.counts as Record<string, number>).every(n => n === 0)).toBe(true)
    expect((await call('GET', `/api/loops/${loopB}/timeline`, bearer(memberKey))).status).toBe(404)
    // The bravo-only member's key cannot see alpha either.
    expect((await call('GET', `/api/loops/${loopA}`, bearer(onlyBKey))).status).toBe(404)
    expect((await call('GET', `/api/loops/${loopB}`, bearer(onlyBKey))).status).toBe(200)
  })

  it("a member's null-list key starts loops only where the member may act, and may not write elsewhere", async () => {
    const ok = await call('POST', '/api/loops', bearer(memberKey), { workspace: A, as_bot: 'dev-bot', title: 'Started by the shared member key', goal: 'Done in alpha' })
    expect(ok.status).toBe(201)
    const elsewhere = await call('POST', '/api/loops', bearer(memberKey), { workspace: B, as_bot: 'dev-bot', title: 'Not my workspace', goal: 'x' })
    expect(elsewhere.status).toBe(403)
    expect(elsewhere.json.code).toBe('not_allowed')
    // A write on another workspace's loop is the same 404 as a read.
    expect((await call('POST', `/api/loops/${loopB}/updates`, bearer(memberKey), { body: 'hello' })).status).toBe(404)
    expect((await call('PATCH', `/api/loops/${loopB}`, bearer(memberKey), { goal: 'rewritten' })).status).toBe(404)
  })

  it('an unknown workspace is a 404, not a 403, for list, summary and start', async () => {
    for (const k of [keyAll, memberKey]) {
      const list = await call('GET', '/api/loops?workspace=no-such-ws', bearer(k))
      expect(list.status).toBe(404)
      expect(list.json.code).toBe('workspace_not_found')
      expect((await call('GET', '/api/loops/summary?workspace=no-such-ws', bearer(k))).status).toBe(404)
      const start = await call('POST', '/api/loops', bearer(k), { workspace: 'no-such-ws', as_bot: 'dev-bot', title: 'Ghost', goal: 'x' })
      expect(start.status).toBe(404)
      expect(start.json.code).toBe('workspace_not_found')
    }
  })

  it('with no workspace, start_loop says which workspaces the key may use', async () => {
    const r = await call('POST', '/api/loops', bearer(keyAll), { as_bot: 'dev-bot', title: 'Where?', goal: 'x' })
    expect(r.status).toBe(400)
    expect(r.json.code).toBe('workspace_required')
    expect(r.json.workspaces).toEqual(expect.arrayContaining([A, B]))
    // A member in exactly one workspace gets it filled in.
    const one = await call('POST', '/api/loops', bearer(onlyBKey), { as_bot: 'dev-bot', title: 'Defaulted to bravo', goal: 'x' })
    expect(one.status).toBe(201)
    expect(one.json.loop.workspace).toBe(B)
  })

  it('a key WITH a workspace list keeps its list (unchanged)', async () => {
    expect((await call('GET', `/api/loops/${loopB}`, bearer(keyA))).status).toBe(404)
    expect((await call('GET', `/api/loops/${loopA}`, bearer(keyA))).status).toBe(200)
    expect((await call('GET', `/api/loops?workspace=${B}`, bearer(keyA))).status).toBe(403)
  })
})

describe('Unstick: a person asks the owner bot to pick a stuck loop up now (obj 902669)', () => {
  let stuckLoop: number
  const timeline = (id: number) => getDb().prepare('SELECT kind, actor_type, actor, body, meta FROM loop_events WHERE loop_id = ? ORDER BY id').all(id) as Array<{ kind: string; actor_type: string; actor: string; body: string | null; meta: string | null }>
  const stuckWakes = (id: number) => getDb().prepare("SELECT slug, need_kind, status, user_id FROM bot_card_wakes WHERE loop_id = ? AND objective_id = 0").all(id)

  beforeAll(async () => {
    // A real, installed chat bot that may work in workspace A, so the wake can be routed.
    fs.mkdirSync(path.join(TMP_AGENTS, 'dev-bot'), { recursive: true })
    fs.writeFileSync(path.join(TMP_AGENTS, 'dev-bot', 'agent.yaml'), 'name: Dev Bot\nsystem_prompt: You are Dev Bot.\nknowledge_folders: []\ntools: [create_objective]\nversion: 1.0.0\nauthor: Test\n')
    const { clearInstalledChatBotCache } = await import('../services/bots/card-owner.js')
    const { setBotWorkspaces } = await import('../services/agent-chat/bot-workspaces.js')
    clearInstalledChatBotCache()
    setBotWorkspaces('dev-bot', [A], 'test')
    const made = await startLoop(asUser(MEMBER), { title: 'Stuck loop for the Unstick button' })
    expect(made.status).toBe(201)
    stuckLoop = made.json.loop.id
    getDb().prepare("UPDATE loops SET health = 'stuck', stuck_reason = 'no card is open and dev-bot has done nothing on it for 67 hours', stuck_since = ? WHERE id = ?").run(new Date().toISOString(), stuckLoop)
  })

  it('the loop reads Stuck and says Unstick can be pressed', async () => {
    const r = await call('GET', `/api/loops/${stuckLoop}`, asUser(MEMBER))
    expect(r.json).toMatchObject({ display_status: 'stuck', can_unstick: true, needs_person_reason: null })
  })

  it('never a bot, an agent key or a bearer token; a loop outside your view is a 404', async () => {
    expect((await call('POST', `/api/loops/${stuckLoop}/unstick`, bearer(keyA), {})).status).toBe(403)
    expect((await call('POST', `/api/loops/${stuckLoop}/unstick`, bearer(keyAll), { as_bot: 'dev-bot' })).status).toBe(403)
    const viaBearer = await call('POST', `/api/loops/${stuckLoop}/unstick`, asBearer(MEMBER), {})
    expect(viaBearer.status).toBe(403)
    expect(viaBearer.json.code).toBe('browser_only')
    expect((await call('POST', `/api/loops/${stuckLoop}/unstick`, asUser(ONLY_B), {})).status).toBe(404)
    expect(stuckWakes(stuckLoop)).toEqual([])
    expect(timeline(stuckLoop).some(e => e.kind === 'unstick_wake')).toBe(false)
  })

  it('a person in the browser: the owner bot is woken and the timeline records who pressed', async () => {
    const r = await call('POST', `/api/loops/${stuckLoop}/unstick`, asUser(MEMBER), {})
    expect(r.status).toBe(200)
    expect(r.json.unstick).toMatchObject({ stage: 'owner', bot: 'dev-bot', woken: true, message: 'dev-bot was woken to unstick it.' })
    expect(stuckWakes(stuckLoop)).toEqual([{ slug: 'dev-bot', need_kind: 'loop_stuck', status: 'pending', user_id: MEMBER }])
    const pressed = timeline(stuckLoop).filter(e => e.kind === 'unstick_wake')
    expect(pressed).toHaveLength(1)
    expect(pressed[0]).toMatchObject({ actor_type: 'person', actor: String(MEMBER) })
    expect(pressed[0].body).toMatch(/^Woken to unstick: dev-bot was asked to get this loop moving \(Unstick was pressed\)\./)
    expect(JSON.parse(pressed[0].meta as string)).toMatchObject({ trigger: 'button', requested_by_user_id: MEMBER })
    // The response carries the fresh loop page, timeline included.
    expect((r.json.loop.timeline.events as Array<{ kind: string }>).some(e => e.kind === 'unstick_wake')).toBe(true)
    // Pressing approves nothing and moves nothing: still open, same owner.
    expect(r.json.loop).toMatchObject({ state: 'open', owner_bot: 'dev-bot' })
  })

  it('no bot can take it → 200 with the reason, and the loop reads Needs you', async () => {
    const made = await startLoop(asUser(MEMBER), { title: 'Stuck loop nobody can take', owner_bot: 'legal-bot' })
    const id = made.json.loop.id
    getDb().prepare("UPDATE loops SET health = 'stuck', stuck_reason = 'no update for 60 hours' WHERE id = ?").run(id)
    const r = await call('POST', `/api/loops/${id}/unstick`, asUser(MEMBER), {})
    expect(r.status).toBe(200)
    expect(r.json.unstick.stage).toBe('person')
    expect(r.json.unstick.reason).toContain('its owner bot legal-bot could not be woken (legal-bot is not an installed chat bot)')
    expect(r.json.loop).toMatchObject({ display_status: 'needs_you', can_unstick: true })
    expect(r.json.loop.needs_person_reason).toContain('no bot could take this loop')
    const kinds = timeline(id).map(e => e.kind)
    expect(kinds).toEqual(expect.arrayContaining(['unstick_failed', 'needs_person']))
    // The first line of the attempt carries the person who pressed.
    expect(timeline(id).find(e => e.kind === 'unstick_failed')).toMatchObject({ actor_type: 'person', actor: String(MEMBER) })
  })

  it('a loop that is not stuck is a 409', async () => {
    const made = await startLoop(asUser(MEMBER), { title: 'Healthy loop, nothing to unstick' })
    const r = await call('POST', `/api/loops/${made.json.loop.id}/unstick`, asUser(MEMBER), {})
    expect(r.status).toBe(409)
    expect(r.json.code).toBe('not_stuck')
  })
})
