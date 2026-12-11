import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import http from 'http'
import express from 'express'
import cookieParser from 'cookie-parser'
import jwt from 'jsonwebtoken'

// obj 902656 — decision rules: bots only ask a person real calls, never the
// same question twice, remembered answers, a cap per bot, batching per loop,
// and the cleanup of the open pile. The gate is OFF for the rest of the suite
// (vitest.setup.ts); it is switched on here.
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-decision-rules-test-'))
process.env.DB_PATH = path.join(TMP, 'db.sqlite')
process.env.JWT_SECRET = 'test-secret-decision-rules'
process.env.TRANSCRIPT_DIR = TMP
process.env.DOC_INGEST_KB_DIR = path.join(TMP, 'kbroot')
process.env.CC_DECISION_RULES_ENABLED = '1'
const TMP_AGENTS = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-decision-rules-agents-'))
process.env.AGENT_FILES_DIR = TMP_AGENTS
process.env.AGENT_CHAT_BUILTINS = '0'
fs.mkdirSync(path.join(TMP_AGENTS, 'dev'), { recursive: true })
fs.writeFileSync(path.join(TMP_AGENTS, 'dev', 'agent.yaml'), 'name: Dev\nsystem_prompt: You write code.\n')

vi.mock('node-pty', () => ({ default: { spawn: vi.fn() }, spawn: vi.fn() }))
const sendFollowUp = vi.hoisted(() => vi.fn((sid: string) => sid))
vi.mock('../services/session-manager.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../services/session-manager.js')>()),
  sendFollowUp,
  getSessionState: () => 'review',
  stopSession: vi.fn(async () => {}),
}))
vi.mock('../services/session-control.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../services/session-control.js')>()),
  getSessionState: () => 'review',
}))

const { getDb, initDb } = await import('../db/index.js')
const { default: decisionsRouter } = await import('./decisions.js')
const { raiseDecision, getDecision } = await import('../services/decisions.js')
const { listDecisionRules } = await import('../services/decision-raise-policy.js')
const { cleanupOpenDecisions, cleanupSummaryLines } = await import('../services/decision-cleanup.js')
const { groupQueueItems } = await import('../services/decision-queue.js')
const { decisionRaiseRules } = await import('../services/decision-prompt.js')
const { askableKind, questionSimilarity, isSameQuestion, rememberByDefault, DECISION_CAP_PER_BOT } = await import('@operationkit/shared')

let server: http.Server
let base: string
const cookie = (id: number, username: string, role: string) =>
  `token=${jwt.sign({ id, username, role }, process.env.JWT_SECRET as string, { expiresIn: '1h' })}`
let admin: string
let stranger: string

const opts = [
  { label: 'Option one', pros: ['p'], cons: ['c'], next: 'I do one.' },
  { label: 'Option two', pros: ['p'], cons: ['c'], next: 'I do two.' },
]
/** An ask that names none of the real-decision kinds. */
const style = (q = 'Which date format should the report table use?') => ({
  context: 'The weekly report table is built. Dates show in two formats today.',
  question: q,
  options: [
    { label: 'ISO dates', pros: ['Sorts well'], cons: ['Less friendly'], next: 'I switch the table to ISO.' },
    { label: 'Long dates', pros: ['Friendly'], cons: ['Wider'], next: 'I switch the table to long dates.' },
  ],
  recommended: 'A',
  recommended_why: 'It sorts correctly.',
})
/** A money ask. */
const money = (q = 'Should we pay for the Pro plan of the vendor at $49 a month?') => ({
  context: 'The free plan caps us at 100 lookups. The batch needs 400.',
  question: q,
  options: opts,
  recommended: 'A',
  recommended_why: 'The batch is due Friday.',
})

async function call(method: string, url: string, o: { cookie?: string; body?: unknown } = {}) {
  const res = await fetch(`${base}${url}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(o.cookie ? { Cookie: o.cookie } : {}) },
    body: o.body === undefined ? undefined : JSON.stringify(o.body),
  })
  const text = await res.text()
  let json: any = null
  try { json = JSON.parse(text) } catch { json = text }
  return { status: res.status, json }
}

function card(workspace = 'ws'): number {
  return Number(getDb().prepare(`INSERT INTO objectives (title, agent_context, workspace, created_by, status) VALUES (?, 'general', ?, 1, 'review')`)
    .run(`Card ${Math.random().toString(36).slice(2, 7)}`, workspace).lastInsertRowid)
}
function loop(): number {
  return Number(getDb().prepare(
    `INSERT INTO loops (workspace, title, goal, owner_bot, origin_kind, requested_by_user_id, state) VALUES ('ws', 'Report rework', 'Report is right', 'dev', 'manual', 1, 'open')`,
  ).run().lastInsertRowid)
}
const raise = (b: any, o: { card?: number | null; loop?: number | null; slug?: string | null; source?: 'worker' | 'bot' | 'owner' } = {}) =>
  raiseDecision(getDb(), { objective_id: o.card ?? null, loop_id: o.loop ?? null, workspace: 'ws', source: o.source ?? 'worker', agent_slug: o.slug === undefined ? 'dev' : o.slug, briefing: b })
const cardLines = (id: number) =>
  getDb().prepare("SELECT title, metadata FROM activity_log WHERE objective_id = ? AND event_type = 'decision' ORDER BY id").all(id) as { title: string; metadata: string }[]

beforeAll(async () => {
  initDb()
  const db = getDb()
  db.prepare('INSERT INTO users (id, username, password_hash, role) VALUES (1, ?, ?, ?), (5, ?, ?, ?)').run('operator', 'x', 'admin', 'stranger', 'x', 'member')
  db.prepare("INSERT OR IGNORE INTO workspaces (slug, name) VALUES ('ws', 'WS'), ('other', 'Other')").run()
  db.prepare("INSERT INTO user_workspaces (user_id, workspace, role) VALUES (5, 'other', 'member')").run()
  db.prepare("INSERT INTO settings (key, value) VALUES ('loops_enabled', '1') ON CONFLICT(key) DO UPDATE SET value = '1'").run()
  const app = express()
  app.use(express.json())
  app.use(cookieParser())
  app.use('/api/decisions', decisionsRouter)
  server = http.createServer(app)
  await new Promise<void>(resolve => server.listen(0, resolve))
  const addr = server.address()
  base = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`
  admin = cookie(1, 'operator', 'admin')
  stranger = cookie(5, 'stranger', 'member')
})

afterAll(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()))
  fs.rmSync(TMP, { recursive: true, force: true })
  fs.rmSync(TMP_AGENTS, { recursive: true, force: true })
})

beforeEach(() => {
  const db = getDb()
  db.prepare("UPDATE decisions SET state = 'withdrawn', withdrawn_reason = 'test reset' WHERE state = 'open'").run()
  db.prepare("UPDATE decisions SET state = 'withdrawn' WHERE state = 'decided'").run()
  db.prepare('DELETE FROM decision_rules').run()
})

describe('shared rules', () => {
  it('names the real-decision kinds, and nothing else', () => {
    expect(askableKind(money())).toBe('money')
    expect(askableKind(style())).toBeNull()
    expect(rememberByDefault('money')).toBe(false)
    expect(rememberByDefault('legal')).toBe(false)
    expect(rememberByDefault(null)).toBe(true)
  })
  it('an access ask is a sign-in call: plain access / connect / permission words, or an option with a Connect action', () => {
    const plain = {
      context: 'The digest needs the inbox.',
      question: 'Add Gmail read access, then re-run?',
      options: [
        { key: 'A', label: 'Yes', pros: ['works'], cons: ['wider reach'], next: 'I re-run it.' },
        { key: 'B', label: 'No', pros: ['none'], cons: ['no digest'], next: 'I stop.' },
      ],
      recommended: 'A',
      recommended_why: 'It is needed.',
    }
    expect(askableKind(plain)).toBe('sign_in')
    expect(askableKind({ question: 'Which one?', options: [{ key: 'A', label: 'Connect Slack', next: 'I post there.' }, { key: 'B', label: 'Wait', next: 'Nothing yet.' }] })).toBe('sign_in')
    expect(askableKind({ question: 'Which one?', options: [{ key: 'A', label: 'Grant the card Sheets permission', next: 'I write it.' }, { key: 'B', label: 'Wait', next: 'Nothing yet.' }] })).toBe('sign_in')
    expect(askableKind({ question: 'Turn on the permission for this bot?' })).toBe('sign_in')
    // money still wins over access when both are named
    expect(askableKind({ question: 'Pay $20 a month for Gmail access?' })).toBe('money')
  })
  it('a raise worded "Add Gmail read access, then re-run" reaches the person', () => {
    const c = card()
    const out = raise({
      context: 'The digest needs the inbox.',
      question: 'Add Gmail read access, then re-run?',
      options: [
        { key: 'A', label: 'Yes', pros: ['works'], cons: ['wider reach'], next: 'I re-run it.' },
        { key: 'B', label: 'No', pros: ['none'], cons: ['no digest'], next: 'I stop.' },
      ],
      recommended: 'A',
      recommended_why: 'It is needed.',
    }, { card: c })
    expect(out.ok).toBe(true)
    if (!out.ok) return
    expect(out.decision.state).toBe('open')
    expect(out.policy?.action ?? null).toBeNull()
  })
  it('a raise carrying an inline secret form (obj 902688) is a sign-in call even when the words name none', () => {
    const c = card()
    const out = raiseDecision(getDb(), {
      objective_id: c, loop_id: null, workspace: 'ws', source: 'worker', agent_slug: 'dev',
      briefing: style(),
      secret_request: { name: 'ACME_TOKEN', instructions: 'Paste the Acme token.' },
    })
    expect(out.ok).toBe(true)
    if (!out.ok) return
    expect(out.decision.state).toBe('open')
    expect(out.policy?.action ?? null).toBeNull()
  })
  it('matches near-identical questions, never ones that differ in a number', () => {
    expect(isSameQuestion('Should we send the 40-lead batch today?', 'Send the 40-lead batch today?')).toBe(true)
    expect(questionSimilarity('Merge PR 12 now?', 'Merge PR 13 now?')).toBe(0)
    expect(isSameQuestion('Which date format should the report use?', 'Should we pay for the Pro plan?')).toBe(false)
  })
})

describe('the gate on raising', () => {
  it('an ask that is not a person call is stored withdrawn with the default, plus one card line', () => {
    const c = card()
    const out = raise(style(), { card: c })
    expect(out.ok).toBe(true)
    if (!out.ok) return
    expect(out.policy?.action).toBe('not_a_person_call')
    expect(out.policy?.chosen).toBe('A')
    expect(out.decision.state).toBe('withdrawn')
    expect(out.decision.flags).toContain('auto_default')
    expect(out.policy?.text).toMatch(/Went with A \(ISO dates\) because It sorts correctly/)
    const lines = cardLines(c)
    expect(lines).toHaveLength(1)
    expect(JSON.parse(lines[0].metadata)).toMatchObject({ kind: 'decision_defaulted', policy: 'not_a_person_call' })
  })

  it('a real call (money) is asked', () => {
    const out = raise(money(), { card: card() })
    expect(out.ok && out.decision.state).toBe('open')
    expect(out.ok && out.policy).toBeUndefined()
  })

  it('a person raising one themselves is never gated', () => {
    const out = raise(style(), { card: card(), source: 'owner', slug: null })
    expect(out.ok && out.decision.state).toBe('open')
  })

  it('POST /api/decisions answers asked:false with an instruction (never a wait)', async () => {
    const c = card()
    const { mintSessionToken } = await import('../lib/session-trust.js')
    const token = mintSessionToken({ objectiveId: c, workspace: 'ws', actingUserId: 1 })
    const res = await fetch(`${base}/api/decisions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CC-Session-Token': token },
      body: JSON.stringify({ objective_id: c, ...style() }),
    })
    const j: any = await res.json()
    expect(res.status).toBe(201)
    expect(j.asked).toBe(false)
    expect(j.policy.action).toBe('not_a_person_call')
    expect(j.instruction).toMatch(/Not asked\. Go with option A/)
  })
})

describe('no repeats', () => {
  it('the same question on the same card merges into the waiting one', () => {
    const c = card()
    const a = raise(money(), { card: c })
    const b = raise(money('Pay for the vendor Pro plan at $49 a month?'), { card: c })
    expect(a.ok && b.ok).toBe(true)
    if (!a.ok || !b.ok) return
    expect(b.policy?.action).toBe('merged')
    expect(b.decision.id).toBe(a.decision.id)
    expect(getDecision(getDb(), a.decision.id)!.state).toBe('open')
  })

  it('a near-identical question from ANOTHER card in the workspace merges too', () => {
    const a = raise(money(), { card: card(), slug: 'dev' })
    const b = raise(money(), { card: card(), slug: 'other-bot' })
    expect(b.ok && b.policy?.action).toBe('merged')
    expect(b.ok && a.ok && b.decision.id === a.decision.id).toBe(true)
  })

  it('a question answered recently is not asked again (non-money)', () => {
    const db = getDb()
    const first = raise({ ...style(), question: 'Should we change scope and drop the CSV export from the report?' }, { card: card() })
    expect(first.ok && first.decision.state).toBe('open')
    if (!first.ok) return
    db.prepare("UPDATE decisions SET state = 'decided', chosen = 'B', decided_at = datetime('now') WHERE id = ?").run(first.decision.id)
    const again = raise({ ...style(), question: 'Change scope and drop the CSV export from the report?' }, { card: card() })
    expect(again.ok && again.policy?.action).toBe('answered_before')
  })
})

describe('the cap per bot', () => {
  it(`past ${DECISION_CAP_PER_BOT} waiting asks, the bot decides by default`, () => {
    const qs = [
      'Should we pay for the Pro plan of the mailer at $20 a month?',
      'Should we sign the reseller contract with Acme?',
      'Should we delete the old staging database for good?',
      'Should we buy 400 extra enrichment credits for $90?',
    ]
    const outs = qs.map(q => raise(money(q), { card: card(), slug: 'capbot' }))
    expect(outs.slice(0, 3).every(o => o.ok && o.decision.state === 'open')).toBe(true)
    const last = outs[3]
    expect(last.ok && last.policy?.action).toBe('over_cap')
    expect(last.ok && last.decision.state).toBe('withdrawn')
  })
})

describe('remembered answers', () => {
  it('an answer is saved by default (non-money) and settles the next same ask; editable and deletable', async () => {
    const q = 'Should we change direction and pause the newsletter rebuild?'
    const c = card()
    const first = raise({ ...style(), question: q }, { card: c })
    expect(first.ok && first.decision.state).toBe('open')
    if (!first.ok) return
    const d = await call('POST', `/api/decisions/${first.decision.id}/decide`, { cookie: admin, body: { choice: 'B' } })
    expect(d.status).toBe(200)
    expect(d.json.saved_rule).toMatchObject({ workspace: 'ws', question: q, enabled: true })
    expect(listDecisionRules(getDb(), 'ws')).toHaveLength(1)
    // Clear the decided row so only the saved rule can settle it.
    getDb().prepare("UPDATE decisions SET state = 'withdrawn' WHERE id = ?").run(first.decision.id)
    const again = raise({ ...style(), question: q }, { card: card() })
    expect(again.ok && again.policy?.action).toBe('remembered')
    const ruleId = d.json.saved_rule.id
    const list = await call('GET', '/api/decisions/rules?workspace=ws', { cookie: admin })
    expect(list.json.rules[0]).toMatchObject({ id: ruleId, used_count: 1 })
    const off = await call('PUT', `/api/decisions/rules/${ruleId}`, { cookie: admin, body: { enabled: false, answer: 'Keep going with the rebuild.' } })
    expect(off.json.rule).toMatchObject({ enabled: false, answer: 'Keep going with the rebuild.' })
    expect((await call('PUT', `/api/decisions/rules/${ruleId}`, { cookie: stranger, body: { enabled: true } })).status).toBe(404)
    expect((await call('GET', '/api/decisions/rules?workspace=ws', { cookie: stranger })).status).toBe(403)
    expect((await call('DELETE', `/api/decisions/rules/${ruleId}`, { cookie: admin })).json.ok).toBe(true)
    expect(listDecisionRules(getDb(), 'ws')).toHaveLength(0)
  })

  it('a money answer is NOT saved unless the person ticks it; Deny is never saved', async () => {
    const a = raise(money(), { card: card() })
    if (!a.ok) throw new Error('raise failed')
    const d = await call('POST', `/api/decisions/${a.decision.id}/decide`, { cookie: admin, body: { choice: 'A' } })
    expect(d.json.saved_rule).toBeUndefined()
    const b = raise(money('Should we sign the reseller contract with Beta?'), { card: card() })
    if (!b.ok) throw new Error('raise failed')
    const deny = await call('POST', `/api/decisions/${b.decision.id}/decide`, { cookie: admin, body: { choice: 'deny', remember: true } })
    expect(deny.json.saved_rule).toBeUndefined()
    expect(listDecisionRules(getDb(), 'ws')).toHaveLength(0)
  })
})

describe('batching', () => {
  it('Needs you groups asks from one loop as one item with sub-questions', () => {
    const mk = (id: number, loopId: number | null) => ({ decision: { id, objective_id: null, loop_id: loopId }, card: null, loop: null, urgency: 'running' }) as any
    const out = groupQueueItems([mk(1, 7), mk(2, 8), mk(3, 7)])
    expect(out.map(i => i.decision.id)).toEqual([1, 3, 2])
    expect(out[0].group).toEqual({ key: 'loop:7', index: 1, size: 2 })
    expect(out[1].group).toEqual({ key: 'loop:7', index: 2, size: 2 })
    expect(out[2].group).toBeUndefined()
  })

  it('answers to questions on one loop are held, then relayed together', async () => {
    const l = loop()
    const a = raise(money('Should we pay for the Pro plan of the scheduler at $15 a month?'), { loop: l, slug: 'dev', source: 'bot' })
    const b = raise(money('Should we sign the data processing contract with the scheduler vendor?'), { loop: l, slug: 'dev', source: 'bot' })
    if (!a.ok || !b.ok) throw new Error('raise failed')
    expect(a.decision.state).toBe('open')
    expect(b.decision.state).toBe('open')
    const first = await call('POST', `/api/decisions/${a.decision.id}/decide`, { cookie: admin, body: { choice: 'A' } })
    expect(first.json.outcome).toBe('recorded')
    expect(first.json.outcome_text).toMatch(/^Held: sent together with the 1 other question on loop L-/)
    const second = await call('POST', `/api/decisions/${b.decision.id}/decide`, { cookie: admin, body: { choice: 'B' } })
    expect(second.json.outcome).toBe('delivered')
    const held = getDecision(getDb(), a.decision.id)!
    expect(held.outcome).toBe('delivered')
    expect(held.outcome_text).toMatch(/sent together/)
    expect(held.delivered_to).toBe('dev')
    expect(getDecision(getDb(), b.decision.id)!.delivered_to).toBe('dev')
  })
})

describe('cleanup of the open pile', () => {
  it('withdraws non-person calls and duplicates with a logged default; leaves real calls; never decides', () => {
    const db = getDb()
    // Seed the pile with the gate off, as it was before this change.
    process.env.CC_DECISION_RULES_ENABLED = '0'
    const c1 = card()
    const style1 = raise(style(), { card: c1 })
    const m1 = raise(money(), { card: card() })
    const m2 = raise(money('Pay for the vendor Pro plan at $49 a month?'), { card: card(), slug: 'other' })
    process.env.CC_DECISION_RULES_ENABLED = '1'
    if (!style1.ok || !m1.ok || !m2.ok) throw new Error('seed failed')
    db.prepare("UPDATE objectives SET job_disposition = 'needs_review' WHERE id = ?").run(c1)
    const dry = cleanupOpenDecisions(db, { dryRun: true, workspace: 'ws' })
    expect(dry.before).toBe(3)
    expect(dry.after).toBe(1)
    expect(getDecision(db, style1.decision.id)!.state).toBe('open')
    const real = cleanupOpenDecisions(db, { dryRun: false, workspace: 'ws' })
    expect(real.settled.map(s => [s.id, s.action]).sort()).toEqual([[style1.decision.id, 'not_a_person_call'], [m2.decision.id, 'merged']].sort())
    expect(getDecision(db, m1.decision.id)!.state).toBe('open')
    for (const id of [style1.decision.id, m2.decision.id]) {
      const d = getDecision(db, id)!
      expect(d.state).toBe('withdrawn')
      expect(d.chosen).toBeNull()
    }
    expect((db.prepare('SELECT job_disposition FROM objectives WHERE id = ?').get(c1) as any).job_disposition).toBe('complete')
    expect(cardLines(c1).some(l => JSON.parse(l.metadata).kind === 'decision_defaulted')).toBe(true)
    expect(cleanupSummaryLines(real)[0]).toBe('Open decisions with a question: 3 before, 1 after.')
  })
})

describe('prompt words', () => {
  it('say what may be asked, no repeats, the cap and asked:false, in plain words', () => {
    const text = decisionRaiseRules('Operator').join('\n')
    expect(text).toMatch(/Only real calls go to Operator/)
    expect(text).toMatch(/I went with X because Y/)
    expect(text).toMatch(/Never the same question twice/)
    expect(text).toMatch(/asked: false/)
  })
})
