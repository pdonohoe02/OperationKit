/**
 * Secure credential entry in a bot chat (obj 902617), over real HTTP against a
 * temp DB, with the bot's model replies scripted and EVERY request to the model
 * captured, so the tests can prove what the model never saw.
 *
 *   - a bot calls request_secret; the chat gets a masked token form; the
 *     person's browser saves it; the value lands encrypted in the workspace
 *     store and nowhere else: not in a chat row, a tool line, a response, the
 *     form row, the activity log, the console, or any later model request;
 *   - a login form saves each field as NAME_<FIELD>; a missing required field is refused;
 *   - only the person whose chat it is, in their signed-in browser, may save:
 *     an agent key, a Bearer token, another person and a scope they cannot
 *     write are all refused and write nothing;
 *   - asking for the same name again offers Replace; Replace bumps the store
 *     version; Delete removes it from the store;
 *   - the tool refuses a value argument and needs a workspace;
 *   - a key pasted into a message is cut out before it is stored or reaches the
 *     model, and a form to save it securely is offered instead; the message
 *     box's own "save securely" button saves without sending anything.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import http from 'http'
import express from 'express'
import cookieParser from 'cookie-parser'
import jwt from 'jsonwebtoken'

process.env.JWT_SECRET = 'test-secret-chat-secret-requests-xxxx'
const TMP_DB = path.join(os.tmpdir(), `cc-chat-secret-requests-${process.pid}-${Date.now()}.db`)
process.env.DB_PATH = TMP_DB
process.env.PORT = '59953'
process.env.SECRETS_MASTER_KEY = Buffer.alloc(32, 9).toString('base64')
const TMP_AGENTS = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-chat-secret-requests-agents-'))
process.env.AGENT_FILES_DIR = TMP_AGENTS
process.env.AGENT_CHAT_BUILTINS = '0'
process.env.AGENT_CHAT_PROVIDER = 'anthropic'
process.env.ANTHROPIC_API_KEY = 'test-anthropic-key-not-real'

const { initDb, getDb } = await import('../db/index.js')
const { default: router } = await import('./agent-chat.js')
const { createAgentKey } = await import('../lib/agent-keys.js')
const { getSecret, getSecretValue, setSecret } = await import('../services/secrets-store.js')
const { runChatTool, toolSpecsForContext } = await import('../services/agent-chat/tools.js')
const { findAgent } = await import('../services/agent-chat/engine.js')
const { redactChatPaste, looksHighEntropy } = await import('../services/agent-chat/chat-secret-requests.js')

type ToolContext = Parameters<typeof toolSpecsForContext>[0]

/** The parts of the API responses and DB rows these tests read. */
interface ChatMessage { role: string; tool_name?: string | null; content: string; meta?: { secret_request_id?: number } | null }
interface ChatRow { role: string; content: string; meta: string | null }
interface FormField { key: string; label: string; sensitive: boolean; optional: boolean }
interface FormView { id: number; status: string; tail: string | null; fields: FormField[]; existing: string[]; [k: string]: unknown }
interface ApiBody { messages: ChatMessage[]; request: FormView; saved: string[]; replaced: string[]; removed: string[]; error: string }

const ADMIN = 1
const MEMBER = 2
const OUTSIDER = 3
const WS = 'growth'
const SLUG = 'gtm'

// The values a person types. None of them may appear anywhere but the store.
const APIFY = 'apify_api_' + 'Zq81LmXv0PkW27sTt9RbYc4N'
const APIFY_2 = 'apify_api_' + 'Second7Vv2Ld0QnX91aRb3Kp'
const LOGIN_USER = 'operator.portal.user@example.test'
const LOGIN_PASS = 'P4ss-w0rd!Portal#2026-xyz'
const LOGIN_TOTP = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP'
const PASTED_OPENAI = 'sk-proj-' + 'T3stOnlyAbCdEfGhIjKlMnOpQrSt0123456789'
const PASTED_RANDOM = 'q9Zt4LmW2xR7vN1bK8sYp3Hc6Jd0FgAe5Ui'
const COMPOSER_VALUE = 'ghp_' + 'ComposerSaved0123456789abcdefghijklmn'
const LEFT_VALUE = 'lefttok_' + 'Wq7Rz2Lm9Xc4Vb1Nk8Ps3Td6'
const DEMOTE_VALUE = 'demotetok_' + 'Hy5Jg8Kd2Lf7Mq1Nw4Rx9Sz3'
const ALL_VALUES = [LEFT_VALUE, DEMOTE_VALUE, APIFY, APIFY_2, LOGIN_USER, LOGIN_PASS, LOGIN_TOTP, PASTED_OPENAI, PASTED_RANDOM, COMPOSER_VALUE]

let server: http.Server
let baseUrl: string
let agentKey = ''
/** Every request body the bot's model was sent. */
const modelBodies: string[] = []
let replies: unknown[] = []
const realFetch = globalThis.fetch
const consoleText: string[] = []

const textReply = (t: string) => ({ content: [{ type: 'text', text: t }], stop_reason: 'end_turn' })
const toolCall = (name: string, input: Record<string, unknown>) => ({ content: [{ type: 'tool_use', id: `tu-${name}-${Math.random().toString(36).slice(2)}`, name, input }], stop_reason: 'tool_use' })

function tokenFor(id: number, role: string) {
  return jwt.sign({ id, username: `user${id}`, role }, process.env.JWT_SECRET as string, { expiresIn: '1h' })
}
async function call(method: string, p: string, opts: { as?: number; role?: string; body?: unknown; key?: string; bearer?: boolean } = {}) {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (opts.key) headers.Authorization = `Bearer ${opts.key}`
  else if (opts.bearer && opts.as) headers.Authorization = `Bearer ${tokenFor(opts.as, opts.role ?? 'member')}`
  else if (opts.as) headers.Cookie = `token=${tokenFor(opts.as, opts.role ?? 'member')}`
  const res = await realFetch(`${baseUrl}/api/agent-chat${p}`, { method, headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) })
  const text = await res.text()
  let json = {} as ApiBody
  try { if (text) json = JSON.parse(text) as ApiBody } catch { /* not json */ }
  return { status: res.status, json, text }
}
const asAdmin = (method: string, p: string, body?: unknown) => call(method, p, { as: ADMIN, role: 'admin', body })
const asMember = (method: string, p: string, body?: unknown) => call(method, p, { as: MEMBER, role: 'member', body })

/** One message from the person; the model answers with `script`. */
async function say(text: string, script: unknown[], who: 'admin' | 'member' = 'member') {
  replies = [...script]
  const r = who === 'admin' ? await asAdmin('POST', `/agents/${SLUG}/messages`, { text }) : await asMember('POST', `/agents/${SLUG}/messages`, { text })
  expect([200, 202]).toContain(r.status)
  return r
}

const wsScope = { scopeType: 'workspace' as const, workspace: WS }
const chatRows = () => getDb().prepare('SELECT * FROM agent_chat_messages ORDER BY id').all() as ChatRow[]

/** Nothing outside the store may hold any value the person typed. */
function expectNoValueAnywhere(extra: unknown[] = []) {
  const db = getDb()
  const haystack = [
    JSON.stringify(chatRows()),
    JSON.stringify(db.prepare('SELECT * FROM agent_chat_secret_requests').all()),
    JSON.stringify(db.prepare('SELECT * FROM activity_log').all()),
    JSON.stringify(db.prepare('SELECT * FROM secret_access_log').all()),
    JSON.stringify(db.prepare('SELECT * FROM agent_chat_turn_jobs').all()),
    ...modelBodies,
    ...consoleText,
    ...extra.map(x => (typeof x === 'string' ? x : JSON.stringify(x))),
  ].join('\n')
  for (const v of ALL_VALUES) expect(haystack).not.toContain(v)
}

function writeBot(slug: string, name: string) {
  fs.mkdirSync(path.join(TMP_AGENTS, slug), { recursive: true })
  fs.writeFileSync(path.join(TMP_AGENTS, slug, 'agent.yaml'), `name: ${name}\nsystem_prompt: You help.\ntools: [list_objectives]\n`)
}

beforeAll(async () => {
  if (fs.existsSync(TMP_DB)) fs.unlinkSync(TMP_DB)
  initDb()
  const db = getDb()
  db.prepare(`INSERT INTO users (id, username, password_hash, role) VALUES (?, 'user1', 'x', 'admin')`).run(ADMIN)
  db.prepare(`INSERT INTO users (id, username, password_hash, role) VALUES (?, 'user2', 'x', 'member')`).run(MEMBER)
  db.prepare(`INSERT INTO users (id, username, password_hash, role) VALUES (?, 'user3', 'x', 'member')`).run(OUTSIDER)
  for (const ws of [WS, 'other']) db.prepare(`INSERT OR IGNORE INTO workspaces (slug, name) VALUES (?, ?)`).run(ws, ws)
  db.prepare(`INSERT INTO user_workspaces (user_id, workspace, role, objective_visibility) VALUES (?, ?, 'member', 'all')`).run(MEMBER, WS)
  db.prepare(`INSERT INTO user_workspaces (user_id, workspace, role, objective_visibility) VALUES (?, ?, 'member', 'all')`).run(OUTSIDER, 'other')
  writeBot(SLUG, 'GTM Engineer')
  const k = createAgentKey({ id: MEMBER, role: 'member' }, { label: 'outside-bot' })
  if (!k.ok) throw new Error(k.error)
  agentKey = k.key.token

  // The model: scripted, and every request it is sent is captured.
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input)
    if (!url.includes('anthropic.com')) return realFetch(input as RequestInfo, init)
    modelBodies.push(String(init?.body ?? ''))
    const r = replies.length ? replies.shift() : textReply('ok')
    return new Response(JSON.stringify(r), { status: 200, headers: { 'Content-Type': 'application/json' } })
  }) as typeof fetch
  for (const m of ['log', 'warn', 'error', 'info'] as const) {
    const orig = console[m].bind(console)
    vi.spyOn(console, m).mockImplementation((...args: unknown[]) => { consoleText.push(args.map(a => (a instanceof Error ? `${a.message} ${a.stack}` : typeof a === 'string' ? a : JSON.stringify(a))).join(' ')); orig(...args) })
  }

  const app = express()
  app.use(express.json())
  app.use(cookieParser())
  app.use('/api/agent-chat', router)
  await new Promise<void>(resolve => { server = app.listen(0, () => resolve()) })
  const addr = server.address()
  baseUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`
  expect((await asAdmin('PUT', `/agents/${SLUG}/workspaces`, { workspaces: [WS] })).status).toBe(200)
})

afterAll(async () => {
  globalThis.fetch = realFetch
  vi.restoreAllMocks()
  await new Promise<void>(resolve => server.close(() => resolve()))
  for (const p of [TMP_DB, `${TMP_DB}-wal`, `${TMP_DB}-shm`]) fs.rmSync(p, { force: true })
  fs.rmSync(TMP_AGENTS, { recursive: true, force: true })
})

/** The form id the bot's request_secret tool line points at. */
function formIdFrom(messages: ChatMessage[]): number {
  const row = messages.find(m => m.role === 'tool' && m.tool_name === 'request_secret' && typeof m.meta?.secret_request_id === 'number')
  expect(row).toBeTruthy()
  return row!.meta!.secret_request_id!
}

describe('request_secret in a bot chat: token form', () => {
  let formId = 0

  it('the bot asks; the chat gets a masked form that names the secret but holds no value', async () => {
    const r = await say('Please pull the latest Apify runs', [
      toolCall('request_secret', { name: 'APIFY_API_TOKEN', label: 'Apify API token', description: 'Settings → Integrations in the Apify console.', kind: 'token' }),
      textReply('I put a secure form below for your Apify token.'),
    ])
    // The tool is offered to the model in a normal chat turn.
    expect(modelBodies[0]).toContain('"request_secret"')
    formId = formIdFrom(r.json.messages)
    const form = (await asMember('GET', `/secret-requests/${formId}`)).json.request
    expect(form).toMatchObject({ name: 'APIFY_API_TOKEN', label: 'Apify API token', kind: 'token', status: 'pending', workspace: WS, existing: [], origin: 'bot' })
    expect(form.fields).toEqual([{ key: '', label: 'Value', sensitive: true, optional: false }])
  })

  it('only the person whose chat it is, signed in in the browser, may save it', async () => {
    const body = { values: { '': APIFY } }
    expect((await call('POST', `/secret-requests/${formId}/save`, { key: agentKey, body })).status).toBe(403)
    expect((await call('POST', `/secret-requests/${formId}/save`, { as: MEMBER, bearer: true, body })).status).toBe(403)
    expect((await call('POST', `/secret-requests/${formId}/save`, { as: OUTSIDER, body })).status).toBe(404)
    // Another person (even an admin) cannot read or fill someone else's form.
    expect((await asAdmin('GET', `/secret-requests/${formId}`)).status).toBe(404)
    expect((await asAdmin('POST', `/secret-requests/${formId}/save`, body)).status).toBe(404)
    // A member may not write the install-wide (global) scope.
    expect((await asMember('POST', `/secret-requests/${formId}/save`, { ...body, scope: 'global' })).status).toBe(403)
    expect(getSecret(wsScope, 'APIFY_API_TOKEN')).toBeNull()
    expect(getSecret({ scopeType: 'global' }, 'APIFY_API_TOKEN')).toBeNull()
  })

  it('Save writes the value encrypted into the workspace store and the chat only learns the name', async () => {
    const r = await asMember('POST', `/secret-requests/${formId}/save`, { values: { '': APIFY } })
    expect(r.status).toBe(200)
    expect(r.text).not.toContain(APIFY)
    expect(r.json.saved).toEqual(['APIFY_API_TOKEN'])
    expect(r.json.request).toMatchObject({ status: 'saved', tail: `••••${APIFY.slice(-4)}`, saved_scope: `workspace:${WS}` })
    expect(getSecretValue(wsScope, 'APIFY_API_TOKEN')).toBe(APIFY)
    // The ciphertext is not the value.
    const stored = getDb().prepare("SELECT value_encrypted FROM secrets WHERE key = 'APIFY_API_TOKEN'").get() as { value_encrypted: string }
    expect(stored.value_encrypted).not.toContain(APIFY)
    const saved = chatRows().find(m => m.meta && JSON.parse(m.meta).kind === 'secret_saved')
    expect(saved?.content).toContain('Saved APIFY_API_TOKEN')
    expect(saved?.content).toContain('$APIFY_API_TOKEN')
    expectNoValueAnywhere([r.json])
  })

  it('the next turn tells the model it was saved, by name only', async () => {
    const before = modelBodies.length
    await say('Saved it, carry on', [textReply('Thanks, using $APIFY_API_TOKEN now.')])
    const body = modelBodies.slice(before).join('\n')
    expect(body).toContain('Saved APIFY_API_TOKEN')
    expectNoValueAnywhere()
  })

  it('asking for the same name again offers Replace; Replace bumps the version; Delete removes it', async () => {
    const r = await say('The Apify token was rotated', [
      toolCall('request_secret', { name: 'APIFY_API_TOKEN', label: 'New Apify token', description: 'The rotated one.' }),
      textReply('Form below.'),
    ])
    const id = formIdFrom(r.json.messages.filter(m => m.meta?.secret_request_id !== formId))
    const form = (await asMember('GET', `/secret-requests/${id}`)).json.request
    expect(form.existing).toEqual(['APIFY_API_TOKEN'])
    const saved = await asMember('POST', `/secret-requests/${id}/save`, { values: { '': APIFY_2 } })
    expect(saved.json.replaced).toEqual(['APIFY_API_TOKEN'])
    expect(getSecretValue(wsScope, 'APIFY_API_TOKEN')).toBe(APIFY_2)
    expect(getSecret(wsScope, 'APIFY_API_TOKEN')!.version).toBe(2)

    expect((await call('DELETE', `/secret-requests/${id}/secret`, { key: agentKey })).status).toBe(403)
    const del = await asMember('DELETE', `/secret-requests/${id}/secret`)
    expect(del.status).toBe(200)
    expect(del.json.removed).toEqual(['APIFY_API_TOKEN'])
    expect(del.json.request.status).toBe('removed')
    expect(getSecret(wsScope, 'APIFY_API_TOKEN')).toBeNull()
    // A closed form cannot be filled any more.
    expect((await asMember('POST', `/secret-requests/${id}/save`, { values: { '': APIFY } })).status).toBe(409)
    expectNoValueAnywhere()
  })

  it('Delete re-checks access: a person who has left the workspace cannot delete through the old form', async () => {
    const saved = await asMember('POST', `/agents/${SLUG}/secret-requests`, { name: 'LEFT_WS_TOKEN', value: LEFT_VALUE })
    expect(saved.status).toBe(200)
    const id = saved.json.request.id
    getDb().prepare('DELETE FROM user_workspaces WHERE user_id = ? AND workspace = ?').run(MEMBER, WS)
    try {
      const del = await asMember('DELETE', `/secret-requests/${id}/secret`)
      expect(del.status).toBe(403)
      expect(getSecretValue(wsScope, 'LEFT_WS_TOKEN')).toBe(LEFT_VALUE)
      expect((await asMember('GET', `/secret-requests/${id}`)).json.request.status).toBe('saved')
    } finally {
      getDb().prepare(`INSERT INTO user_workspaces (user_id, workspace, role, objective_visibility) VALUES (?, ?, 'member', 'all')`).run(MEMBER, WS)
    }
    // Back in the workspace, the same form deletes it.
    expect((await asMember('DELETE', `/secret-requests/${id}/secret`)).status).toBe(200)
    expect(getSecret(wsScope, 'LEFT_WS_TOKEN')).toBeNull()
    expectNoValueAnywhere()
  })

  it('Delete re-checks access: an admin demoted since a shared (global) save cannot delete it', async () => {
    const saved = await asAdmin('POST', `/agents/${SLUG}/secret-requests`, { name: 'SHARED_DEMOTE_TOKEN', value: DEMOTE_VALUE, scope: 'global' })
    expect(saved.status).toBe(200)
    expect(saved.json.request.saved_scope).toBe('global')
    const id = saved.json.request.id
    getDb().prepare(`UPDATE users SET role = 'member' WHERE id = ?`).run(ADMIN)
    try {
      const del = await call('DELETE', `/secret-requests/${id}/secret`, { as: ADMIN, role: 'member' })
      expect(del.status).toBe(403)
      expect(getSecretValue({ scopeType: 'global' }, 'SHARED_DEMOTE_TOKEN')).toBe(DEMOTE_VALUE)
      expect((await call('GET', `/secret-requests/${id}`, { as: ADMIN, role: 'member' })).json.request.status).toBe('saved')
    } finally {
      getDb().prepare(`UPDATE users SET role = 'admin' WHERE id = ?`).run(ADMIN)
    }
    expect((await asAdmin('DELETE', `/secret-requests/${id}/secret`)).status).toBe(200)
    expect(getSecret({ scopeType: 'global' }, 'SHARED_DEMOTE_TOKEN')).toBeNull()
    expectNoValueAnywhere()
  })
})

describe('request_secret: login form', () => {
  it('saves each field as NAME_<FIELD>, refuses a missing password, and keeps the values out of the chat', async () => {
    const r = await say('Log in to the Acme portal for me', [
      toolCall('request_secret', { name: 'ACME_PORTAL', label: 'Acme portal login', description: 'Your Acme reseller login.', kind: 'login' }),
      textReply('Login form below.'),
    ])
    const id = formIdFrom(r.json.messages)
    const form = (await asMember('GET', `/secret-requests/${id}`)).json.request
    expect(form.kind).toBe('login')
    expect(form.fields.map(f => [f.key, f.sensitive, f.optional])).toEqual([
      ['URL', false, true], ['USERNAME', false, false], ['PASSWORD', true, false], ['TOTP', true, true], ['NOTES', true, true],
    ])
    expect(form.store_names).toEqual(['ACME_PORTAL_URL', 'ACME_PORTAL_USERNAME', 'ACME_PORTAL_PASSWORD', 'ACME_PORTAL_TOTP', 'ACME_PORTAL_NOTES'])

    const missing = await asMember('POST', `/secret-requests/${id}/save`, { values: { USERNAME: LOGIN_USER } })
    expect(missing.status).toBe(400)
    expect(missing.json.error).toMatch(/Password is required/)
    expect(getSecret(wsScope, 'ACME_PORTAL_USERNAME')).toBeNull()

    const ok = await asMember('POST', `/secret-requests/${id}/save`, { values: { URL: 'https://portal.acme.test/login', USERNAME: LOGIN_USER, PASSWORD: LOGIN_PASS, TOTP: LOGIN_TOTP }, scope: 'workspace_user' })
    expect(ok.status).toBe(200)
    expect(ok.json.saved).toEqual(['ACME_PORTAL_URL', 'ACME_PORTAL_USERNAME', 'ACME_PORTAL_PASSWORD', 'ACME_PORTAL_TOTP'])
    expect(ok.json.request.tail).toBeNull()
    const mine = { scopeType: 'workspace_user' as const, workspace: WS, userId: MEMBER }
    expect(getSecretValue(mine, 'ACME_PORTAL_PASSWORD')).toBe(LOGIN_PASS)
    expect(getSecretValue(mine, 'ACME_PORTAL_TOTP')).toBe(LOGIN_TOTP)
    expect(getSecret(wsScope, 'ACME_PORTAL_PASSWORD')).toBeNull()
    expectNoValueAnywhere([ok.json])
  })

  it('a bad request is refused with a reason the bot can fix', async () => {
    const before = modelBodies.length
    await say('try a bad one', [toolCall('request_secret', { name: 'lower case', description: 'x' }), textReply('ok')])
    expect(modelBodies.slice(before).join('\n')).toMatch(/UPPER_SNAKE_CASE/)
  })
})

describe('request_secret: the tool itself', () => {
  const ctx = (extra: Record<string, unknown> = {}): ToolContext => ({
    userId: MEMBER, username: 'user2', workspace: WS, agent: findAgent(SLUG)!, kbRoot: os.tmpdir(), connectors: { mail: null, calendar: null }, ...extra,
  })

  it('refuses a value passed as an argument', async () => {
    await expect(runChatTool(ctx(), 'request_secret', { name: 'X_TOKEN', description: 'x', value: 'abc' })).rejects.toThrow(/never takes a value/)
  })

  it('is offered in every turn that acts for a person in a workspace (chat and wakes alike, obj 902483), never without a workspace', () => {
    const names = (c: ToolContext) => toolSpecsForContext(c).map(s => s.function.name)
    expect(names(ctx())).toContain('request_secret')
    expect(names(ctx({ botWake: { conversationId: 1, depth: 0 } }))).toContain('request_secret')
    expect(names(ctx({ workspace: '' }))).not.toContain('request_secret')
  })

  it('the kill switch hides it', () => {
    getDb().prepare(`INSERT OR REPLACE INTO settings (key, value) VALUES ('chat_secret_requests_enabled', '0')`).run()
    try {
      expect(toolSpecsForContext(ctx()).map(s => s.function.name)).not.toContain('request_secret')
    } finally {
      getDb().prepare(`DELETE FROM settings WHERE key = 'chat_secret_requests_enabled'`).run()
    }
  })
})

describe('a key pasted into the chat', () => {
  it('is cut out before it is stored or reaches the model, and a secure form is offered instead', async () => {
    const before = modelBodies.length
    const r = await say(`here is the openai key ${PASTED_OPENAI} and also ${PASTED_RANDOM} thanks`, [textReply('Got it.')])
    const user = chatRows().filter(m => m.role === 'user').pop()
    expect(user?.content).toContain('[REDACTED:OPENAI_API_KEY]')
    expect(user?.content).toContain('[REDACTED:PASTED_SECRET]')
    const offers = chatRows().filter(m => m.meta && JSON.parse(m.meta).kind === 'secret_paste_offer')
    expect(offers.length).toBe(2)
    const offerIds = offers.map(o => JSON.parse(o.meta ?? '{}').secret_request_id as number)
    const form = (await asMember('GET', `/secret-requests/${offerIds[0]}`)).json.request
    expect(form).toMatchObject({ origin: 'pasted', status: 'pending', name: 'OPENAI_API_KEY' })
    expect(modelBodies.slice(before).join('\n')).toContain('[REDACTED:OPENAI_API_KEY]')
    // The person may rename an offered form; a bot's form keeps its name.
    const saved = await asMember('POST', `/secret-requests/${offerIds[1]}/save`, { name: 'VENDOR_X_KEY', values: { '': PASTED_RANDOM } })
    expect(saved.status).toBe(200)
    expect(getSecretValue(wsScope, 'VENDOR_X_KEY')).toBe(PASTED_RANDOM)
    expectNoValueAnywhere([r.json, saved.json])
  })

  it('the message box can save a pasted key without sending it (browser only)', async () => {
    const body = { name: 'GITHUB_BOT_TOKEN', value: COMPOSER_VALUE }
    expect((await call('POST', `/agents/${SLUG}/secret-requests`, { key: agentKey, body })).status).toBe(403)
    expect((await call('POST', `/agents/${SLUG}/secret-requests`, { as: MEMBER, bearer: true, body })).status).toBe(403)
    const r = await asMember('POST', `/agents/${SLUG}/secret-requests`, body)
    expect(r.status).toBe(200)
    expect(r.json.saved).toEqual(['GITHUB_BOT_TOKEN'])
    expect(getSecretValue(wsScope, 'GITHUB_BOT_TOKEN')).toBe(COMPOSER_VALUE)
    expectNoValueAnywhere([r.json])
  })
})

describe('redactChatPaste', () => {
  it('cuts common key shapes and long random strings', () => {
    const cases: Array<[string, string]> = [
      ['ghp_' + 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8', 'GITHUB_TOKEN'],
      ['xoxb-' + '1234567890-abcdefghijKLMN', 'SLACK_BOT_TOKEN'],
      ['AKIA' + 'IOSFODNN7EXAMPLQ', 'AWS_ACCESS_KEY_ID'],
      ['sk-ant-' + 'api03-abcdefghijklmnopqrstu', 'ANTHROPIC_API_KEY'],
    ]
    for (const [v, name] of cases) {
      const out = redactChatPaste(`use ${v} please`)
      expect(out.text).not.toContain(v)
      if (name) expect(out.names).toContain(name)
    }
    expect(redactChatPaste(`token ${PASTED_RANDOM}`).text).toBe('token [REDACTED:PASTED_SECRET]')
  })

  it('leaves ordinary text alone: a git sha, a UUID, a URL, a branch name, a sentence', () => {
    const ok = [
      'merged 9d8043ba8f1c2e3d4b5a69788766554433221100 into main',
      'card 3f2c1d4e-5b6a-4c7d-8e9f-0a1b2c3d4e5f is done',
      'see https://example.com/a/very/long/path/Zq81LmXv0PkW27sTt9RbYc4Nxx',
      'branch cc/obj-902617-secure-credential-entry-in-chat-masked-t',
      'Please summarise the Q3 numbers for the board meeting tomorrow.',
    ]
    for (const t of ok) expect(redactChatPaste(t)).toEqual({ text: t, names: [] })
    expect(looksHighEntropy('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa1')).toBe(false)
  })
})

describe('secrets resolve server-side at use time', () => {
  it('a value saved through the form is what the store hands a session, never the chat', () => {
    setSecret({ scope: wsScope, key: 'LATER_KEY', value: 'later_value_for_spawn_0123456789' })
    expect(getSecretValue(wsScope, 'LATER_KEY')).toBe('later_value_for_spawn_0123456789')
    expect(JSON.stringify(chatRows())).not.toContain('later_value_for_spawn_0123456789')
  })
})
