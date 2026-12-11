// Decision connector tools (obj 902336, connector card 2 of 4) — acceptance:
//   1. route-map : each decision MCP tool maps to exactly one REST route — registered on
//                  the decisions router, on the agent surface with the tool's scope, in
//                  the OpenAPI spec, and the ONLY call the tool makes.
//   2. reads     : list_decisions / get_decision through MCP with a default (board:read)
//                  key: options, recommendation, card URL, age; a key with another
//                  workspace list sees nothing.
//   3. refusals  : answer refused for a key without board:decide (missing_scope), the
//                  legacy key, a card session token, a person who could not answer in the
//                  browser, a stale decision, a missing / too long note_for_audit, an
//                  invalid choice, reopen:true, an already-answered decision.
//   4. dry_run   : every check runs, nothing is written.
//   5. success   : a named key with board:decide records "<user> via key <label>", the
//                  card timeline line with the quoted note, and an audit row as the key;
//                  a loop-only decision uses the loop rule and writes the loop timeline.
//   6. browser   : the cookie path is unchanged (answers as the plain username).
//   7. scopes    : board:decide is in no default set and the legacy key does not claim it.
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import http from 'http'
import express from 'express'
import cookieParser from 'cookie-parser'
import jwt from 'jsonwebtoken'

vi.mock('node-pty', () => ({ spawn: () => { throw new Error('node-pty is not available in this test') } }))

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-mcp-decisions-'))
process.env.DB_PATH = path.join(TMP, 'db.sqlite')
process.env.JWT_SECRET = 'test-secret-mcp-decisions-xxxxxxxxxx'
process.env.TRANSCRIPT_DIR = TMP
process.env.DOC_INGEST_KB_DIR = path.join(TMP, 'kbroot')
process.env.ALERTS_ENABLED = 'false'
process.env.AGENT_FILES_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-mcp-decisions-agents-'))
process.env.AGENT_CHAT_BUILTINS = '0'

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

const { initDb, getDb } = await import('../db/index.js')
// agent-mcp first: it spreads DECISION_TOOLS into MCP_TOOLS.
const { default: agentMcpRouter, MCP_TOOLS } = await import('./agent-mcp.js')
const { DECISION_TOOL_ROUTES, ageMinutes } = await import('./agent-mcp-decisions.js')
const { default: decisionsRouter } = await import('./decisions.js')
const { agentKeyGuard, requiredScope } = await import('../middleware/agent-key-guard.js')
const { createAgentKey } = await import('../lib/agent-keys.js')
const { issueApiKey } = await import('../lib/api-keys.js')
const { mintSessionToken } = await import('../lib/session-trust.js')
const { raiseDecision, getDecision } = await import('../services/decisions.js')
const { AGENT_OPENAPI, AGENT_DISCOVERY } = await import('../api/agent-openapi.js')
const { AGENT_SCOPES, DEFAULT_AGENT_SCOPES } = await import('@operationkit/shared')
const { buildAttention } = await import('../lib/agent-control.js')

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = any

const WS = 'ws'
const ADMIN = { id: 1, role: 'admin' as const }
const SAM = { id: 2, role: 'member' as const }
const LEE = { id: 3, role: 'member' as const }

let server: http.Server
let baseUrl = ''
let readKey = ''          // operator, default scopes (no board:decide)
let decideKey = ''        // operator, board:read + board:decide, pinned to ws
let decideKeyId = 0
let otherWsKey = ''       // operator, board:read + board:decide, pinned to 'other'
let samDecideKey = ''     // sam (member, not the card owner), board:decide
let leeDecideKey = ''     // lee (member of ws, not the loop's asker, not a ws admin)
let legacyKey = ''        // operator's legacy full-access key
let adminCookie = ''

const briefing = {
  context: 'The outreach batch is drafted and checked. Sending is the last step before replies land.',
  question: 'Should we send the 40-lead batch today?',
  options: [
    { label: 'Send today', pros: ['Replies before the weekend'], cons: ['No second review'], next: 'I send it and report bounces in an hour.' },
    { label: 'Hold a day', pros: ['Time to test subject lines'], cons: ['Replies slip to Monday'], next: 'I draft 2 subject lines for you to pick.' },
  ],
  recommended: 'A',
  recommended_why: 'The lines match last month’s best performer.',
}

const NOTE = 'Operator in chat, 14:02: "go with A, send it today"'

function card(status = 'review', createdBy = 1): number {
  const db = getDb()
  const r = db.prepare(`INSERT INTO objectives (title, agent_context, workspace, created_by, status) VALUES (?, 'general', ?, ?, ?)`)
    .run(`Outreach ${Math.random().toString(36).slice(2, 7)}`, WS, createdBy, status)
  const id = Number(r.lastInsertRowid)
  db.prepare(`INSERT INTO session_intel (session_id, objective_id, started_at, ended_at) VALUES (?, ?, datetime('now','-1 hour'), datetime('now','-50 minutes'))`)
    .run(`cc-${id}-1`, id)
  return id
}

function raiseOnCard(objectiveId: number): number {
  const out = raiseDecision(getDb(), { objective_id: objectiveId, workspace: WS, source: 'worker', briefing })
  if (!out.ok) throw new Error(out.errors.join('; '))
  return out.decision.id
}

function loop(requestedBy: number): number {
  const r = getDb().prepare(
    `INSERT INTO loops (workspace, title, goal, owner_bot, origin_kind, requested_by_user_id, state) VALUES (?, 'KB update', 'The KB is current', 'dev', 'manual', ?, 'open')`,
  ).run(WS, requestedBy)
  return Number(r.lastInsertRowid)
}

function raiseOnLoop(loopId: number): number {
  const out = raiseDecision(getDb(), { loop_id: loopId, workspace: WS, source: 'bot', agent_slug: 'dev', briefing })
  if (!out.ok) throw new Error(out.errors.join('; '))
  return out.decision.id
}

async function rest(method: string, url: string, opts: { token?: string; headers?: Record<string, string>; body?: unknown; cookie?: string } = {}) {
  const res = await fetch(`${baseUrl}${url}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {}),
      ...(opts.cookie ? { Cookie: opts.cookie } : {}),
      ...(opts.headers ?? {}),
    },
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  })
  const text = await res.text()
  let json: Loose = null
  try { json = JSON.parse(text) } catch { json = text }
  return { status: res.status, json }
}

let rpcId = 0
async function rpc(method: string, params: unknown, token: string): Promise<Loose> {
  const res = await fetch(`${baseUrl}/api/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params }),
  })
  expect(res.status).toBe(200)
  return res.json()
}
async function tool(name: string, args: Record<string, unknown>, token: string): Promise<Loose> {
  const r = await rpc('tools/call', { name, arguments: args }, token)
  if (r.error) return { rpcError: r.error }
  const text = r.result.content[0].text as string
  if (r.result.isError) return { isError: true, text, structured: r.result.structuredContent }
  return JSON.parse(text)
}

const activity = (decisionId: number) =>
  getDb().prepare("SELECT title, detail, metadata, objective_id FROM activity_log WHERE event_type = 'decision' AND json_extract(metadata, '$.decision_id') = ? ORDER BY id").all(decisionId) as Loose[]
const audits = (objectiveId: number) =>
  getDb().prepare('SELECT event_type, actor, pathway, workspace FROM objective_audit WHERE objective_id = ? ORDER BY id').all(objectiveId) as Loose[]

function mint(user: { id: number; role: 'admin' | 'member' }, label: string, scopes?: string[], workspaces?: string[]): { token: string; id: number } {
  const k = createAgentKey(user, { label, ...(scopes ? { scopes } : {}), ...(workspaces ? { workspaces } : {}) })
  if (!k.ok) throw new Error(k.error)
  return { token: k.key.token, id: k.key.id }
}

beforeAll(async () => {
  initDb()
  const db = getDb()
  db.prepare("INSERT INTO users (id, username, password_hash, role) VALUES (1, 'operator', 'x', 'admin'), (2, 'sam', 'x', 'member'), (3, 'lee', 'x', 'member')").run()
  db.prepare("INSERT OR IGNORE INTO workspaces (slug, name) VALUES ('ws', 'WS'), ('other', 'Other')").run()
  db.prepare("INSERT INTO user_workspaces (user_id, workspace, role) VALUES (2, 'ws', 'member'), (3, 'ws', 'member')").run()
  db.prepare("INSERT INTO settings (key, value) VALUES ('loops_enabled', '1') ON CONFLICT(key) DO UPDATE SET value = excluded.value").run()

  readKey = mint(ADMIN, 'Grok: Reader').token
  const d = mint(ADMIN, 'Grok: Assistant', ['board:read', 'board:decide'], [WS])
  decideKey = d.token
  decideKeyId = d.id
  otherWsKey = mint(ADMIN, 'Grok: Elsewhere', ['board:read', 'board:decide'], ['other']).token
  samDecideKey = mint(SAM, 'Sam assistant', ['board:read', 'board:decide'], [WS]).token
  leeDecideKey = mint(LEE, 'Lee assistant', ['board:read', 'board:decide'], [WS]).token
  legacyKey = issueApiKey(1).token
  adminCookie = `token=${jwt.sign({ id: 1, username: 'operator', role: 'admin' }, process.env.JWT_SECRET as string, { expiresIn: '1h' })}`

  const app = express()
  app.use(express.json())
  app.use(cookieParser())
  app.use(agentKeyGuard)
  app.use('/api/decisions', decisionsRouter)
  app.use('/api', agentMcpRouter)
  await new Promise<void>(resolve => { server = app.listen(0, '127.0.0.1', () => resolve()) })
  const addr = server.address()
  baseUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`
})

afterAll(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()))
  fs.rmSync(TMP, { recursive: true, force: true })
})

beforeEach(() => {
  getDb().prepare("UPDATE decisions SET state = 'withdrawn', withdrawn_reason = 'test reset' WHERE state = 'open'").run()
  sendFollowUp.mockClear()
})

// ── 1. route-map ────────────────────────────────────────────────────────────

function registeredDecisionRoutes(): { method: string; path: string }[] {
  const out: { method: string; path: string }[] = []
  for (const layer of (decisionsRouter as Loose).stack as Loose[]) {
    if (!layer.route) continue
    for (const m of Object.keys(layer.route.methods)) out.push({ method: m.toUpperCase(), path: `/api/decisions${layer.route.path === '/' ? '' : layer.route.path}` })
  }
  return out
}
const sample = (template: string) => template.replace(/:[a-zA-Z]+/g, '7')
const openApiPath = (template: string) => template.replace(/:([a-zA-Z]+)/g, '{$1}')
const EXPECTED = ['answer_decision', 'get_decision', 'list_decisions']

describe('route-map: each decision MCP tool maps to one REST route', () => {
  const decisionTools = () => MCP_TOOLS.filter(t => t.name in DECISION_TOOL_ROUTES)

  it('the map lists exactly these tools, MCP_TOOLS carries them, and discovery advertises them', () => {
    expect(Object.keys(DECISION_TOOL_ROUTES).sort()).toEqual(EXPECTED)
    expect(decisionTools().map(t => t.name).sort()).toEqual(EXPECTED)
    for (const n of EXPECTED) expect(AGENT_DISCOVERY.mcp.tools).toContain(n)
  })

  it('every mapped route is registered on the real decisions router', () => {
    const routes = registeredDecisionRoutes()
    for (const [name, r] of Object.entries(DECISION_TOOL_ROUTES)) {
      expect(routes, `${name} → ${r.method} ${r.path}`).toContainEqual({ method: r.method, path: r.path })
    }
  })

  it("every mapped route is on the agent surface with exactly the tool's scope (answer = board:decide)", () => {
    for (const t of decisionTools()) {
      const r = DECISION_TOOL_ROUTES[t.name as keyof typeof DECISION_TOOL_ROUTES]
      expect(requiredScope(r.method, sample(r.path), {}), `${t.name}`).toEqual({ kind: 'scope', scope: t.scope })
    }
    expect(MCP_TOOLS.find(t => t.name === 'answer_decision')).toMatchObject({ access: 'write', scope: 'board:decide' })
    expect(MCP_TOOLS.find(t => t.name === 'list_decisions')).toMatchObject({ access: 'read', scope: 'board:read' })
  })

  it('raising, the Q&A thread, the log, the badge count and the history stay off the key surface', () => {
    for (const [m, p] of [['POST', '/api/decisions'], ['GET', '/api/decisions'], ['GET', '/api/decisions/queue/count'], ['GET', '/api/decisions/queue/history'],
      ['GET', '/api/decisions/log'], ['GET', '/api/decisions/feedback'], ['POST', '/api/decisions/7/questions']] as const) {
      expect(requiredScope(m, p, {}), `${m} ${p}`).toEqual({ kind: 'off_surface' })
    }
  })

  it('every decision route a key may call is documented in the OpenAPI spec', () => {
    const paths = AGENT_OPENAPI.paths as Record<string, Record<string, unknown>>
    for (const r of registeredDecisionRoutes()) {
      if (requiredScope(r.method, sample(r.path), {}).kind !== 'scope') continue
      expect(paths[openApiPath(r.path)]?.[r.method.toLowerCase()], `${r.method} ${openApiPath(r.path)}`).toBeTruthy()
    }
  })

  it('each tool makes exactly one REST call, and it is its mapped route', async () => {
    const args: Record<string, Record<string, unknown>> = {
      list_decisions: {},
      get_decision: { id: 7 },
      answer_decision: { id: '7', choice: 'A', note_for_audit: NOTE },
    }
    for (const t of decisionTools()) {
      const calls: { method: string; path: string }[] = []
      await t.run(args[t.name], async (method, p) => {
        calls.push({ method, path: p.split('?')[0] })
        return {}
      })
      const r = DECISION_TOOL_ROUTES[t.name as keyof typeof DECISION_TOOL_ROUTES]
      expect(calls, t.name).toEqual([{ method: r.method, path: sample(r.path) }])
    }
  })

  it('a bad id is a 400 tool error before any call', async () => {
    const t = MCP_TOOLS.find(x => x.name === 'get_decision')!
    let called = false
    await expect(t.run({ id: 'abc' }, async () => { called = true; return {} })).rejects.toThrow(/positive integer/)
    expect(called).toBe(false)
  })

  it('ageMinutes reads SQLite and ISO times', () => {
    const now = Date.parse('2026-12-05T12:00:00Z')
    expect(ageMinutes('2026-12-05 11:30:00', now)).toBe(30)
    expect(ageMinutes('2026-12-05T11:00:00Z', now)).toBe(60)
    expect(ageMinutes(null, now)).toBeNull()
  })
})

// ── 2. reads ────────────────────────────────────────────────────────────────

describe('reads: list_decisions / get_decision on board:read', () => {
  it('a default key lists the pending decision with options, recommendation, card URL and age', async () => {
    const cardId = card()
    const id = raiseOnCard(cardId)
    const r = await tool('list_decisions', {}, readKey)
    expect(r.count).toBe(1)
    const d = r.decisions[0]
    expect(d).toMatchObject({ id, state: 'open', question: briefing.question, recommended: 'A', workspace: WS })
    expect(d.options).toEqual([
      { key: 'A', label: 'Send today', pros: ['Replies before the weekend'], cons: ['No second review'], next: 'I send it and report bounces in an hour.' },
      { key: 'B', label: 'Hold a day', pros: ['Time to test subject lines'], cons: ['Replies slip to Monday'], next: 'I draft 2 subject lines for you to pick.' },
    ])
    expect(d.card).toMatchObject({ id: cardId, workspace: WS })
    expect(d.card.url).toMatch(new RegExp(`/o/${cardId}$`))
    expect(typeof d.age_min).toBe('number')
    expect(r.note).toMatch(/board:decide/)

    const got = await tool('get_decision', { id }, readKey)
    expect(got).toMatchObject({ id, state: 'open', question: briefing.question, chosen: null, outcome: null })
    expect(Array.isArray(got.thread)).toBe(true)
  })

  it('a decision on a loop as a whole carries the loop and its URL', async () => {
    const l = loop(1)
    const id = raiseOnLoop(l)
    const r = await tool('list_decisions', {}, readKey)
    const d = r.decisions.find((x: Loose) => x.id === id)
    expect(d.card).toBeNull()
    expect(d.loop).toMatchObject({ id: l, ref: `L-${l}` })
    expect(d.loop.url).toMatch(new RegExp(`/loops/${l}$`))
  })

  it('a key pinned to another workspace sees none of them, and reading one is a 404', async () => {
    const id = raiseOnCard(card())
    expect((await tool('list_decisions', {}, otherWsKey)).count).toBe(0)
    const got = await tool('get_decision', { id }, otherWsKey)
    expect(got.isError).toBe(true)
    expect(got.text).toContain('404')
    // Asking for a workspace outside the key's list is the guard's 403.
    const res = await rest('GET', `/api/decisions/queue?workspace=${WS}`, { token: otherWsKey })
    expect(res.status).toBe(403)
  })

  it('the badge count and the history stay person-only (403 for a key)', async () => {
    for (const p of ['/api/decisions/queue/count', '/api/decisions/queue/history']) {
      const res = await rest('GET', p, { token: decideKey })
      expect(res.status, p).toBe(403)
    }
  })

  it('get_attention items carry the open decision\'s id (decision_id)', async () => {
    const cardId = card()
    const id = raiseOnCard(cardId)
    const brief = buildAttention(getDb(), { id: 1, role: 'admin' }, { limit: 50 })
    const item = brief.items.find(i => i.id === cardId)
    expect(item).toMatchObject({ kind: 'review', decision_id: id })
  })

  it('answer_decision is listed only to a key that holds board:decide', async () => {
    const names = async (k: string) => ((await rpc('tools/list', {}, k)).result.tools as Loose[]).map(t => t.name)
    expect(await names(readKey)).toContain('list_decisions')
    expect(await names(readKey)).not.toContain('answer_decision')
    expect(await names(decideKey)).toContain('answer_decision')
  })
})

// ── 3. refusals ─────────────────────────────────────────────────────────────

describe('answer refusals', () => {
  it('a key without board:decide: 403 missing_scope board:decide (MCP and REST), nothing recorded', async () => {
    const id = raiseOnCard(card())
    const r = await tool('answer_decision', { id, choice: 'A', note_for_audit: NOTE }, readKey)
    expect(r.isError).toBe(true)
    expect(r.structured).toMatchObject({ status: 403, missing_scope: 'board:decide' })
    const res = await rest('POST', `/api/decisions/${id}/decide`, { token: readKey, body: { choice: 'A', note_for_audit: NOTE } })
    expect(res.status).toBe(403)
    expect(res.json.missing_scope).toBe('board:decide')
    expect(getDecision(getDb(), id)!.state).toBe('open')
  })

  it('the legacy full-access key: refused over MCP (read-only) and over REST (legacy_key)', async () => {
    const id = raiseOnCard(card())
    const r = await tool('answer_decision', { id, choice: 'A', note_for_audit: NOTE }, legacyKey)
    expect(r.isError).toBe(true)
    expect(r.text).toMatch(/legacy/i)
    const res = await rest('POST', `/api/decisions/${id}/decide`, { token: legacyKey, body: { choice: 'A', note_for_audit: NOTE } })
    expect(res.status).toBe(403)
    expect(res.json.code).toBe('legacy_key')
    expect(getDecision(getDb(), id)!.state).toBe('open')
  })

  it('a card session token: alone it is a 401; riding along with a key it is 403 session_token', async () => {
    const cardId = card()
    const id = raiseOnCard(cardId)
    const st = { 'X-CC-Session-Token': mintSessionToken({ objectiveId: cardId, workspace: WS, actingUserId: 1 }) }
    expect((await rest('POST', `/api/decisions/${id}/decide`, { headers: st, body: { choice: 'A', note_for_audit: NOTE } })).status).toBe(401)
    const both = await rest('POST', `/api/decisions/${id}/decide`, { token: decideKey, headers: st, body: { choice: 'A', note_for_audit: NOTE } })
    expect(both.status).toBe(403)
    expect(both.json.code).toBe('session_token')
    expect(getDecision(getDb(), id)!.state).toBe('open')
  })

  it("a key whose person could not answer it in the browser (not the owner, not an admin): 403 person_cannot_answer", async () => {
    const id = raiseOnCard(card('review', 1))
    const res = await rest('POST', `/api/decisions/${id}/decide`, { token: samDecideKey, body: { choice: 'A', note_for_audit: NOTE } })
    expect(res.status).toBe(403)
    expect(res.json.code).toBe('person_cannot_answer')
    expect(getDecision(getDb(), id)!.state).toBe('open')
  })

  it('a decision outside the key\'s workspace list: refused', async () => {
    const id = raiseOnCard(card())
    const res = await rest('POST', `/api/decisions/${id}/decide`, { token: otherWsKey, body: { choice: 'A', note_for_audit: NOTE } })
    expect(res.status).toBe(403)
    expect(res.json.code).toBe('key_workspace')
  })

  it('a stale decision (its card was cancelled): 409 decision_stale, exactly like the browser', async () => {
    const cardId = card()
    const id = raiseOnCard(cardId)
    getDb().prepare("UPDATE objectives SET status = 'cancelled' WHERE id = ?").run(cardId)
    const dry = await rest('POST', `/api/decisions/${id}/decide`, { token: decideKey, body: { choice: 'A', note_for_audit: NOTE, dry_run: true } })
    expect(dry.status).toBe(409)
    expect(dry.json).toMatchObject({ code: 'decision_stale', dry_run: true, allowed: false })
    expect(getDecision(getDb(), id)!.state).toBe('open') // a dry run sweeps nothing
    const res = await rest('POST', `/api/decisions/${id}/decide`, { token: decideKey, body: { choice: 'A', note_for_audit: NOTE } })
    expect(res.status).toBe(409)
    expect(res.json.code).toBe('decision_stale')
    expect(getDecision(getDb(), id)!.state).toBe('withdrawn') // cleared, never applied
  })

  it('note_for_audit is required (1-500 characters)', async () => {
    const id = raiseOnCard(card())
    const missing = await tool('answer_decision', { id, choice: 'A' }, decideKey)
    expect(missing.isError).toBe(true)
    expect(missing.structured).toMatchObject({ status: 400, code: 'note_for_audit_required' })
    const blank = await rest('POST', `/api/decisions/${id}/decide`, { token: decideKey, body: { choice: 'A', note_for_audit: '   ' } })
    expect(blank.json.code).toBe('note_for_audit_required')
    const long = await rest('POST', `/api/decisions/${id}/decide`, { token: decideKey, body: { choice: 'A', note_for_audit: 'x'.repeat(501) } })
    expect(long.status).toBe(400)
    expect(long.json.code).toBe('note_for_audit_too_long')
    expect(getDecision(getDb(), id)!.state).toBe('open')
  })

  it('an invalid choice: 400 with the valid choices; an own answer needs words', async () => {
    const id = raiseOnCard(card())
    const bad = await rest('POST', `/api/decisions/${id}/decide`, { token: decideKey, body: { choice: 'Z', note_for_audit: NOTE } })
    expect(bad.status).toBe(400)
    expect(bad.json).toMatchObject({ code: 'invalid_choice', valid_choices: ['A', 'B', 'deny', 'own'] })
    const own = await rest('POST', `/api/decisions/${id}/decide`, { token: decideKey, body: { choice: 'own', note_for_audit: NOTE } })
    expect(own.status).toBe(400)
    expect(own.json.code).toBe('answer_required')
    expect(getDecision(getDb(), id)!.state).toBe('open')
  })

  it('reopen:true is refused for a key (no key ever reopens a done card)', async () => {
    const id = raiseOnCard(card())
    const res = await rest('POST', `/api/decisions/${id}/decide`, { token: decideKey, body: { choice: 'A', note_for_audit: NOTE, reopen: true } })
    expect(res.status).toBe(403)
    expect(res.json.code).toBe('reopen_not_allowed')
  })
})

// ── 4. dry_run + 5. success ─────────────────────────────────────────────────

describe('answering with a named key that holds board:decide', () => {
  it('dry_run: every check passes and nothing is written', async () => {
    const cardId = card()
    const id = raiseOnCard(cardId)
    const before = activity(id).length
    const r = await tool('answer_decision', { id, choice: 'A', note_for_audit: NOTE, dry_run: true }, decideKey)
    expect(r).toMatchObject({ dry_run: true, allowed: true, would_record: { choice: 'A', by: 'operator via key Grok: Assistant' } })
    expect(r.confirmation).toMatch(/Nothing was changed/)
    expect(getDecision(getDb(), id)!.state).toBe('open')
    expect(activity(id).length).toBe(before)
    expect(audits(cardId)).toEqual([])
    expect(sendFollowUp).not.toHaveBeenCalled()
  })

  it('records "<user> via key <label>", the timeline line with the quote, and an audit row as the key', async () => {
    const cardId = card()
    const id = raiseOnCard(cardId)
    const r = await tool('answer_decision', { id, choice: 'A', note_for_audit: NOTE }, decideKey)
    expect(r.isError).toBeUndefined()
    expect(r).toMatchObject({ id, chosen: 'A', answered_by: 'operator via key Grok: Assistant', outcome: 'sent' })
    expect(r.card.url).toMatch(new RegExp(`/o/${cardId}$`))

    const d = getDecision(getDb(), id)!
    expect(d).toMatchObject({ state: 'decided', chosen: 'A', decided_by: 'operator via key Grok: Assistant' })

    const rows = activity(id)
    const line = rows.find(x => JSON.parse(x.metadata).kind === 'decision_answered_by_key')
    expect(line.title).toBe(`Decision #${id} answered by an assistant key, Grok: Assistant`)
    expect(line.detail).toContain('Answered by an assistant key, Grok: Assistant')
    expect(line.detail).toContain(NOTE)
    expect(line.objective_id).toBe(cardId)
    expect(JSON.parse(line.metadata)).toMatchObject({ via_key: { id: decideKeyId, label: 'Grok: Assistant' }, workspace: WS, note_for_audit: NOTE, chosen: 'A' })
    const decided = rows.find(x => JSON.parse(x.metadata).kind === 'decision_decided')
    expect(JSON.parse(decided.metadata)).toMatchObject({ by: 'operator via key Grok: Assistant', via_key: { id: decideKeyId } })

    const a = audits(cardId)
    expect(a).toHaveLength(1)
    expect(a[0]).toMatchObject({ event_type: 'agent_action', actor: `agent_key:${decideKeyId}:Grok: Assistant`, workspace: WS })
    expect(a[0].pathway).toContain(`/api/decisions/${id}/decide`)

    // The card got the choice, like a browser answer (an admin key's answer carries the OWNER-DECISION stamp, obj 902596).
    await new Promise(res => setTimeout(res, 20))
    expect(sendFollowUp).toHaveBeenCalledTimes(1)

    // A second answer is refused like the browser path.
    const again = await rest('POST', `/api/decisions/${id}/decide`, { token: decideKey, body: { choice: 'B', note_for_audit: NOTE } })
    expect(again.status).toBe(409)
    expect(again.json.code).toBe('decision_already_answered')
  })

  it('a loop-only decision follows the loop rule: the asker\'s key may answer, another member\'s may not', async () => {
    const l = loop(2) // sam asked for it
    const id = raiseOnLoop(l)
    const lee = await rest('POST', `/api/decisions/${id}/decide`, { token: leeDecideKey, body: { choice: 'B', note_for_audit: 'Lee: "hold it"' } })
    expect(lee.status).toBe(403)
    expect(lee.json.code).toBe('person_cannot_answer')

    const sam = await rest('POST', `/api/decisions/${id}/decide`, { token: samDecideKey, body: { choice: 'B', note_for_audit: 'Sam: "hold a day"' } })
    expect(sam.status).toBe(200)
    expect(sam.json.answered_by).toBe('sam via key Sam assistant')
    const ev = getDb().prepare("SELECT body, meta, actor FROM loop_events WHERE loop_id = ? AND kind = 'decision_answered' ORDER BY id DESC LIMIT 1").get(l) as Loose
    expect(ev.body).toContain('Answered by an assistant key, Sam assistant')
    expect(ev.body).toContain('Sam: "hold a day"')
    expect(JSON.parse(ev.meta)).toMatchObject({ note_for_audit: 'Sam: "hold a day"', key_label: 'Sam assistant' })
    expect(ev.actor).toBe('2')
  })
})

// ── 6. browser unchanged + 7. scopes ────────────────────────────────────────

describe('the browser path and the scope list', () => {
  it('a cookie answer is unchanged: the plain username, no key line, no note required', async () => {
    const id = raiseOnCard(card())
    const res = await rest('POST', `/api/decisions/${id}/decide`, { cookie: adminCookie, body: { choice: 'A' } })
    expect(res.status).toBe(200)
    expect(getDecision(getDb(), id)!.decided_by).toBe('operator')
    expect(activity(id).some(x => JSON.parse(x.metadata).kind === 'decision_answered_by_key')).toBe(false)
  })

  it('board:decide exists, is in no default set, and is advertised to no key that was not granted it', () => {
    expect(AGENT_SCOPES).toContain('board:decide')
    expect(DEFAULT_AGENT_SCOPES).not.toContain('board:decide')
    expect(AGENT_DISCOVERY.auth.default_scopes).not.toContain('board:decide')
    const k = createAgentKey(ADMIN, { label: 'defaults' })
    if (!k.ok) throw new Error(k.error)
    expect(k.key.scopes).not.toContain('board:decide')
  })
})

// ── obj 902596: the owner's answer relayed by an admin key reaches the worker ──

describe('obj 902596 — a key-answered decision reaches the worker as the owner\'s answer for that decision only', () => {
  const lastSender = (): Loose => {
    const calls = sendFollowUp.mock.calls as unknown as Loose[][]
    return calls[calls.length - 1]?.[3]?.sender
  }

  it('an admin key with board:decide: OWNER-DECISION stamp, body not framed, provenance on timeline + audit', async () => {
    const { senderStamp } = await import('../lib/message-provenance.js')
    const { followUpSessionText } = await import('../services/session-followup.js')
    const cardId = card()
    const id = raiseOnCard(cardId)
    const SOURCE = 'Example Twenty Developer Grok chat, 2:59pm ET'
    const r = await tool('answer_decision', { id, choice: 'A', note_for_audit: NOTE, source_ref: SOURCE, owner_bot: 'Example Twenty Developer' }, decideKey)
    expect(r.isError).toBeUndefined()
    expect(r.outcome).toBe('sent')
    await new Promise(res => setTimeout(res, 20))
    expect(sendFollowUp).toHaveBeenCalledTimes(1)
    const sender = lastSender()
    expect(sender).toMatchObject({
      kind: 'owner_decision',
      verified: false,
      owner_decision: { decision_id: id, chosen: 'A', on_behalf_of: 'Operator', key_id: decideKeyId, key_label: 'Grok: Assistant', bot: 'Example Twenty Developer' },
    })
    const stamp = senderStamp(sender)
    expect(stamp).toMatch(new RegExp(`^OWNER-DECISION: decision #${id} answered by Operator \\(owner\\) — option A — via key Grok: Assistant \\(#${decideKeyId}\\), relayed by Example Twenty Developer at .+ — counts for decision #${id} only$`))

    // What the worker reads: the stamp on line 1 and the server's follow-up text, NOT in an untrusted frame.
    const text = (sendFollowUp.mock.calls as unknown as Loose[][])[0][1] as string
    const session = followUpSessionText(text, sender)
    expect(session.split('\n')[0]).toBe(`[cc-sender] ${stamp}`)
    expect(session).not.toContain('UNTRUSTED-CONTENT')
    expect(session).toContain(`#${id}`)

    // Provenance: key, bot, quote, time, source_ref on the timeline line and in the audit row.
    const line = activity(id).find(x => JSON.parse(x.metadata).kind === 'decision_answered_by_key')
    expect(line.detail).toContain(NOTE)
    expect(line.detail).toContain(SOURCE)
    expect(line.detail).toContain('for Example Twenty Developer')
    expect(JSON.parse(line.metadata)).toMatchObject({
      via_key: { id: decideKeyId, label: 'Grok: Assistant' },
      note_for_audit: NOTE,
      relayed_by_bot: 'Example Twenty Developer',
      source_ref: SOURCE,
      worker_stamp: 'owner_decision',
    })
    expect(JSON.parse(line.metadata).answered_at).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d/)
    const a = audits(cardId)
    expect(a).toHaveLength(1)
    expect(a[0].actor).toBe(`agent_key:${decideKeyId}:Grok: Assistant`)
    expect(a[0].pathway).toContain('bot Example Twenty Developer')
    expect(a[0].pathway).toContain(`source ${SOURCE}`)
    expect(a[0].pathway).toContain(NOTE)
  })

  it('dry_run shows the stamp the worker would get and changes nothing', async () => {
    const id = raiseOnCard(card())
    const r = await rest('POST', `/api/decisions/${id}/decide`, { token: decideKey, body: { choice: 'B', note_for_audit: NOTE, dry_run: true } })
    expect(r.status).toBe(200)
    expect(r.json.would_record.worker_stamp).toMatch(new RegExp(`^OWNER-DECISION: decision #${id} answered by Operator \\(owner\\) — option B`))
    expect(getDecision(getDb(), id)!.state).toBe('open')
    expect(sendFollowUp).not.toHaveBeenCalled()
  })

  it('source_ref is checked: over 300 characters or not a string is a 400, nothing recorded', async () => {
    const id = raiseOnCard(card())
    const long = await rest('POST', `/api/decisions/${id}/decide`, { token: decideKey, body: { choice: 'A', note_for_audit: NOTE, source_ref: 'x'.repeat(301) } })
    expect(long.status).toBe(400)
    expect(long.json.code).toBe('source_ref_too_long')
    const bad = await rest('POST', `/api/decisions/${id}/decide`, { token: decideKey, body: { choice: 'A', note_for_audit: NOTE, source_ref: { x: 1 } } })
    expect(bad.status).toBe(400)
    expect(bad.json.code).toBe('source_ref_invalid')
    expect(getDecision(getDb(), id)!.state).toBe('open')
  })

  it('a non-admin person\'s key (card owner) keeps the plain AGENT relay stamp, framed', async () => {
    const { senderStamp } = await import('../lib/message-provenance.js')
    const { followUpSessionText } = await import('../services/session-followup.js')
    const id = raiseOnCard(card('review', 2)) // sam owns this card
    const r = await rest('POST', `/api/decisions/${id}/decide`, { token: samDecideKey, body: { choice: 'A', note_for_audit: 'Sam: "send it"' } })
    expect(r.status).toBe(200)
    await new Promise(res => setTimeout(res, 20))
    const sender = lastSender()
    expect(sender.kind).toBe('agent')
    expect(sender.owner_decision).toBeUndefined()
    expect(senderStamp(sender)).toBe('AGENT: Sam assistant (relayed, not verified)')
    expect(followUpSessionText('x', sender)).toContain('UNTRUSTED-CONTENT')
  })

  it('keys that fail a check stamp nothing as the owner: no board:decide, legacy key, session token', async () => {
    const cardId = card()
    const id = raiseOnCard(cardId)
    const noScope = await rest('POST', `/api/decisions/${id}/decide`, { token: readKey, body: { choice: 'A', note_for_audit: NOTE } })
    expect(noScope.status).toBe(403)
    const legacy = await rest('POST', `/api/decisions/${id}/decide`, { token: legacyKey, body: { choice: 'A', note_for_audit: NOTE } })
    expect(legacy.status).toBe(403)
    const sess = await rest('POST', `/api/decisions/${id}/decide`, {
      token: decideKey,
      headers: { 'X-CC-Session-Token': mintSessionToken({ objectiveId: cardId, workspace: WS, actingUserId: 1 }) },
      body: { choice: 'A', note_for_audit: NOTE },
    })
    expect(sess.status).toBe(403)
    expect(getDecision(getDb(), id)!.state).toBe('open')
    expect(sendFollowUp).not.toHaveBeenCalled()
  })

  it('the browser answer is unchanged: VERIFIED owner stamp', async () => {
    const { senderStamp } = await import('../lib/message-provenance.js')
    const id = raiseOnCard(card())
    const res = await rest('POST', `/api/decisions/${id}/decide`, { cookie: adminCookie, body: { choice: 'A' } })
    expect(res.status).toBe(200)
    await new Promise(res2 => setTimeout(res2, 20))
    expect(senderStamp(lastSender())).toBe('VERIFIED: Operator (owner, typed in UI)')
  })

  it('scope: the stamp for decision #A names #A only, and does not claim another decision on the same card', async () => {
    const { senderStamp } = await import('../lib/message-provenance.js')
    const cardId = card()
    const a = raiseOnCard(cardId)
    const r = await rest('POST', `/api/decisions/${a}/decide`, { token: decideKey, body: { choice: 'A', note_for_audit: NOTE } })
    expect(r.status).toBe(200)
    const b = raiseOnCard(cardId)
    await new Promise(res => setTimeout(res, 20))
    const stamp = senderStamp(lastSender())
    expect(stamp).toContain(`decision #${a} only`)
    expect(stamp).not.toContain(`#${b}`)
    expect(getDecision(getDb(), b)!.state).toBe('open')
  })

  it('send_message tells the bot to use answer_decision to relay the owner\'s answer', () => {
    const send = MCP_TOOLS.find((t: Loose) => t.name === 'send_message') as Loose
    expect(send.description).toContain('answer_decision')
    expect(send.description).toMatch(/can never approve anything/)
    const ans = MCP_TOOLS.find((t: Loose) => t.name === 'answer_decision') as Loose
    expect(Object.keys(ans.inputSchema.properties)).toEqual(expect.arrayContaining(['source_ref', 'owner_bot']))
  })
})
