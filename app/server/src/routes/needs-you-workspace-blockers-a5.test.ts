// L-27 A5 + C4(A) — Workspace-scoped Needs you true blockers (decisions +
// Needs access + blocking card asks + unstick_stage='person' loops, excluding
// Ready to close loops), non-admin Feed badge closability filtering, and
// Objective `has_open_decision` payload field.
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import http from 'http'
import express from 'express'
import cookieParser from 'cookie-parser'
import jwt from 'jsonwebtoken'

vi.mock('node-pty', () => ({ spawn: () => { throw new Error('node-pty is not available in this test') } }))

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-l27-a5-needs-you-'))
process.env.DB_PATH = path.join(TMP, 'db.sqlite')
process.env.JWT_SECRET = 'test-secret-l27-a5-needs-you-xxxxxxxx'
process.env.TRANSCRIPT_DIR = TMP
const AGENTS = fs.mkdtempSync(path.join(TMP, 'agents-'))
process.env.AGENT_FILES_DIR = AGENTS
process.env.AGENT_CHAT_BUILTINS = '0'

const { getDb, initDb } = await import('../db/index.js')
const { default: decisionsRouter } = await import('./decisions.js')
const { default: loopsRouter, setLoopBotDepsForTest } = await import('./loops.js')
const { default: objectivesRouter } = await import('./objectives.js')
const { agentKeyGuard } = await import('../middleware/agent-key-guard.js')
const { raiseDecision } = await import('../services/decisions.js')
const { loopSummaryCounts } = await import('../services/loops/feed.js')
type Loose = any

const WS_A = 'operationkit'
const WS_B = 'your-org'
const ADMIN_ID = 1
const MEMBER_ID = 2
const OTHER_MEMBER_ID = 3

let server: http.Server
let base: string

function writeBot(slug: string, name: string) {
  fs.mkdirSync(path.join(AGENTS, slug), { recursive: true })
  fs.writeFileSync(
    path.join(AGENTS, slug, 'agent.md'),
    `---\nname: ${name}\nslug: ${slug}\ndescription: ${name}\navatar: ${slug.slice(0, 2).toUpperCase()}\ncolour: blue\nversion: 1.0.0\nauthor: test\nknowledge_folders: []\ntools: []\n---\nPrompt.\n`,
  )
}

function cookieFor(id: number, username: string, role: 'admin' | 'member') {
  return {
    Cookie: `token=${jwt.sign({ id, username, role }, process.env.JWT_SECRET as string, { expiresIn: '1h' })}`,
  }
}

async function get(url: string, who: 'admin' | 'member' = 'admin'): Promise<{ status: number; json: Loose }> {
  const headers = who === 'admin'
    ? cookieFor(ADMIN_ID, 'admin', 'admin')
    : cookieFor(MEMBER_ID, 'alex', 'member')
  const res = await fetch(`${base}${url}`, { headers })
  return { status: res.status, json: (await res.json()) as Loose }
}

function createCard(opts: {
  title: string
  workspace: string
  status?: string
  ownerBot?: string | null
  hasBlockers?: number
  needsSecret?: string | null
  aiReviewVerdict?: string | null
  createdBy?: number
}): number {
  const db = getDb()
  return Number(
    db.prepare(
      `INSERT INTO objectives (
         title, description, workspace, status, type, category,
         created_by, assigned_user_id, owner_bot, agent_context,
         has_blockers, needs_secret, ai_review_verdict, origin, updated_at
       ) VALUES (?, '', ?, ?, 'task', 'general', ?, ?, ?, 'general', ?, ?, ?, 'manual', datetime('now'))`,
    ).run(
      opts.title,
      opts.workspace,
      opts.status ?? 'review',
      opts.createdBy ?? ADMIN_ID,
      opts.createdBy ?? ADMIN_ID,
      opts.ownerBot ?? null,
      opts.hasBlockers ?? 0,
      opts.needsSecret ?? null,
      opts.aiReviewVerdict ?? null,
    ).lastInsertRowid,
  )
}

function createLoop(opts: {
  title: string
  workspace: string
  ownerBot: string
  state?: 'open' | 'review' | 'closed'
  requestedBy?: number
  unstickStage?: string | null
  unstickReason?: string | null
}): number {
  const db = getDb()
  return Number(
    db.prepare(
      `INSERT INTO loops (
         workspace, title, goal, owner_bot, state, origin_kind, requested_by_user_id,
         unstick_stage, unstick_reason, last_activity_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, 'chat', ?, ?, ?, datetime('now'), datetime('now'))`,
    ).run(
      opts.workspace,
      opts.title,
      `Goal for ${opts.title}`,
      opts.ownerBot,
      opts.state ?? 'open',
      opts.requestedBy ?? ADMIN_ID,
      opts.unstickStage ?? null,
      opts.unstickReason ?? null,
    ).lastInsertRowid,
  )
}

function briefing(question: string) {
  return {
    context: 'Need operator approval before proceeding with this rollout.',
    question,
    options: [
      { key: 'A', label: 'Approve', pros: ['Proceeds immediately'], cons: ['Ships now'], next: 'Proceed with rollout.' },
      { key: 'B', label: 'Cancel', pros: ['Zero risk'], cons: ['Delays ship'], next: 'Hold rollout.' },
    ],
    recommended: 'A',
    recommended_why: 'Unblocks the approved release.',
  }
}

beforeAll(async () => {
  writeBot('example-cto', 'Example CTO')
  writeBot('operation-kit-dev', 'Operation Kit Dev')
  await initDb()
  const db = getDb()
  db.prepare(`INSERT OR IGNORE INTO users (id, username, password_hash, role) VALUES (?, 'admin', 'x', 'admin')`).run(ADMIN_ID)
  db.prepare(`INSERT OR IGNORE INTO users (id, username, password_hash, role) VALUES (?, 'alex', 'x', 'member')`).run(MEMBER_ID)
  db.prepare(`INSERT OR IGNORE INTO users (id, username, password_hash, role) VALUES (?, 'sam', 'x', 'member')`).run(OTHER_MEMBER_ID)
  db.prepare(`INSERT OR IGNORE INTO workspaces (slug, name) VALUES (?, 'Operation Kit')`).run(WS_A)
  db.prepare(`INSERT OR IGNORE INTO workspaces (slug, name) VALUES (?, 'Example Growth')`).run(WS_B)
  db.prepare(
    `INSERT OR IGNORE INTO user_workspaces (user_id, workspace, role, objective_visibility) VALUES (?, ?, 'member', 'all')`,
  ).run(MEMBER_ID, WS_A)
  db.prepare(
    `INSERT OR IGNORE INTO user_workspaces (user_id, workspace, role, objective_visibility) VALUES (?, ?, 'admin', 'all')`,
  ).run(MEMBER_ID, WS_B)
  db.prepare(
    `INSERT INTO settings (key, value) VALUES ('loops_enabled', '1') ON CONFLICT(key) DO UPDATE SET value = '1'`,
  ).run()
  setLoopBotDepsForTest({
    installedBotSlugs: () => ['example-cto', 'operation-kit-dev'],
    botWorkspaceAllowlist: () => null,
    botMayUseWorkspace: () => true,
  })

  const app = express()
  app.use(express.json())
  app.use(cookieParser())
  app.use('/api', agentKeyGuard)
  app.use('/api/decisions', decisionsRouter)
  app.use('/api/loops', loopsRouter)
  app.use('/api/objectives', objectivesRouter)
  server = http.createServer(app)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address() as { port: number }
  base = `http://127.0.0.1:${addr.port}`
})

afterAll(async () => {
  setLoopBotDepsForTest(null)
  if (server) await new Promise<void>(resolve => server.close(() => resolve()))
  fs.rmSync(TMP, { recursive: true, force: true })
})

describe('L-27 A5+C4(A): workspace-scoped Needs you blockers, Feed closability, and Board open decisions', () => {
  it('scopes Needs you count & blockers to active workspace, includes non-decision blockers, and excludes Ready to close loops', async () => {
    const db = getDb()

    // Workspace A:
    //  1) Open decision on a card with ai_review_verdict='pass' (for operation-kit-dev)
    const decCardA = createCard({ title: 'Decision card in A', workspace: WS_A, ownerBot: 'operation-kit-dev', aiReviewVerdict: 'pass' })
    const raisedA = raiseDecision(db, {
      objective_id: decCardA,
      workspace: WS_A,
      source: 'worker',
      agent_slug: 'operation-kit-dev',
      briefing: briefing('Approve deploy for A?'),
      skipPolicy: true,
    })
    expect(raisedA.ok).toBe(true)

    //  2) Non-decision secret blocker card in A (for example-cto)
    const secretCardA = createCard({
      title: 'Missing Stripe secret in A',
      workspace: WS_A,
      ownerBot: 'example-cto',
      status: 'review',
      needsSecret: JSON.stringify([{ name: 'STRIPE_KEY', reason: 'Billing check' }]),
    })

    //  3) Open loop escalated to a person (unstick_stage='person') in A (for example-cto)
    const personLoopA = createLoop({
      title: 'Stuck loop needing person in A',
      workspace: WS_A,
      ownerBot: 'example-cto',
      state: 'open',
      unstickStage: 'person',
      unstickReason: 'Fallback bot also stalled',
    })

    //  4) Ready to close (review) loop in A — MUST be excluded from orange Needs you badge!
    createLoop({
      title: 'Ready to close loop in A',
      workspace: WS_A,
      ownerBot: 'operation-kit-dev',
      state: 'review',
      requestedBy: ADMIN_ID,
    })

    // Workspace B:
    //  1) Open decision in B (for example-cto)
    const decCardB = createCard({ title: 'Decision card in B', workspace: WS_B, ownerBot: 'example-cto', aiReviewVerdict: null })
    const raisedB = raiseDecision(db, {
      objective_id: decCardB,
      workspace: WS_B,
      source: 'worker',
      agent_slug: 'example-cto',
      briefing: briefing('Approve spend in B?'),
      skipPolicy: true,
    })
    expect(raisedB.ok).toBe(true)

    //  2) Card with has_blockers in B (for operation-kit-dev)
    const blockerCardB = createCard({
      title: 'Blocked card in B',
      workspace: WS_B,
      ownerBot: 'operation-kit-dev',
      status: 'review',
      hasBlockers: 1,
    })

    // Workspace A scope: 1 decision + 1 secret card + 1 person-unstick loop = 3 (Ready to close excluded).
    const countA = await get(`/api/decisions/queue/count?workspace=${WS_A}`)
    expect(countA.status).toBe(200)
    expect(countA.json.count).toBe(3)
    expect(countA.json.decisions_count).toBe(1)
    expect(countA.json.blockers_count).toBe(2)
    expect(countA.json.by_bot).toEqual({ 'operation-kit-dev': 1, 'example-cto': 2 })
    expect(countA.json.blockers_by_bot).toEqual({ 'example-cto': 2 })
    expect(countA.json.other).toBe(0)
    expect(countA.json.breakdown).toEqual({
      decisions: 1,
      access_needs: 0,
      card_blockers: 1,
      loop_blockers: 1,
    })

    // Workspace B scope: 1 decision + 1 blocker card = 2.
    const countB = await get(`/api/decisions/queue/count?workspace=${WS_B}`)
    expect(countB.status).toBe(200)
    expect(countB.json.count).toBe(2)
    expect(countB.json.decisions_count).toBe(1)
    expect(countB.json.blockers_count).toBe(1)
    expect(countB.json.by_bot).toEqual({ 'example-cto': 1, 'operation-kit-dev': 1 })

    // All workspaces (`workspace=all` and omitted): 3 + 2 = 5.
    const countAll = await get('/api/decisions/queue/count?workspace=all')
    expect(countAll.status).toBe(200)
    expect(countAll.json.count).toBe(5)
    expect(countAll.json.by_bot).toEqual({ 'operation-kit-dev': 2, 'example-cto': 3 })

    // Per-bot blockers endpoint for example-cto in workspace A returns the secret card & person loop only.
    const blkCtoA = await get(`/api/decisions/queue/blockers?workspace=${WS_A}&bot=example-cto`)
    expect(blkCtoA.status).toBe(200)
    expect(blkCtoA.json.cards.map((c: Loose) => c.id)).toEqual([secretCardA])
    expect(blkCtoA.json.cards[0].needs_secret_names).toEqual(['STRIPE_KEY'])
    expect(blkCtoA.json.loops.map((l: Loose) => l.id)).toEqual([personLoopA])
    expect(blkCtoA.json.count).toBe(2)

    // GET /api/objectives populates has_open_decision truthfully for Board lane classification.
    const plainCardA = createCard({ title: 'Clean review card in A', workspace: WS_A, ownerBot: 'operation-kit-dev', aiReviewVerdict: 'pass' })
    const objsA = await get(`/api/objectives?workspace=${WS_A}`)
    expect(objsA.status).toBe(200)
    const byId = new Map<number, Loose>((objsA.json as Loose[]).map(o => [o.id, o]))
    expect(byId.get(decCardA)?.has_open_decision).toBe(true)
    expect(byId.get(plainCardA)?.has_open_decision).toBe(false)
    expect(byId.get(secretCardA)?.has_open_decision).toBe(false)

    // Clean up blocker card B check
    const blkDevB = await get(`/api/decisions/queue/blockers?workspace=${WS_B}&bot=operation-kit-dev`)
    expect(blkDevB.json.cards.map((c: Loose) => c.id)).toEqual([blockerCardB])
  })

  it('excludes non-closable review loops from non-admin Feed badge counts (closable_review & needs_person)', () => {
    const db = getDb()
    // Reset loops for a clean count test
    db.prepare('DELETE FROM loops').run()

    // In WS_A (where MEMBER_ID is a non-admin member):
    // - Loop 1: review, requested by MEMBER_ID (closable by MEMBER_ID)
    createLoop({ title: 'Member own review loop', workspace: WS_A, ownerBot: 'operation-kit-dev', state: 'review', requestedBy: MEMBER_ID })
    // - Loop 2: review, requested by OTHER_MEMBER_ID (NOT closable by MEMBER_ID!)
    createLoop({ title: 'Someone else review loop', workspace: WS_A, ownerBot: 'operation-kit-dev', state: 'review', requestedBy: OTHER_MEMBER_ID })
    // - Loop 3: review in WS_B (where MEMBER_ID IS workspace admin), requested by OTHER_MEMBER_ID (closable by MEMBER_ID!)
    createLoop({ title: 'WS_B admin review loop', workspace: WS_B, ownerBot: 'example-cto', state: 'review', requestedBy: OTHER_MEMBER_ID })

    const memberViewer = {
      userId: MEMBER_ID,
      role: 'member',
      memberships: [
        { workspace: WS_A, role: 'member' as const, objective_visibility: 'all' as const },
        { workspace: WS_B, role: 'admin' as const, objective_visibility: 'all' as const },
      ],
      allow: null,
      bot: null,
    }
    const adminViewer = { userId: ADMIN_ID, role: 'admin', memberships: [], allow: null, bot: null }

    // Non-admin in WS_A sees 2 review loops total, can close only 1 -> needs_person = 1 (not 2!).
    const memberWsA = loopSummaryCounts(db, memberViewer, WS_A)
    expect(memberWsA.counts.review).toBe(2)
    expect(memberWsA.closable_review).toBe(1)
    expect(memberWsA.needs_person).toBe(1)
    expect(memberWsA.by_owner?.['operation-kit-dev']?.review).toBe(2)
    expect(memberWsA.by_owner?.['operation-kit-dev']?.closable_review).toBe(1)

    // Non-admin who IS workspace admin in WS_B can close WS_B's review loop -> closable_review = 1, needs_person = 1.
    const memberWsB = loopSummaryCounts(db, memberViewer, WS_B)
    expect(memberWsB.counts.review).toBe(1)
    expect(memberWsB.closable_review).toBe(1)
    expect(memberWsB.needs_person).toBe(1)

    // Install admin in WS_A can close both review loops -> closable_review = 2, needs_person = 2.
    const adminWsA = loopSummaryCounts(db, adminViewer, WS_A)
    expect(adminWsA.counts.review).toBe(2)
    expect(adminWsA.closable_review).toBe(2)
    expect(adminWsA.needs_person).toBe(2)
  })
})
