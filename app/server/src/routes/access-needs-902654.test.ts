/**
 * obj 902654 — a Connect / Grant button right in the decision, and a Needs
 * access list. Card #902643: the owner picked "A: Add Gmail read access, then
 * re-run" and was told "once read access is on the card, I re-run the sweep",
 * with no way to add it. Through the real decide route, the real access routes
 * and a temp DB:
 *   1. an option naming Gmail read access shows "Add Gmail read access" for the
 *      owner (connected, no read scope), only that one narrow scope is asked of
 *      Google, and the consent comes back to the decision;
 *   2. choosing it parks the choice (`waiting_access`, card NOT restarted) and the
 *      card shows up under Needs access;
 *   3. once the scope is granted the choice is applied by itself: the card restarts
 *      with the owner's answer;
 *   4. connected but limited to another workspace = ONE click grant, no sign-in,
 *      adding exactly this workspace (an "everyone" list is never narrowed);
 *   5. only the owner, signed in in the browser, can connect or grant;
 *   6. a raise that says "once access is on the card" with no service is refused.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import http from 'http'
import express from 'express'
import cookieParser from 'cookie-parser'
import jwt from 'jsonwebtoken'

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-access-902654-'))
process.env.DB_PATH = path.join(TMP, 'db.sqlite')
process.env.JWT_SECRET = 'test-secret-902654'
process.env.TRANSCRIPT_DIR = TMP
process.env.DOC_INGEST_KB_DIR = path.join(TMP, 'kbroot')
process.env.TEST_CRED_ENCRYPTION_KEY = Buffer.alloc(32, 4).toString('base64')
process.env.GOOGLE_OAUTH_CLIENT_ID = 'cid-902654'
process.env.GOOGLE_OAUTH_CLIENT_SECRET = 'not-a-real-secret'
process.env.APP_BASE_URL = 'https://ok.example.test'
process.env.AGENT_CHAT_BUILTINS = '0'

vi.mock('node-pty', () => ({ spawn: vi.fn(), default: { spawn: vi.fn() } }))
const sendFollowUp = vi.hoisted(() => vi.fn((sid: string, _msg?: string) => sid))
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
const { default: accessNeedsRouter } = await import('./access-needs.js')
const { raiseDecision, getDecision } = await import('../services/decisions.js')
const google = await import('../services/user-google-connections.js')
const { getAccess, setAccess } = await import('../connectors/access.js')
const { kickAccessSettle } = await import('../services/decision-access-live.js')
const { createWorkspace } = await import('../services/workspaces.js')

type Loose = any
const WS = 'your-org'
const OWNER = 1
const OTHER = 2
const READ = 'https://www.googleapis.com/auth/gmail.readonly'
const COMPOSE = 'https://www.googleapis.com/auth/gmail.compose'
let server: http.Server
let base: string
let ownerCookie: string
let ownerBearer: string
let otherCookie: string

function connectGoogle(scopes: string[]) {
  google.upsert(OWNER, {
    googleEmail: 'operator@example.com', googleSub: 'sub-1', refreshToken: '1//operator-refresh-secret',
    accessToken: null, accessTokenExpiresAt: null, scopes: ['openid', ...scopes].join(' '), clientId: 'cid-902654',
  })
}

function card(status = 'review'): number {
  return Number(getDb().prepare(
    `INSERT INTO objectives (title, agent_context, workspace, created_by, status, session_id) VALUES ('Inbox sweep', 'general', ?, ?, ?, 'cc-sess-902643')`,
  ).run(WS, OWNER, status).lastInsertRowid)
}

const gmailBrief = {
  context: 'The reply sweep needs to read the inbox. The card only has draft access today, so it stopped.',
  question: 'Should the card get Gmail read access?',
  options: [
    { label: 'Add Gmail read access, then re-run', pros: ['Sweep finishes today'], cons: ['One more permission'], next: 'Once read access is on the card, I re-run the sweep.' },
    { label: 'Skip the sweep', pros: ['No new permission'], cons: ['Replies stay unread'], next: 'I close the card.' },
  ],
  recommended: 'A',
  recommended_why: 'Read-only is the narrowest access that does the job.',
}

function raise(objectiveId: number): number {
  const r = raiseDecision(getDb(), { objective_id: objectiveId, source: 'worker', briefing: gmailBrief } as Loose) as Loose
  expect(r.ok).toBe(true)
  return r.decision.id
}

async function call(method: string, url: string, body: unknown, auth: { cookie?: string; bearer?: string }) {
  const res = await fetch(`${base}${url}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(auth.cookie ? { Cookie: auth.cookie } : {}),
      ...(auth.bearer ? { Authorization: `Bearer ${auth.bearer}` } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  return { status: res.status, json: (await res.json()) as Loose }
}
const statusOf = (id: number) => (getDb().prepare('SELECT status FROM objectives WHERE id = ?').get(id) as { status: string }).status
const tick = () => new Promise(r => setTimeout(r, 30))

beforeAll(async () => {
  initDb()
  const db = getDb()
  db.prepare(`INSERT INTO users (id, username, password_hash, role) VALUES (?, 'operator', 'x', 'admin')`).run(OWNER)
  db.prepare(`INSERT INTO users (id, username, password_hash, role) VALUES (?, 'casey', 'x', 'admin')`).run(OTHER)
  createWorkspace({ slug: WS, name: 'Example Growth', default_agent_pool: ['general'] })
  const app = express()
  app.use(express.json())
  app.use(cookieParser())
  app.use('/api/access-needs', accessNeedsRouter)
  app.use('/api/decisions', decisionsRouter)
  server = http.createServer(app)
  await new Promise<void>(resolve => server.listen(0, resolve))
  const addr = server.address()
  base = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`
  ownerBearer = jwt.sign({ id: OWNER, username: 'operator', role: 'admin' }, process.env.JWT_SECRET as string, { expiresIn: '1h' })
  ownerCookie = `token=${ownerBearer}`
  otherCookie = `token=${jwt.sign({ id: OTHER, username: 'casey', role: 'admin' }, process.env.JWT_SECRET as string, { expiresIn: '1h' })}`
})

afterAll(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()))
  fs.rmSync(TMP, { recursive: true, force: true })
})

describe('Connect button in the decision (obj 902654)', () => {
  it('shows "Add Gmail read access" and asks Google for gmail.readonly only, coming back to the decision', async () => {
    connectGoogle([COMPOSE])
    const id = card()
    const decisionId = raise(id)
    const view = await call('GET', `/api/access-needs/decisions/${decisionId}`, undefined, { cookie: ownerCookie })
    expect(view.status).toBe(200)
    expect(view.json.viewer_is_owner).toBe(true)
    expect(view.json.options.A).toHaveLength(1)
    expect(view.json.options.A[0]).toMatchObject({ connector: 'google-workspace', area: 'gmail', level: 'read', state: 'add_permission', button: 'Add Gmail read access', connect_kind: 'oauth' })
    expect(view.json.options.B).toBeUndefined()
    expect(JSON.stringify(view.json)).not.toContain('operator-refresh-secret')

    const start = await call('POST', '/api/access-needs/connect', { objective_id: id, decision_id: decisionId, connector: 'google-workspace', area: 'gmail', return_to: `/needs-you?decision=${decisionId}` }, { cookie: ownerCookie })
    expect(start.status).toBe(200)
    const url = new URL(start.json.redirect_url)
    const scopes = (url.searchParams.get('scope') || '').split(' ')
    expect(scopes).toContain(READ)
    expect(scopes.some(s => /gmail\.(send|modify)|auth\/drive$/.test(s))).toBe(false)
    expect(url.searchParams.get('include_granted_scopes')).toBe('true')
    expect(google.stateReturnTo(url.searchParams.get('state') || '')).toBe(`/needs-you?decision=${decisionId}`)
  })

  it('choosing it parks the choice, lists the card under Needs access, then resumes the card once the scope is there', async () => {
    connectGoogle([COMPOSE])
    sendFollowUp.mockClear()
    const id = card()
    const decisionId = raise(id)
    const chosen = await call('POST', `/api/decisions/${decisionId}/decide`, { choice: 'A' }, { cookie: ownerCookie })
    expect(chosen.status).toBe(200)
    expect(chosen.json.outcome).toBe('waiting_access')
    expect(chosen.json.outcome_text).toMatch(/needs Gmail \(read-only\) first.*resumes by itself/)
    expect(statusOf(id)).toBe('review')
    await tick()
    expect(sendFollowUp).not.toHaveBeenCalled()

    const list = await call('GET', '/api/access-needs', undefined, { cookie: ownerCookie })
    const item = list.json.items.find((i: Loose) => i.objective_id === id)
    expect(item).toMatchObject({ kind: 'decision', decision_id: decisionId, option: { key: 'A' }, viewer_is_owner: true })
    expect(item.needs[0]).toMatchObject({ state: 'add_permission', button: 'Add Gmail read access' })

    // The owner approves gmail.readonly at Google (the callback stores the grant).
    connectGoogle([COMPOSE, READ])
    await kickAccessSettle()
    await tick()
    expect(getDecision(getDb(), decisionId)!.outcome).toBe('sent')
    expect(statusOf(id)).toBe('working')
    expect(sendFollowUp).toHaveBeenCalledTimes(1)
    expect(String(sendFollowUp.mock.calls[0][1])).toMatch(/Add Gmail read access/)
    const after = await call('GET', '/api/access-needs', undefined, { cookie: ownerCookie })
    expect(after.json.items.find((i: Loose) => i.objective_id === id)).toBeUndefined()
  })

  it('a choice whose access is already there is applied at once', async () => {
    connectGoogle([COMPOSE, READ])
    const id = card()
    const decisionId = raise(id)
    const chosen = await call('POST', `/api/decisions/${decisionId}/decide`, { choice: 'A' }, { cookie: ownerCookie })
    expect(chosen.json.outcome).toBe('sent')
  })

  it('connected but limited to another workspace: one click grant adds exactly this workspace, no sign-in', async () => {
    connectGoogle([COMPOSE, READ])
    setAccess('google-workspace', OWNER, { agents: null, workspaces: ['operationkit'], allow_delegated: false })
    const id = card()
    const decisionId = raise(id)
    const view = await call('GET', `/api/access-needs/decisions/${decisionId}`, undefined, { cookie: ownerCookie })
    expect(view.json.options.A[0]).toMatchObject({ state: 'grant', button: 'Grant Gmail access', connect_kind: null })

    const g = await call('POST', '/api/access-needs/grant', { objective_id: id, decision_id: decisionId, connector: 'google-workspace', area: 'gmail' }, { cookie: ownerCookie })
    expect(g.status).toBe(200)
    expect(g.json.need.state).toBe('ready')
    expect(getAccess('google-workspace', OWNER)).toEqual({ agents: null, workspaces: ['operationkit', WS], allow_delegated: false })
    setAccess('google-workspace', OWNER, { agents: null, workspaces: null, allow_delegated: false })
  })

  it('only the owner, in the browser, can connect or grant; a body cannot ask for another service', async () => {
    connectGoogle([COMPOSE])
    const id = card()
    const decisionId = raise(id)
    const body = { objective_id: id, decision_id: decisionId, connector: 'google-workspace', area: 'gmail' }
    expect((await call('POST', '/api/access-needs/connect', body, { cookie: otherCookie })).json.code).toBe('not_owner')
    expect((await call('POST', '/api/access-needs/connect', body, { bearer: ownerBearer })).json.code).toBe('not_a_person')
    expect((await call('POST', '/api/access-needs/grant', body, { bearer: ownerBearer })).status).toBe(403)
    const wider = await call('POST', '/api/access-needs/connect', { ...body, area: 'drive' }, { cookie: ownerCookie })
    expect(wider.status).toBe(400)
    expect(wider.json.code).toBe('unknown_need')
  })

  it('a raise that says "once access is on the card" without naming the service is refused', () => {
    const id = card()
    const r = raiseDecision(getDb(), {
      objective_id: id,
      source: 'worker',
      briefing: { ...gmailBrief, options: [{ ...gmailBrief.options[0], label: 'Add read access, then re-run' }, gmailBrief.options[1]] },
    } as Loose) as Loose
    expect(r.ok).toBe(false)
    expect(r.errors.join(' ')).toMatch(/option A .*asks for access but does not name the service/)
  })
})
