/* obj 902662 — see the describe block below. */
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import http from 'http'
import express from 'express'
import cookieParser from 'cookie-parser'
import jwt from 'jsonwebtoken'

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-access-902662-'))
process.env.DB_PATH = path.join(TMP, 'db.sqlite')
process.env.JWT_SECRET = 'test-secret-902662'
process.env.TRANSCRIPT_DIR = TMP
process.env.DOC_INGEST_KB_DIR = path.join(TMP, 'kbroot')
process.env.TEST_CRED_ENCRYPTION_KEY = Buffer.alloc(32, 4).toString('base64')
process.env.GOOGLE_OAUTH_CLIENT_ID = 'cid-902662'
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
const { setAccess } = await import('../connectors/access.js')
const { kickAccessSettle } = await import('../services/decision-access-live.js')
const { createWorkspace } = await import('../services/workspaces.js')
const { brokerGoogle, callGoogleTool, GoogleToolRefusal } = await import('../services/connector-broker.js')
const { botGoogleReadAreas } = await import('../services/bot-google-read.js')
const { sessionBotScope } = await import('../services/bot-session-scope.js')

type Loose = any
const WS = 'your-org'
const OWNER = 1
const OTHER = 2
const GMAIL_LIST = 'gmail_list_inbox'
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
    accessToken: null, accessTokenExpiresAt: null, scopes: ['openid', ...scopes].join(' '), clientId: 'cid-902662',
  })
}

const BOT = 'example-client-success' // Google drafts_only in its session pack
const OTHER_BOT = 'example-business-development' // also drafts_only

function card(opts: { bot?: string; workspace?: string; owner?: number } = {}): number {
  return Number(getDb().prepare(
    `INSERT INTO objectives (title, agent_context, workspace, created_by, status, session_id) VALUES ('Inbox sweep', ?, ?, ?, 'review', 'cc-sess-x')`,
  ).run(opts.bot ?? BOT, opts.workspace ?? WS, opts.owner ?? OWNER).lastInsertRowid)
}
const obj = (id: number) => getDb().prepare('SELECT * FROM objectives WHERE id = ?').get(id) as Loose
const readAreas = (id: number) => botGoogleReadAreas(getDb(), sessionBotScope(obj(id)), obj(id).workspace, obj(id).created_by)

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
  createWorkspace({ slug: 'operationkit', name: 'Operation Kit', default_agent_pool: ['general'] })
  // A scoped bot needs the owner's "Who can use it" list to name it.
  setAccess('google-workspace', OWNER, { agents: [BOT, OTHER_BOT, 'general'], workspaces: null, allow_delegated: false })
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


/**
 * obj 902662 — a drafts-only bot is no longer a dead end. Card #902643 was a
 * read-only Gmail sweep by a bot whose pack says Google drafts only; 1145 told
 * the owner "an admin changes that on the bot's settings page", which no page
 * could do. Through the real routes, the real broker and a temp DB:
 *   1. the drafts-only bot gets "Allow <bot> to read Gmail (read-only)";
 *   2. the press opens Gmail READ for THAT bot, in THAT workspace, for THAT
 *      owner only: no write tool, no other service, no other bot, workspace or
 *      owner; the broker then lets gmail_list_inbox through and nothing more;
 *   3. an agent key (bearer) or another person cannot press it;
 *   4. the parked choice resumes the card by itself once access is in place,
 *      also when Google consent is still needed after the press;
 *   5. the press is one line on the card.
 */
describe('Allow a drafts-only bot to read one service (obj 902662)', () => {
  beforeEach(() => {
    readAreas(card()) // makes sure the table exists
    getDb().prepare('DELETE FROM bot_google_read_grants').run()
  })

  it('a drafts-only bot gets the one-click button instead of a dead end', async () => {
    connectGoogle([COMPOSE, READ])
    const id = card()
    const decisionId = raise(id)
    const view = await call('GET', `/api/access-needs/decisions/${decisionId}`, undefined, { cookie: ownerCookie })
    expect(view.status).toBe(200)
    expect(view.json.options.A[0]).toMatchObject({
      connector: 'google-workspace', area: 'gmail', level: 'read',
      state: 'allow_bot_read', button: 'Allow Example Client Success to read Gmail (read-only)', settings_path: null,
    })
    expect(view.json.options.A[0].text).toMatch(/\(read-only\) in your-org/)
    expect(JSON.stringify(view.json)).not.toContain('operator-refresh-secret')
  })

  it('the press changes only that bot, that workspace, that owner and Gmail read; the broker then allows Gmail reads only', async () => {
    connectGoogle([COMPOSE, READ])
    const id = card()
    const decisionId = raise(id)
    const other = card({ bot: OTHER_BOT })
    const otherWs = card({ workspace: 'operationkit' })
    const otherOwner = card({ owner: OTHER })
    const r = await call('POST', '/api/access-needs/allow-bot-read', { objective_id: id, decision_id: decisionId, connector: 'google-workspace', area: 'gmail' }, { cookie: ownerCookie })
    expect(r.status).toBe(200)
    expect(r.json.need.state).toBe('ready')

    expect(readAreas(id)).toEqual(['gmail'])
    expect(readAreas(other)).toEqual([])
    expect(readAreas(otherWs)).toEqual([])
    expect(readAreas(otherOwner)).toEqual([])
    const rows = getDb().prepare('SELECT bot_slug, workspace, owner_user_id, area FROM bot_google_read_grants').all()
    expect(rows).toEqual([{ bot_slug: BOT, workspace: WS, owner_user_id: OWNER, area: 'gmail' }])

    const access = brokerGoogle({ objective: obj(id), ownerUserId: OWNER, claims: {} } as Loose) as Loose
    expect(access.ok).toBe(true)
    expect(access.mode).toBe('drafts_only')
    expect(access.readAreas).toEqual(['gmail'])
    // Write tools and other services stay refused before any Google call.
    await expect(callGoogleTool(access, 'docs_read', { document_id: 'x' })).rejects.toBeInstanceOf(GoogleToolRefusal)
    await expect(callGoogleTool(access, 'calendar_create_event', { summary: 'x' })).rejects.toBeInstanceOf(GoogleToolRefusal)
    const otherAccess = brokerGoogle({ objective: obj(other), ownerUserId: OWNER, claims: {} } as Loose) as Loose
    await expect(callGoogleTool(otherAccess, GMAIL_LIST, {})).rejects.toThrow(/drafts only/)

    const line = getDb().prepare(`SELECT title FROM activity_log WHERE objective_id = ? AND json_extract(metadata, '$.kind') = 'bot_google_read_allowed'`).all(id) as { title: string }[]
    expect(line).toHaveLength(1)
    expect(line[0].title).toBe(`operator allowed ${BOT} to read Gmail (read-only) in ${WS}`)
  })

  it('an agent key, a bearer token or another person cannot press it, and a body cannot ask for another service', async () => {
    connectGoogle([COMPOSE, READ])
    const id = card()
    const decisionId = raise(id)
    const body = { objective_id: id, decision_id: decisionId, connector: 'google-workspace', area: 'gmail' }
    const bearer = await call('POST', '/api/access-needs/allow-bot-read', body, { bearer: ownerBearer })
    expect(bearer.status).toBe(403)
    expect(bearer.json.code).toBe('not_a_person')
    const casey = await call('POST', '/api/access-needs/allow-bot-read', body, { cookie: otherCookie })
    expect(casey.json.code).toBe('not_owner')
    const wider = await call('POST', '/api/access-needs/allow-bot-read', { ...body, area: 'drive' }, { cookie: ownerCookie })
    expect(wider.json.code).toBe('unknown_need')
    expect(readAreas(id)).toEqual([])
  })

  it('the parked decision resumes by itself once the bot may read and consent is in place', async () => {
    connectGoogle([COMPOSE]) // no gmail.readonly yet
    sendFollowUp.mockClear()
    const id = card({ owner: OWNER })
    const decisionId = raise(id)
    const chosen = await call('POST', `/api/decisions/${decisionId}/decide`, { choice: 'A' }, { cookie: ownerCookie })
    expect(chosen.json.outcome).toBe('waiting_access')
    const list = await call('GET', '/api/access-needs', undefined, { cookie: ownerCookie })
    expect(list.json.items.find((i: Loose) => i.objective_id === id).needs[0].state).toBe('allow_bot_read')

    // Press: the bot may read now, and the next step (Google consent) comes back.
    const r = await call('POST', '/api/access-needs/allow-bot-read', { objective_id: id, decision_id: decisionId, connector: 'google-workspace', area: 'gmail' }, { cookie: ownerCookie })
    expect(r.json.need).toMatchObject({ state: 'add_permission', connect_kind: 'oauth' })
    await tick()
    expect(sendFollowUp).not.toHaveBeenCalled()
    const start = await call('POST', '/api/access-needs/connect', { objective_id: id, decision_id: decisionId, connector: 'google-workspace', area: 'gmail', return_to: `/needs-you?decision=${decisionId}` }, { cookie: ownerCookie })
    const scopes = (new URL(start.json.redirect_url).searchParams.get('scope') || '').split(' ')
    expect(scopes).toContain(READ)
    expect(scopes.some(s => /gmail\.(send|modify)|gmail\.compose/.test(s))).toBe(false)

    connectGoogle([COMPOSE, READ]) // consent callback stored gmail.readonly
    await kickAccessSettle()
    await tick()
    expect(getDecision(getDb(), decisionId)!.outcome).toBe('sent')
    expect(statusOf(id)).toBe('working')
    expect(sendFollowUp).toHaveBeenCalledTimes(1)
  })

  it('a bot with full Google mode never sees the button', async () => {
    connectGoogle([COMPOSE, READ])
    const id = card({ bot: 'general' })
    const decisionId = raise(id)
    const view = await call('GET', `/api/access-needs/decisions/${decisionId}`, undefined, { cookie: ownerCookie })
    expect(view.json.options.A[0].state).toBe('ready')
  })
})
