import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import http from 'http'
import express from 'express'
import cookieParser from 'cookie-parser'
import jwt from 'jsonwebtoken'

// db/index.ts import graph reaches node-pty via ws/index.ts; no test here opens a terminal.
vi.mock('node-pty', () => ({ spawn: vi.fn(), default: { spawn: vi.fn() } }))

// obj 902688 — needs-you decisions that require a secret get an inline masked
// form (backed by the existing encrypted secrets store), bot-supplied retrieval
// instructions, and a scoped quick-ask thread. Ordinary decisions stay unchanged.
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-decision-secret-902688-'))
process.env.DB_PATH = path.join(TMP, 'db.sqlite')
process.env.JWT_SECRET = 'test-secret-902688'
process.env.SECRETS_MASTER_KEY = Buffer.alloc(32, 9).toString('base64')
process.env.CC_REDACT_ENV_FILES = ''
process.env.TRANSCRIPT_DIR = TMP
process.env.DOC_INGEST_KB_DIR = path.join(TMP, 'kbroot')

const sendFollowUp = vi.hoisted(() => vi.fn((sid: string) => sid))
const recordFollowUpInJsonl = vi.hoisted(() => vi.fn())
vi.mock('../services/session-manager.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../services/session-manager.js')>()),
  sendFollowUp,
  recordFollowUpInJsonl,
  getSessionState: () => 'review' as const,
  stopSession: vi.fn(async () => {}),
}))
vi.mock('../services/session-control.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../services/session-control.js')>()),
  getSessionState: () => 'review' as const,
}))

const { getDb, initDb } = await import('../db/index.js')
const { default: decisionsRouter } = await import('./decisions.js')
const { default: objectiveNeedsSecretRouter } = await import('./objective-needs-secret.js')
const { setDecisionAnswerer, answerPrompt } = await import('../services/decision-answerer.js')
const { mintSessionToken, SESSION_SECRET_ACCESS_FLAG } = await import('../lib/session-trust.js')
const { getSecretValue, listVersions } = await import('../services/secrets-store.js')

let server: http.Server
let base: string
let adminCookie: string
let memberCookie: string
let bearerAdmin: string

const secretBriefing = {
  context: 'Card #902672 is paused because the Grok monitor needs a fresh session cookie.',
  question: 'Supply GROK_SESSION_COOKIE so the monitor can resume, or pause the monitor?',
  options: [
    { key: 'A', label: 'Provide GROK_SESSION_COOKIE and resume', pros: ['Monitor resumes immediately'], cons: ['Cookie expires every ~30 days'], next: 'The card resumes using $GROK_SESSION_COOKIE.' },
    { key: 'B', label: 'Pause the monitor for now', pros: ['No manual step now'], cons: ['No Grok updates until resumed'], next: 'I pause the monitor until you say otherwise.' },
  ],
  recommended: 'A',
  recommended_why: 'Entering the cookie takes 30 seconds and keeps monitoring live.',
  secret_request: {
    name: 'GROK_SESSION_COOKIE',
    label: 'Grok session cookie',
    instructions: 'Open https://grok.com signed in, press F12 → Application → Cookies → grok.com, and copy the value of sso-rw.',
    scope: 'workspace',
  },
}

const ordinaryBriefing = {
  context: 'The weekly outreach batch is drafted and reviewed against the ICP.',
  question: 'Should we send the 40-lead batch today?',
  options: [
    { key: 'A', label: 'Send today', pros: ['Replies before the weekend'], cons: ['No second review'], next: 'I send the batch.' },
    { key: 'B', label: 'Hold until Monday', pros: ['Extra polish'], cons: ['Slower replies'], next: 'I hold the batch.' },
  ],
  recommended: 'A',
  recommended_why: 'Matches last week’s top performer.',
}

async function call(method: string, url: string, opts: { cookie?: string; headers?: Record<string, string>; body?: unknown } = {}) {
  const res = await fetch(`${base}${url}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(opts.cookie ? { Cookie: opts.cookie } : {}),
      ...(opts.headers ?? {}),
    },
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  })
  const text = await res.text()
  let json: any = null
  try { json = JSON.parse(text) } catch { json = text }
  return { status: res.status, json, text }
}

function createCard(status = 'working', workspace = 'operationkit', ownerId = 1): number {
  const db = getDb()
  const r = db
    .prepare(`INSERT INTO objectives (title, agent_context, workspace, created_by, assigned_user_id, status) VALUES (?, 'operation-kit-dev', ?, ?, ?, ?)`)
    .run(`Card ${Math.random().toString(36).slice(2, 7)}`, workspace, ownerId, ownerId, status)
  const id = Number(r.lastInsertRowid)
  db.prepare(`INSERT INTO session_intel (session_id, objective_id, started_at, ended_at) VALUES (?, ?, datetime('now','-1 hour'), datetime('now','-50 minutes'))`)
    .run(`cc-${id}-1`, id)
  return id
}

function workerToken(objectiveId: number): Record<string, string> {
  return { 'X-CC-Session-Token': mintSessionToken({ objectiveId, workspace: 'operationkit', actingUserId: 1 }) }
}

beforeAll(async () => {
  initDb()
  const db = getDb()
  db.prepare(`INSERT INTO users (id, username, password_hash, role) VALUES (1, 'admin', 'x', 'admin')`).run()
  db.prepare(`INSERT INTO users (id, username, password_hash, role) VALUES (2, 'sam', 'x', 'member')`).run()
  db.prepare(`INSERT OR REPLACE INTO settings (key, value) VALUES (?, '1')`).run(SESSION_SECRET_ACCESS_FLAG)
  const app = express()
  app.use(express.json())
  app.use(cookieParser())
  app.use('/api/decisions', decisionsRouter)
  app.use('/api/objectives', objectiveNeedsSecretRouter)
  server = http.createServer(app)
  await new Promise<void>(resolve => server.listen(0, resolve))
  const addr = server.address()
  base = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`
  const secret = process.env.JWT_SECRET as string
  adminCookie = `token=${jwt.sign({ id: 1, username: 'admin', role: 'admin' }, secret, { expiresIn: '1h' })}`
  memberCookie = `token=${jwt.sign({ id: 2, username: 'sam', role: 'member' }, secret, { expiresIn: '1h' })}`
  bearerAdmin = `Bearer ${jwt.sign({ id: 1, username: 'admin', role: 'admin' }, secret, { expiresIn: '1h' })}`
})

afterAll(async () => {
  setDecisionAnswerer(null)
  await new Promise<void>(resolve => server.close(() => resolve()))
  fs.rmSync(TMP, { recursive: true, force: true })
})

beforeEach(() => {
  sendFollowUp.mockClear()
  recordFollowUpInJsonl.mockClear()
  setDecisionAnswerer(null)
})

describe('Decision inline secret form & quick-ask (obj 902688)', () => {
  it('c1/c3: raising a decision with secret_request surfaces the secret metadata + bot instructions on GET and queue', async () => {
    const cardId = createCard('review')
    const r = await call('POST', '/api/decisions', {
      headers: workerToken(cardId),
      body: { objective_id: cardId, ...secretBriefing },
    })
    expect(r.status).toBe(201)
    expect(r.json.decision.secret_needs).toHaveLength(1)
    expect(r.json.decision.secret_needs[0]).toMatchObject({
      source: 'decision',
      name: 'GROK_SESSION_COOKIE',
      label: 'Grok session cookie',
      instructions: secretBriefing.secret_request.instructions,
      scope: 'workspace',
      kind: 'token',
      store_names: ['GROK_SESSION_COOKIE'],
      saved: false,
    })

    const queue = await call('GET', '/api/decisions/queue?workspace=operationkit', { cookie: adminCookie })
    expect(queue.status).toBe(200)
    const hit = queue.json.items.find((i: any) => i.decision.id === r.json.decision.id)
    expect(hit).toBeTruthy()
    expect(hit.decision.secret_needs[0].name).toBe('GROK_SESSION_COOKIE')
    expect(hit.decision.secret_needs[0].instructions).toContain('Application → Cookies')
  })

  it('c1/c3: a card that already requested a secret via request-secret surfaces it on its decision automatically', async () => {
    const cardId = createCard('working')
    const reqSec = await call('POST', `/api/objectives/${cardId}/request-secret`, {
      headers: workerToken(cardId),
      body: {
        name: 'STRIPE_WEBHOOK_SECRET',
        reason: 'Verify Stripe webhook signatures',
        instructions: 'Go to Stripe Dashboard → Developers → Webhooks → click the endpoint → Reveal signing secret.',
        scope: 'workspace',
      },
    })
    expect(reqSec.status).toBe(200)

    const raised = await call('POST', '/api/decisions', {
      headers: workerToken(cardId),
      body: { objective_id: cardId, ...ordinaryBriefing, question: 'Add STRIPE_WEBHOOK_SECRET or skip webhook verification?' },
    })
    expect(raised.status).toBe(201)
    expect(raised.json.decision.secret_needs).toHaveLength(1)
    expect(raised.json.decision.secret_needs[0]).toMatchObject({
      source: 'card',
      name: 'STRIPE_WEBHOOK_SECRET',
      instructions: 'Go to Stripe Dashboard → Developers → Webhooks → click the endpoint → Reveal signing secret.',
      saved: false,
    })
  })

  it('c2: submitting the inline secret form encrypts via existing secrets store, never returns/logs/records the plaintext, clears card needs_secret and wakes worker with name only', async () => {
    const cardId = createCard('review')
    await call('POST', `/api/objectives/${cardId}/request-secret`, {
      headers: workerToken(cardId),
      body: { name: 'GROK_SESSION_COOKIE', reason: 'Grok cookie', scope: 'workspace' },
    })
    const raised = await call('POST', '/api/decisions', {
      headers: workerToken(cardId),
      body: { objective_id: cardId, ...secretBriefing },
    })
    const decisionId = raised.json.decision.id
    const secretVal = 'sso-rw-top-secret-cookie-value-9876abcd'

    const saved = await call('POST', `/api/decisions/${decisionId}/secret`, {
      cookie: adminCookie,
      body: { name: 'GROK_SESSION_COOKIE', value: secretVal, scope: 'workspace' },
    })
    expect(saved.status).toBe(200)
    expect(saved.json.name).toBe('GROK_SESSION_COOKIE')
    expect(saved.json.saved).toEqual(['GROK_SESSION_COOKIE'])
    expect(saved.json.tail).toBe('••••abcd')
    // Plaintext NEVER appears in the HTTP response.
    expect(saved.text).not.toContain(secretVal)
    expect(saved.json.decision.secret_needs[0]).toMatchObject({
      name: 'GROK_SESSION_COOKIE',
      saved: true,
      tail: '••••abcd',
      saved_scope: 'workspace:operationkit',
    })

    // Stored encrypted in the existing secrets store (Settings → Secrets).
    const scope = { scopeType: 'workspace' as const, workspace: 'operationkit' }
    expect(getSecretValue(scope, 'GROK_SESSION_COOKIE')).toBe(secretVal)
    expect(listVersions(scope, 'GROK_SESSION_COOKIE').length).toBeGreaterThanOrEqual(1)

    // Raw DB rows NEVER contain the plaintext anywhere (secrets.value_encrypted, decisions, decision_messages, activity_log, objectives).
    const db = getDb()
    const secretRow = db.prepare(`SELECT value_encrypted FROM secrets WHERE scope_type = 'workspace' AND workspace = 'operationkit' AND key = 'GROK_SESSION_COOKIE'`).get() as { value_encrypted: string }
    expect(secretRow.value_encrypted).not.toContain(secretVal)
    const decisionRow = db.prepare('SELECT * FROM decisions WHERE id = ?').get(decisionId)
    expect(JSON.stringify(decisionRow)).not.toContain(secretVal)
    const msgRows = db.prepare('SELECT * FROM decision_messages WHERE decision_id = ?').all(decisionId)
    expect(JSON.stringify(msgRows)).not.toContain(secretVal)
    const activityRows = db.prepare('SELECT * FROM activity_log WHERE objective_id = ?').all(cardId)
    expect(JSON.stringify(activityRows)).not.toContain(secretVal)
    const objRow = db.prepare('SELECT needs_secret FROM objectives WHERE id = ?').get(cardId) as { needs_secret: string | null }
    expect(objRow.needs_secret).toBeNull()

    // Worker wake message names the secret only, never the value.
    expect(recordFollowUpInJsonl).toHaveBeenCalled()
    const wakeText = String(recordFollowUpInJsonl.mock.calls[0][1])
    expect(wakeText).toContain('GROK_SESSION_COOKIE')
    expect(wakeText).not.toContain(secretVal)
  })

  it('c2 security gates: refuses non-browser auth, non-owners, arbitrary names, and secret_request containing a value', async () => {
    const cardId = createCard('review')
    // Refuses a raise that tries to include a value.
    const badRaise = await call('POST', '/api/decisions', {
      headers: workerToken(cardId),
      body: { objective_id: cardId, ...secretBriefing, secret_request: { ...secretBriefing.secret_request, value: 'nope' } },
    })
    expect(badRaise.status).toBe(400)
    expect(badRaise.json.errors.join(' ')).toMatch(/never takes a value/i)

    // Refuses missing instructions.
    const noInstr = await call('POST', '/api/decisions', {
      headers: workerToken(cardId),
      body: { objective_id: cardId, ...secretBriefing, secret_request: { name: 'GROK_SESSION_COOKIE' } },
    })
    expect(noInstr.status).toBe(400)
    expect(noInstr.json.errors.join(' ')).toMatch(/instructions is required/i)

    const raised = await call('POST', '/api/decisions', {
      headers: workerToken(cardId),
      body: { objective_id: cardId, ...secretBriefing },
    })
    const decisionId = raised.json.decision.id

    // Bearer JWT refused (must be browser cookie).
    const rBearer = await call('POST', `/api/decisions/${decisionId}/secret`, {
      headers: { Authorization: bearerAdmin },
      body: { name: 'GROK_SESSION_COOKIE', value: 'x' },
    })
    expect(rBearer.status).toBe(403)

    // Non-owner member refused.
    const rMember = await call('POST', `/api/decisions/${decisionId}/secret`, {
      cookie: memberCookie,
      body: { name: 'GROK_SESSION_COOKIE', value: 'x' },
    })
    expect(rMember.status).toBe(403)

    // Unrequested secret name refused.
    const rOther = await call('POST', `/api/decisions/${decisionId}/secret`, {
      cookie: adminCookie,
      body: { name: 'UNREQUESTED_KEY', value: 'x' },
    })
    expect(rOther.status).toBe(400)
  })

  it('c4: scoped quick-ask thread includes secret instructions in prompt and round-trips a bot reply on the decision', async () => {
    const cardId = createCard('review')
    const raised = await call('POST', '/api/decisions', {
      headers: workerToken(cardId),
      body: { objective_id: cardId, ...secretBriefing },
    })
    const decision = raised.json.decision

    const prompt = answerPrompt({ decision, objective: null, question: 'how do I get this?' }, 'Operation Kit Dev')
    expect(prompt.user).toContain('GROK_SESSION_COOKIE')
    expect(prompt.user).toContain('Application → Cookies')
    expect(prompt.system).toMatch(/never ask them to paste a secret/i)

    setDecisionAnswerer(async () => ({
      text: 'Open grok.com in Chrome, press F12, click Application → Cookies → grok.com, copy sso-rw, and paste it into the masked box above.',
      by: 'Operation Kit Dev',
    }))

    const asked = await call('POST', `/api/decisions/${decision.id}/questions?wait=1`, {
      cookie: adminCookie,
      body: { body: 'how do I get this?' },
    })
    expect(asked.status).toBe(201)
    expect(asked.json.decision.thread).toHaveLength(2)
    expect(asked.json.decision.thread[0]).toMatchObject({ role: 'human', body: 'how do I get this?', status: 'answered' })
    expect(asked.json.decision.thread[1]).toMatchObject({ role: 'bot', author: 'Operation Kit Dev' })
    expect(asked.json.decision.thread[1].body).toContain('sso-rw')
  })

  it('c5: ordinary decisions without secret_request or card needs_secret have no secret_needs', async () => {
    const cardId = createCard('review')
    const raised = await call('POST', '/api/decisions', {
      headers: workerToken(cardId),
      body: { objective_id: cardId, ...ordinaryBriefing },
    })
    expect(raised.status).toBe(201)
    expect(raised.json.decision.secret_needs).toBeUndefined()
  })
})
