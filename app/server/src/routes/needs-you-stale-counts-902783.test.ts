// obj 902783 — Fix stale 'needs you' badge counts not matching Needs-you page.
//
// Reproduces the exact L-19 / #902782 / decision #452 case plus live open decisions,
// unswept stale decisions on done/cancelled/deleted cards, and card unlink/move:
//   - Answering a decision on a blocked/stalled/approval-denied card clears stale
//     blocker/stall/denial signals so loop card_counts.needs_you, loop display_status,
//     loopSummaryCounts, bot-status, and Needs-you queue all drop to 0 together.
//   - Meanwhile another currently-open decision (card or loop-only) stays counted
//     consistently across /decisions/queue, /decisions/queue/count, /loops, and /loops/summary.
//   - Unswept open decisions on done/cancelled/deleted cards never inflate loop or card
//     needs_you counts.
//   - Unlinking or moving a card updates open decision loop attribution so the old loop
//     never carries a stale needs_you count.
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import http from 'http'
import express from 'express'
import cookieParser from 'cookie-parser'
import jwt from 'jsonwebtoken'

import type { ApplyDeps } from '../services/decision-apply.js'

vi.mock('node-pty', () => ({ spawn: () => { throw new Error('node-pty is not available in this test') } }))

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-needs-you-stale-902783-'))
process.env.DB_PATH = path.join(TMP, 'db.sqlite')
process.env.JWT_SECRET = 'test-secret-needs-you-stale-902783-xxxx'
process.env.TRANSCRIPT_DIR = TMP
const AGENTS = fs.mkdtempSync(path.join(TMP, 'agents-'))
process.env.AGENT_FILES_DIR = AGENTS
process.env.AGENT_CHAT_BUILTINS = '0'

const { getDb, initDb } = await import('../db/index.js')
const { default: decisionsRouter, foldBotEntries } = await import('./decisions.js')
const { default: loopsRouter, setLoopBotDepsForTest } = await import('./loops.js')
const { agentKeyGuard } = await import('../middleware/agent-key-guard.js')
const { raiseDecision, recordChoice, openAnswerableDecisionIdsByCard } = await import('../services/decisions.js')
const { applyDecision } = await import('../services/decision-apply.js')
const { decisionQueueEntries, listDecisionQueue } = await import('../services/decision-queue.js')
const { buildBotStatus } = await import('../services/agent-chat/bot-work.js')
const { linkCards, linkInheritedLoop, unlinkCard } = await import('../services/loops/cards.js')
const { openDecisionIdsForLoop } = await import('../services/loops/lifecycle.js')
const { loopDetailFor, loopSummaryCounts } = await import('../services/loops/feed.js')
type Loose = any

const WS = 'operationkit'
const ADMIN_ID = 1
const ADMIN_VIEWER = { userId: ADMIN_ID, role: 'admin', memberships: [], allow: null, bot: null }
const DEV_ACTOR = { type: 'bot' as const, slug: 'operation-kit-dev' }
const CTO_ACTOR = { type: 'bot' as const, slug: 'example-cto' }

let server: http.Server
let base: string

function writeBot(slug: string, name: string) {
  fs.mkdirSync(path.join(AGENTS, slug), { recursive: true })
  fs.writeFileSync(
    path.join(AGENTS, slug, 'agent.md'),
    `---\nname: ${name}\nslug: ${slug}\ndescription: ${name}\navatar: ${slug.slice(0, 2).toUpperCase()}\ncolour: blue\nversion: 1.0.0\nauthor: test\nknowledge_folders: []\ntools: []\n---\nPrompt.\n`,
  )
}

const adminCookie = () => ({
  Cookie: `token=${jwt.sign({ id: ADMIN_ID, username: 'admin', role: 'admin' }, process.env.JWT_SECRET as string, { expiresIn: '1h' })}`,
})

async function get(url: string): Promise<{ status: number; json: Loose }> {
  const res = await fetch(`${base}${url}`, { headers: adminCookie() })
  return { status: res.status, json: (await res.json()) as Loose }
}

function createCard(opts: {
  title: string
  status?: string
  ownerBot?: string | null
  agentContext?: string | null
  parentId?: number | null
  hasBlockers?: number
  stalledAt?: string | null
  deletedAt?: string | null
  jobDisposition?: string | null
}): number {
  const db = getDb()
  const id = Number(
    db.prepare(
      `INSERT INTO objectives (
         title, description, workspace, status, type, category,
         created_by, assigned_user_id, owner_bot, agent_context, parent_id,
         has_blockers, stalled_at, deleted_at, job_disposition, origin, updated_at
       ) VALUES (?, '', ?, ?, 'task', 'general', ?, ?, ?, ?, ?, ?, ?, ?, ?, 'manual', datetime('now'))`,
    ).run(
      opts.title,
      WS,
      opts.status ?? 'working',
      ADMIN_ID,
      ADMIN_ID,
      opts.ownerBot ?? null,
      opts.agentContext ?? 'general',
      opts.parentId ?? null,
      opts.hasBlockers ?? 0,
      opts.stalledAt ?? null,
      opts.deletedAt ?? null,
      opts.jobDisposition ?? null,
    ).lastInsertRowid,
  )
  if (opts.parentId != null) linkInheritedLoop(db, id)
  return id
}

function createLoop(title: string, ownerBot: string): number {
  const at = new Date().toISOString()
  return Number(
    getDb().prepare(
      `INSERT INTO loops (workspace, title, goal, state, owner_bot, requested_by_user_id, origin_kind, last_activity_at, created_at, updated_at)
       VALUES (?, ?, 'Goal', 'open', ?, ?, 'manual', ?, ?, ?)`,
    ).run(WS, title, ownerBot, ADMIN_ID, at, at, at).lastInsertRowid,
  )
}

function briefing(question: string) {
  return {
    context: 'Production deployment needs a real owner call on scope and spend.',
    question,
    options: [
      { key: 'A', label: 'Approve spend and proceed', pros: ['Unblocks now'], cons: ['Costs $50'], next: 'Continue work.' },
      { key: 'B', label: 'Hold for later', pros: ['No cost'], cons: ['Delayed'], next: 'Wait.' },
    ],
    recommended: 'A',
    recommended_why: 'Unblocks the loop.',
  }
}

function noopApplyDeps(): ApplyDeps {
  return {
    getSessionState: () => 'dead',
    resolveSessionId: (_db, o) => `cc-${o.id}-1`,
    recordInJsonl: () => {},
    enqueue: () => {},
    sendFollowUp: () => {},
    audit: () => {},
    broadcast: () => {},
    noteStart: () => {},
    defer: fn => fn(),
  }
}

beforeAll(async () => {
  writeBot('example-cto', 'Example CTO')
  writeBot('operation-kit-dev', 'Operation Kit Dev')
  initDb()
  const db = getDb()
  db.prepare(`INSERT OR REPLACE INTO users (id, username, password_hash, role) VALUES (1, 'admin', 'x', 'admin')`).run()
  db.prepare(`INSERT OR IGNORE INTO workspaces (slug, name) VALUES (?, ?)`).run(WS, 'Operation Kit')
  db.prepare(`INSERT INTO settings (key, value) VALUES ('loops_enabled', '1') ON CONFLICT(key) DO UPDATE SET value = '1'`).run()
  setLoopBotDepsForTest({
    installedBotSlugs: () => ['example-cto', 'operation-kit-dev'],
    botWorkspaceAllowlist: () => null,
    botMayUseWorkspace: () => true,
  })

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

describe('Stale needs-you badge counts (obj 902783)', () => {
  it('L-19 / #902782 case: answering decision #452 on an inherited blocked/stalled/denied child card clears needs_you everywhere while another open decision stays counted', async () => {
    const db = getDb()

    // 1. Recreate L-19 owned by example-cto with a parent card and inherited child card (#902782 shape).
    const loop19 = createLoop('L-19 Example CTO loop', 'example-cto')
    const parentCard = createCard({ title: 'Parent task', ownerBot: 'example-cto', status: 'working' })
    linkCards(db, loop19, [parentCard], { actor: CTO_ACTOR })

    const childCard = createCard({
      title: 'Child card #902782',
      ownerBot: 'example-cto',
      parentId: parentCard,
      status: 'review',
      hasBlockers: 1,
      stalledAt: '2026-12-10 14:00:00',
    })
    // Also record a prior approval_denied on the child card before decision #452 is answered.
    db.prepare(
      `INSERT INTO delegation_audit (event, objective_id, workspace, bot_name, action, created_at)
       VALUES ('approval_denied', ?, ?, 'example-cto', 'deploy', '2026-12-10 14:05:00')`,
    ).run(childCard, WS)

    const raised452 = raiseDecision(db, {
      objective_id: childCard,
      workspace: WS,
      source: 'worker',
      agent_slug: 'example-cto',
      briefing: briefing('Approve deploy budget for child card #902782?'),
      skipPolicy: true,
    })
    expect(raised452.ok).toBe(true)
    if (!raised452.ok) throw new Error('expected raise')
    const d452 = raised452.decision.id

    // 2. Also create a second, currently-open decision on a loop owned by operation-kit-dev
    //    (with ownerBot: null / agentContext: 'general' to verify loop owner_bot attribution in
    //    decisionQueueEntries) plus a bot-owned card decision for operation-kit-dev.
    const loopDev = createLoop('Dev open decision loop', 'operation-kit-dev')
    const devCard = createCard({ title: 'Dev card with open decision', ownerBot: null, agentContext: 'general', status: 'review' })
    linkCards(db, loopDev, [devCard], { actor: DEV_ACTOR })
    const raisedOpen = raiseDecision(db, {
      objective_id: devCard,
      workspace: WS,
      source: 'worker',
      agent_slug: null, // tests loop owner_bot attribution fallback in decisionQueueEntries
      briefing: briefing('Should we pay $200/mo for vendor X?'),
      skipPolicy: true,
    })
    expect(raisedOpen.ok).toBe(true)
    if (!raisedOpen.ok) throw new Error('expected raise')
    const dOpen = raisedOpen.decision.id

    try {
      // Before answering #452: both bots show 1 across queue, count, loops, and summary.
      const countBefore = await get('/api/decisions/queue/count')
      expect(countBefore.status).toBe(200)
      expect(countBefore.json.count).toBe(2)
      expect(countBefore.json.by_bot).toEqual({ 'example-cto': 1, 'operation-kit-dev': 1 })
      expect(countBefore.json.other).toBe(0)

      // 3. Admin answers decision #452.
      const decided = recordChoice(db, d452, { choice: 'A', by: 'admin' })
      const applied = applyDecision(db, decided, {
        sender: { kind: 'verified_owner', name: 'admin', label: 'VERIFIED: admin (owner, typed in UI)' } as never,
        actor: 'admin',
        reopen: false,
        userId: ADMIN_ID,
      }, noopApplyDeps())
      expect(applied.outcome).toBe('sent')

      // 4. Verify L-19 / #902782 is completely cleared across EVERY surface, while dev's open decision stays at 1.
      const queueAfter = await get('/api/decisions/queue')
      const countAfter = await get('/api/decisions/queue/count')
      expect(queueAfter.json.count).toBe(1)
      expect(queueAfter.json.items.map((i: Loose) => i.decision.id)).toEqual([dOpen])
      expect(countAfter.json.count).toBe(1)
      expect(countAfter.json.ids).toEqual([dOpen])
      expect(countAfter.json.by_bot).toEqual({ 'operation-kit-dev': 1 })
      expect(countAfter.json.by_bot['example-cto']).toBeUndefined()

      // list_loops for example-cto: L-19 has open_decisions: 0, card_counts.needs_you: 0, display_status: 'working'
      const ctoLoops = await get(`/api/loops?workspace=${WS}&owner_bot=example-cto`)
      expect(ctoLoops.status).toBe(200)
      const l19Row = (ctoLoops.json.loops as Loose[]).find(l => l.id === loop19)
      expect(l19Row).toBeTruthy()
      expect(l19Row.open_decisions).toBe(0)
      expect(l19Row.card_counts.needs_you).toBe(0)
      expect(l19Row.display_status).toBe('working')

      // get_loop(L-19): child card #902782 carries needs_you: [] and is NOT in group 'needs_you'
      const l19Detail = loopDetailFor(db, ADMIN_VIEWER, db.prepare('SELECT * FROM loops WHERE id = ?').get(loop19) as Loose) as Loose
      const childDetail = (l19Detail.cards as Loose[]).find(c => c.id === childCard)
      expect(childDetail).toMatchObject({ id: childCard, inherited_from: parentCard, needs_you: [], group: 'working' })

      // /api/loops/summary: example-cto has needs_you: 0, operation-kit-dev has needs_you: 1
      const summary = loopSummaryCounts(db, ADMIN_VIEWER, WS)
      expect(summary.counts.needs_you).toBe(1)
      expect(summary.by_owner?.['example-cto']?.needs_you).toBe(0)
      expect(summary.by_owner?.['operation-kit-dev']?.needs_you).toBe(1)

      // buildBotStatus: example-cto has needs_you: 0 (child card #902782 cleared after decision #452 answered)
      const status = buildBotStatus(db, [
        { slug: 'example-cto', name: 'Example CTO' },
        { slug: 'operation-kit-dev', name: 'Operation Kit Dev' },
      ], { viewer: { id: ADMIN_ID, role: 'admin' } })
      expect(status.bots['example-cto'].counts.needs_you).toBe(0)
    } finally {
      db.prepare("UPDATE decisions SET state = 'withdrawn' WHERE id = ?").run(dOpen)
    }
  })

  it('unswept open decisions on done, cancelled, or soft-deleted cards never inflate loop or card needs_you counts', async () => {
    const db = getDb()
    const loopId = createLoop('Stale card decisions loop', 'example-cto')
    const doneCard = createCard({ title: 'Done card', ownerBot: 'example-cto', status: 'done' })
    const cancelledCard = createCard({ title: 'Cancelled card', ownerBot: 'example-cto', status: 'cancelled' })
    const deletedCard = createCard({ title: 'Deleted card', ownerBot: 'example-cto', status: 'working', deletedAt: '2026-12-10 15:00:00' })
    linkCards(db, loopId, [doneCard, cancelledCard, deletedCard], { actor: CTO_ACTOR })

    const opts = JSON.stringify([
      { key: 'A', label: 'Proceed', pros: [], cons: [], next: 'Go.' },
      { key: 'B', label: 'Stop', pros: [], cons: [], next: 'Hold.' },
    ])
    for (const cid of [doneCard, cancelledCard, deletedCard]) {
      db.prepare(
        `INSERT INTO decisions (objective_id, loop_id, workspace, agent_slug, source, state, context, question, options)
         VALUES (?, ?, ?, 'example-cto', 'worker', 'open', 'Budget check', 'Approve $100 spend?', ?)`,
      ).run(cid, loopId, WS, opts)
    }

    // Without running sweepStaleDecisions first, every live read excludes all three stale decisions.
    expect(decisionQueueEntries(db, { id: ADMIN_ID, role: 'admin' }, { workspace: WS })).toEqual([])
    expect(listDecisionQueue(db, { id: ADMIN_ID, role: 'admin' }, { workspace: WS })).toEqual([])
    expect(openAnswerableDecisionIdsByCard(db, [doneCard, cancelledCard, deletedCard]).size).toBe(0)
    expect(openDecisionIdsForLoop(db, loopId, { personOnly: true })).toEqual([])

    const detail = loopDetailFor(db, ADMIN_VIEWER, db.prepare('SELECT * FROM loops WHERE id = ?').get(loopId) as Loose) as Loose
    expect(detail.open_decisions).toBe(0)
    expect(detail.card_counts.needs_you).toBe(0)
    expect(detail.display_status).toBe('working')
  })

  it('unlinking or moving a card with an open decision clears the old loop count immediately', () => {
    const db = getDb()
    const loopA = createLoop('Loop A', 'example-cto')
    const loopB = createLoop('Loop B', 'example-cto')
    const c = createCard({ title: 'Moving card', ownerBot: 'example-cto', status: 'review' })
    linkCards(db, loopA, [c], { actor: CTO_ACTOR })
    const r = raiseDecision(db, {
      objective_id: c,
      workspace: WS,
      source: 'worker',
      agent_slug: 'example-cto',
      briefing: briefing('Approve moving card spend?'),
      skipPolicy: true,
    })
    expect(r.ok).toBe(true)
    if (!r.ok) throw new Error('expected raise')
    expect(openDecisionIdsForLoop(db, loopA, { personOnly: true })).toEqual([r.decision.id])

    // Move card from loopA to loopB: loopA drops to 0, loopB picks up 1.
    linkCards(db, loopB, [c], { actor: CTO_ACTOR, move: true })
    expect(openDecisionIdsForLoop(db, loopA, { personOnly: true })).toEqual([])
    expect(openDecisionIdsForLoop(db, loopB, { personOnly: true })).toEqual([r.decision.id])

    // Unlink card from loopB: loopB drops to 0.
    unlinkCard(db, loopB, c, { actor: CTO_ACTOR })
    expect(openDecisionIdsForLoop(db, loopB, { personOnly: true })).toEqual([])

    db.prepare("UPDATE decisions SET state = 'withdrawn' WHERE id = ?").run(r.decision.id)
  })

  it('foldBotEntries matches slugs case-insensitively and resolves aliases', () => {
    const agents = [
      { slug: 'example-cto', name: 'Example CTO', aliases: ['CTO', 'Grok: CTO'] },
      { slug: 'operation-kit-dev', name: 'Operation Kit Dev', aliases: ['OpKit Dev'] },
    ]
    const folded = foldBotEntries([
      { id: 1, bot: 'Example-CTO' },
      { id: 2, bot: 'Grok: CTO' },
      { id: 3, bot: 'opkit dev' },
      { id: 4, bot: 'unknown-bot' },
    ], agents)
    expect(folded).toEqual({
      by_bot: { 'example-cto': 2, 'operation-kit-dev': 1 },
      other: 1,
      bot_of: { 1: 'example-cto', 2: 'example-cto', 3: 'operation-kit-dev', 4: null },
    })
  })
})
