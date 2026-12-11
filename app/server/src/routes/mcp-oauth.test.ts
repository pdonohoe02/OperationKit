/**
 * OAuth 2.1 on /api/mcp (obj 900912) — end to end, against the real routers.
 *
 * MCP OAuth ships OFF: the first block proves a fresh DB is off (every route
 * 404s, cc_oat_ is a 401, main's challenge), then an admin turns it on through
 * the real route and the rest of the suite runs with it on; a later block
 * switches it off again and proves live tokens stop at once.
 *
 * The app below is wired like index.ts: the public OAuth router first, then
 * cookies + the app-wide agentKeyGuard, the consent routes, the REST routers
 * and the MCP router. Every MCP tools/call goes MCP → loopback → guard → REST
 * route, so these tests exercise the same scope + workspace checks and the
 * same objective_audit trail a named agent key gets.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import http from 'http'
import crypto from 'crypto'
import express from 'express'
import cookieParser from 'cookie-parser'
import jwt from 'jsonwebtoken'

// The terminal bridge is never used here; stubbed so the suite loads without a built node-pty.
vi.mock('node-pty', () => ({ spawn: () => { throw new Error('node-pty is not available in this test') } }))

// SAFETY: temp DB bound before db/index is imported — never the live board.
const TMP_DB = path.join(os.tmpdir(), `cc-mcp-oauth-${process.pid}-${Date.now()}.db`)
process.env.DB_PATH = TMP_DB
process.env.JWT_SECRET = 'test-secret-mcp-oauth-xxxxxx'
delete process.env.CC_PUBLIC_URL
delete process.env.APP_BASE_URL
delete process.env.OK_DOMAIN
delete process.env.CC_MCP_OAUTH_ENABLED
// No public URL is configured here, so the dev/test flag lets the issuer follow
// the test server's own origin. A test below turns it off to prove the default.
process.env.CC_MCP_OAUTH_DEV_REQUEST_ORIGIN = '1'
const TMP_VAULT = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-mcp-oauth-vault-'))
process.env.CC_FILE_ROOTS = JSON.stringify([{ id: 'vault', path: TMP_VAULT, kind: 'vault' }])
process.env.CC_FILE_SHARED_PATHS = ''
process.env.SECOND_BRAIN_ROOT = TMP_VAULT

const { initDb, getDb } = await import('../db/index.js')
const { seedLegacyWorkspaces } = await import('../__fixtures__/legacy-workspaces.js')
const { issueApiKey } = await import('../lib/api-keys.js')
const { createAgentKey, revokeAgentKey } = await import('../lib/agent-keys.js')
const { agentKeyGuard } = await import('../middleware/agent-key-guard.js')
const { invalidateWorkspacesCache } = await import('../services/workspaces.js')
const { hashSecret, MCP_FORWARD_HEADER, REFRESH_REUSE_GRACE_MS, MAX_PENDING_CLIENTS_PER_IP, UNUSED_CLIENT_TTL_MS, mcpForwardNonce, mcpOAuthSwitch } = await import('../lib/mcp-oauth.js')
const { initMcpOAuthSchema } = await import('../db/schema/mcp-oauth.js')
const { spawnActor } = await import('../services/session-spawn-env.js')
const { createMcpOAuthRouter } = await import('./mcp-oauth.js')
const { default: consentRouter } = await import('./mcp-oauth-consent.js')
const { default: authRouter } = await import('./auth.js')
const { default: objectivesRouter } = await import('./objectives.js')
const { default: objectivesSearchRouter } = await import('./objectives-search.js')
const { default: docsRouter } = await import('./docs.js')
const { default: workspacesRouter } = await import('./workspaces.js')
const { default: agentControlRouter } = await import('./agent-control.js')
const { default: agentMcpRouter } = await import('./agent-mcp.js')

const ADMIN_ID = 1
const MEMBER_ID = 2
const WS = 'example'
const OTHER_WS = 'example2'
const REDIRECT = 'https://claude.ai/api/mcp/auth_callback'

/** JSON bodies the tests poke into (no-explicit-any is off for test files in eslint.config.mjs). */
type Loose = any

let server: http.Server
let base: string
let wsCard: number
let otherCard: number

const sessionCookie = (id: number, username: string, role: string) =>
  `token=${jwt.sign({ id, username, role }, process.env.JWT_SECRET as string, { expiresIn: '1h' })}`
const memberCookie = () => sessionCookie(MEMBER_ID, 'grokbot', 'member')
const adminCookie = () => sessionCookie(ADMIN_ID, 'admin', 'admin')

/** Every console line written during the suite — checked for token values at the end. */
const logged: string[] = []
/** Every secret value the suite saw — none may appear in a log line or a DB column. */
const secretsSeen = new Set<string>()

function seed(workspace: string, title: string): number {
  const r = getDb()
    .prepare(`INSERT INTO objectives (title, agent_context, workspace, created_by, status) VALUES (?, 'cto', ?, ?, 'review')`)
    .run(title, workspace, MEMBER_ID)
  return Number(r.lastInsertRowid)
}

beforeAll(async () => {
  for (const m of ['log', 'info', 'warn', 'error', 'debug'] as const) {
    const orig = console[m].bind(console)
    vi.spyOn(console, m).mockImplementation((...args: unknown[]) => {
      logged.push(args.map(a => (typeof a === 'string' ? a : (() => { try { return JSON.stringify(a) } catch { return String(a) } })())).join(' '))
      orig(...args)
    })
  }
  if (fs.existsSync(TMP_DB)) fs.unlinkSync(TMP_DB)
  initDb()
  await seedLegacyWorkspaces(getDb())
  invalidateWorkspacesCache()
  const ins = getDb().prepare(`INSERT INTO users (id, username, password_hash, role) VALUES (?, ?, 'x', ?)`)
  ins.run(ADMIN_ID, 'admin', 'admin')
  ins.run(MEMBER_ID, 'grokbot', 'member')
  getDb().prepare(`INSERT INTO user_workspaces (user_id, workspace, role) VALUES (?, ?, 'member')`).run(MEMBER_ID, WS)
  wsCard = seed(WS, 'Member workspace card')
  otherCard = seed(OTHER_WS, 'Other workspace card')

  const app = express()
  app.set('trust proxy', 'loopback')
  // The whole suite registers from 127.0.0.1, so the per-IP pending cap is lifted here (tested on its own below).
  app.use(createMcpOAuthRouter({ registerLimitPerMin: 10_000, tokenLimitPerMin: 10_000, maxPendingPerIp: 10_000 }))
  app.use(express.json())
  app.use(cookieParser())
  app.use(agentKeyGuard)
  app.use('/api/auth', authRouter)
  app.use('/api/objectives/search', objectivesSearchRouter)
  app.use('/api/objectives', objectivesRouter)
  app.use('/api/docs', docsRouter)
  app.use('/api/workspaces', workspacesRouter)
  app.use('/api/agent', agentControlRouter)
  app.use('/api/oauth', consentRouter)
  app.use('/api', agentMcpRouter)
  await new Promise<void>(r => { server = app.listen(0, '127.0.0.1', () => r()) })
  const addr = server.address(); if (!addr || typeof addr === 'string') throw new Error('no address')
  base = `http://127.0.0.1:${addr.port}`
})

afterAll(async () => {
  await new Promise<void>(r => server.close(() => r()))
  try { getDb().close() } catch {}
  for (const s of ['', '-wal', '-shm']) { const f = `${TMP_DB}${s}`; if (fs.existsSync(f)) fs.unlinkSync(f) }
  fs.rmSync(TMP_VAULT, { recursive: true, force: true })
  vi.restoreAllMocks()
})

// ── helpers ─────────────────────────────────────────────────────────────────

let rpcId = 1
async function rpc(token: string | null, method: string, params: unknown = {}, extra: Record<string, string> = {}) {
  const res = await fetch(`${base}/api/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...extra },
    body: JSON.stringify({ jsonrpc: '2.0', id: rpcId++, method, params }),
  })
  const text = await res.text()
  return { status: res.status, headers: res.headers, json: text ? JSON.parse(text) : null }
}

async function tool(token: string, name: string, args: Record<string, unknown> = {}) {
  const r = await rpc(token, 'tools/call', { name, arguments: args })
  expect(r.status).toBe(200)
  const result = r.json.result as { content: { text: string }[]; isError?: boolean; structuredContent?: Loose }
  return { result, data: result.isError ? null : JSON.parse(result.content[0].text) }
}

async function toolNames(token: string): Promise<string[]> {
  const r = await rpc(token, 'tools/list')
  expect(r.status).toBe(200)
  return (r.json.result.tools as { name: string }[]).map(t => t.name)
}

function pkce() {
  const verifier = crypto.randomBytes(48).toString('base64url')
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url')
  return { verifier, challenge }
}

async function register(meta: Record<string, unknown> = {}) {
  const res = await fetch(`${base}/oauth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ client_name: 'Claude', redirect_uris: [REDIRECT], token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'], ...meta }),
  })
  const json = await res.json() as Loose
  if (json.client_secret) secretsSeen.add(json.client_secret)
  return { status: res.status, json }
}

function authorizeQuery(clientId: string, challenge: string, extra: Record<string, string> = {}): URLSearchParams {
  return new URLSearchParams({
    response_type: 'code',
    client_id: clientId,
    redirect_uri: REDIRECT,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    state: 'xyz-state',
    resource: `${base}/api/mcp`,
    ...extra,
  })
}

async function consent(cookie: string, q: URLSearchParams, decision: Record<string, unknown>, headers: Record<string, string> = {}) {
  const res = await fetch(`${base}/api/oauth/authorize`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie, ...headers },
    body: JSON.stringify({ ...Object.fromEntries(q), ...decision }),
  })
  return { status: res.status, json: await res.json() as Loose }
}

async function token(body: Record<string, string>, headers: Record<string, string> = {}) {
  const res = await fetch(`${base}/oauth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...headers },
    body: new URLSearchParams(body).toString(),
  })
  const json = await res.json() as Loose
  if (json.access_token) secretsSeen.add(json.access_token)
  if (json.refresh_token) secretsSeen.add(json.refresh_token)
  return { status: res.status, headers: res.headers, json }
}

/** Full happy path up to tokens, for tests that only care about what comes after. */
async function connect(opts: { cookie?: string; scopes: string[]; workspaces: string[]; scopeParam?: string }) {
  const reg = await register()
  const { verifier, challenge } = pkce()
  const q = authorizeQuery(reg.json.client_id, challenge, opts.scopeParam ? { scope: opts.scopeParam } : {})
  const c = await consent(opts.cookie ?? memberCookie(), q, { approve: true, scopes: opts.scopes, workspaces: opts.workspaces })
  expect(c.status).toBe(200)
  const code = new URL(c.json.redirect).searchParams.get('code')!
  secretsSeen.add(code)
  const t = await token({ grant_type: 'authorization_code', code, code_verifier: verifier, client_id: reg.json.client_id, redirect_uri: REDIRECT })
  expect(t.status).toBe(200)
  return { clientId: reg.json.client_id as string, access: t.json.access_token as string, refresh: t.json.refresh_token as string }
}

// ── the kill switch: MCP OAuth is OFF until an admin turns it on ─────────────

const OAUTH_ROUTES: { method: string; path: string }[] = [
  { method: 'GET', path: '/.well-known/oauth-protected-resource' },
  { method: 'GET', path: '/.well-known/oauth-protected-resource/api/mcp' },
  { method: 'GET', path: '/.well-known/oauth-authorization-server' },
  { method: 'OPTIONS', path: '/.well-known/oauth-authorization-server' },
  { method: 'POST', path: '/oauth/register' },
  { method: 'POST', path: '/oauth/token' },
  { method: 'POST', path: '/oauth/revoke' },
  { method: 'OPTIONS', path: '/oauth/token' },
]
const CONSENT_ROUTES: { method: string; path: string }[] = [
  { method: 'GET', path: '/api/oauth/authorize?response_type=code&client_id=x' },
  { method: 'POST', path: '/api/oauth/authorize' },
  { method: 'GET', path: '/api/oauth/grants' },
  { method: 'DELETE', path: '/api/oauth/grants/1' },
]

const totalChanges = () => (getDb().prepare('SELECT total_changes() AS n').get() as { n: number }).n

/** Every OAuth route answers 404 and the DB sees not one write. */
async function expectAllOAuthRoutesOff() {
  const before = totalChanges()
  for (const r of OAUTH_ROUTES) {
    const res = await fetch(`${base}${r.path}`, {
      method: r.method,
      headers: { 'Content-Type': 'application/json', Origin: 'https://claude.ai', 'Access-Control-Request-Method': 'POST' },
      body: r.method === 'POST' ? JSON.stringify({ client_name: 'Claude', redirect_uris: [REDIRECT], token_endpoint_auth_method: 'none', grant_type: 'refresh_token', refresh_token: 'cc_ort_x', client_id: 'x', token: 'cc_oat_x' }) : undefined,
    })
    expect({ ...r, status: res.status }).toEqual({ ...r, status: 404 })
  }
  for (const r of CONSENT_ROUTES) {
    // Signed in as the admin: still 404 — the switch, not the login, decides.
    const res = await fetch(`${base}${r.path}`, {
      method: r.method,
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie() },
      body: r.method === 'POST' ? JSON.stringify({ approve: true }) : undefined,
    })
    expect({ ...r, status: res.status }).toEqual({ ...r, status: 404 })
    expect((await res.json() as Loose).error).toBe('mcp_oauth_disabled')
  }
  expect(totalChanges()).toBe(before)
  expect(getDb().prepare('SELECT COUNT(*) AS n FROM mcp_oauth_clients WHERE client_name = ?').get('Claude-off-probe')).toEqual({ n: 0 })
}

/** /api/mcp's 401 is byte-for-byte what main sent before OAuth existed. */
async function expectMainChallenge() {
  const unauth = await rpc(null, 'tools/list')
  expect(unauth.status).toBe(401)
  expect(unauth.headers.get('www-authenticate')).toBe('Bearer realm="command-center"')
  expect(unauth.json.error.message).toBe('Authentication required: Authorization: Bearer cc_live_…')
  const bogus = await rpc('cc_oat_not-a-real-token', 'tools/list')
  expect(bogus.status).toBe(401)
  expect(bogus.headers.get('www-authenticate')).toBe('Bearer realm="command-center", error="invalid_token"')
}

async function putSwitch(cookie: string | null, enabled: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(`${base}/api/oauth/settings`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}), ...headers },
    body: JSON.stringify({ enabled }),
  })
  return { status: res.status, json: await res.json() as Loose }
}

/** The cc_live_ regression — run with the switch off AND on. */
function bearerKeyRegression() {
  it('a named agent key lists and calls tools, and is still refused once revoked', async () => {
    const r = createAgentKey({ id: MEMBER_ID, role: 'member' }, { label: 'Grok: Example', scopes: ['board:read', 'vault:read'], workspaces: [WS] })
    if (!r.ok) throw new Error(r.error)
    secretsSeen.add(r.key.token)
    const names = await toolNames(r.key.token)
    expect(names).toContain('list_objectives')
    expect(names).not.toContain('create_objective')
    const card = await tool(r.key.token, 'get_objective', { id: wsCard })
    expect(card.result.isError).toBeFalsy()
    // The same key on REST (not audience-bound — a key is not an OAuth token).
    const rest = await fetch(`${base}/api/objectives/${wsCard}`, { headers: { Authorization: `Bearer ${r.key.token}` } })
    expect(rest.status).toBe(200)
    revokeAgentKey(MEMBER_ID, r.key.id)
    expect((await rpc(r.key.token, 'tools/list')).status).toBe(401)
  })

  it('the legacy per-user key still reads over MCP and is still read-only there', async () => {
    const legacy = issueApiKey(MEMBER_ID).token
    secretsSeen.add(legacy)
    expect((await rpc(legacy, 'tools/list')).status).toBe(200)
    const w = await tool(legacy, 'create_objective', { title: 'x', workspace: WS, idempotency_key: crypto.randomUUID() })
    expect(w.result.isError).toBe(true)
  })
}

describe('MCP OAuth is OFF by default', () => {
  it('a fresh DB seeds the switch off', () => {
    expect(getDb().prepare("SELECT value FROM settings WHERE key = 'mcp_oauth_enabled'").get()).toEqual({ value: '0' })
    expect(mcpOAuthSwitch()).toEqual({ enabled: false, source: 'setting' })
    // Re-running the migration never flips it (or overwrites an admin's choice).
    initMcpOAuthSchema(getDb())
    expect(mcpOAuthSwitch().enabled).toBe(false)
  })

  it('every OAuth endpoint and consent route answers 404 and writes nothing', async () => {
    await expectAllOAuthRoutesOff()
  })

  it('/api/mcp sends main\'s exact challenge, with no resource_metadata pointer', async () => {
    await expectMainChallenge()
  })

  describe('cc_live_ keys while OFF', bearerKeyRegression)

  it('only a cookie-signed-in admin may turn it on, and it is logged', async () => {
    // A member: 403. No credential: 401. An admin's bearer JWT: not a cookie → 403.
    expect((await putSwitch(memberCookie(), true)).status).toBe(403)
    expect((await putSwitch(null, true)).status).toBe(401)
    const adminJwt = adminCookie().slice('token='.length)
    expect((await putSwitch(null, true, { Authorization: `Bearer ${adminJwt}` })).status).toBe(403)
    // An agent key (even an admin's): never.
    const k = createAgentKey({ id: ADMIN_ID, role: 'admin' }, { label: 'admin bot', scopes: ['board:read'], workspaces: [WS] })
    if (!k.ok) throw new Error(k.error)
    secretsSeen.add(k.key.token)
    expect([401, 403]).toContain((await putSwitch(null, true, { Authorization: `Bearer ${k.key.token}` })).status)
    expect((await putSwitch(adminCookie(), 'yes')).status).toBe(400)
    expect(mcpOAuthSwitch().enabled).toBe(false)
    // Reading the switch is admin-only too, and works while off.
    expect((await fetch(`${base}/api/oauth/settings`, { headers: { Cookie: memberCookie() } })).status).toBe(403)
    const read = await (await fetch(`${base}/api/oauth/settings`, { headers: { Cookie: adminCookie() } })).json() as Loose
    expect(read).toMatchObject({ enabled: false, source: 'setting', locked_by_env: false })

    const on = await putSwitch(adminCookie(), true)
    expect(on.status).toBe(200)
    expect(on.json).toMatchObject({ enabled: true, source: 'setting' })
    const log = getDb().prepare("SELECT * FROM activity_log WHERE title = 'mcp_oauth_toggled' ORDER BY id DESC LIMIT 1").get() as Loose
    expect(log.event_type).toBe('decision')
    expect(JSON.parse(log.metadata)).toMatchObject({ kind: 'mcp_oauth_toggled', enabled: true, previous: false, actor_user_id: ADMIN_ID })
  })
})

// ── the acceptance test (switch ON from here): discovery → DCR → PKCE → token → tools → refresh → revoke ──

describe('end to end: a hosted agent connects over OAuth 2.1', () => {
  it('discovers, registers, gets consent, calls scope-filtered tools, refreshes and is revoked', async () => {
    // 1. Discovery: an unauthenticated MCP call is a 401 pointing at the PRM.
    const unauth = await rpc(null, 'initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'claude-ai', version: '1' } })
    expect(unauth.status).toBe(401)
    const challenge = unauth.headers.get('www-authenticate')!
    expect(challenge).toMatch(/^Bearer /)
    const prmUrl = /resource_metadata="([^"]+)"/.exec(challenge)![1]
    expect(prmUrl).toBe(`${base}/.well-known/oauth-protected-resource/api/mcp`)
    expect(challenge).toMatch(/scope="[^"]*board:read/)

    const prm = await (await fetch(prmUrl)).json() as Loose
    expect(prm.resource).toBe(`${base}/api/mcp`)
    expect(prm.authorization_servers).toEqual([base])
    expect(prm.scopes_supported).toContain('board:read')
    // The root form answers too (clients that try it first).
    expect((await (await fetch(`${base}/.well-known/oauth-protected-resource`)).json() as Loose).resource).toBe(prm.resource)

    const asRes = await fetch(`${prm.authorization_servers[0]}/.well-known/oauth-authorization-server`)
    expect(asRes.headers.get('access-control-allow-origin')).toBe('*')
    const as = await asRes.json() as Loose
    expect(as.issuer).toBe(base)
    expect(as.code_challenge_methods_supported).toEqual(['S256'])
    expect(as.grant_types_supported).toEqual(['authorization_code', 'refresh_token'])
    expect(as.response_types_supported).toEqual(['code'])
    expect(as.token_endpoint_auth_methods_supported).toContain('none')
    expect(as.authorization_endpoint).toBe(`${base}/oauth/authorize`)

    // 2. Dynamic client registration (public client, PKCE only).
    const regRes = await fetch(as.registration_endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ client_name: 'Claude', redirect_uris: [REDIRECT], token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'] }),
    })
    expect(regRes.status).toBe(201)
    const client = await regRes.json() as Loose
    expect(client.client_id).toMatch(/^mcp_/)
    expect(client.client_secret).toBeUndefined()
    expect(client.redirect_uris).toEqual([REDIRECT])

    // 3. Authorization request → the consent screen's data (signed-in member).
    const { verifier, challenge: codeChallenge } = pkce()
    const q = authorizeQuery(client.client_id, codeChallenge, { scope: 'board:read board:write vault:read' })
    const screen = await fetch(`${base}/api/oauth/authorize?${q}`, { headers: { Cookie: memberCookie() } })
    expect(screen.status).toBe(200)
    const s = await screen.json() as Loose
    expect(s.client.client_name).toBe('Claude')
    expect(s.client.redirect_host).toBe('claude.ai')
    expect(s.requested_scopes).toEqual(['board:read', 'board:write', 'vault:read'])
    // The member may only offer their own workspace.
    expect(s.workspaces.map((w: Loose) => w.slug)).toEqual([WS])

    // The person grants read only (narrower than asked), one workspace.
    const c = await consent(memberCookie(), q, { approve: true, scopes: ['board:read', 'vault:read'], workspaces: [WS] })
    expect(c.status).toBe(200)
    const back = new URL(c.json.redirect)
    expect(`${back.origin}${back.pathname}`).toBe(REDIRECT)
    expect(back.searchParams.get('state')).toBe('xyz-state')
    expect(back.searchParams.get('iss')).toBe(base)
    const code = back.searchParams.get('code')!
    secretsSeen.add(code)

    // 4. Token: code + PKCE verifier.
    const t = await token({ grant_type: 'authorization_code', code, code_verifier: verifier, client_id: client.client_id, redirect_uri: REDIRECT, resource: `${base}/api/mcp` })
    expect(t.status).toBe(200)
    expect(t.headers.get('cache-control')).toBe('no-store')
    expect(t.json.token_type).toBe('Bearer')
    expect(t.json.access_token).toMatch(/^cc_oat_/)
    expect(t.json.refresh_token).toMatch(/^cc_ort_/)
    expect(t.json.expires_in).toBe(3600)
    expect(t.json.scope).toBe('board:read vault:read')
    const access = t.json.access_token as string

    // 5. tools/list is scope-filtered: read tools yes, write tools no.
    const init = await rpc(access, 'initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'claude-ai', version: '1' } })
    expect(init.status).toBe(200)
    const names = await toolNames(access)
    expect(names).toEqual(expect.arrayContaining(['list_objectives', 'get_objective', 'search', 'whoami']))
    expect(names).not.toContain('create_objective')
    expect(names).not.toContain('update_status')
    expect(names).not.toContain('call_with_secret')

    // tools/call works and is workspace-limited exactly like a named key.
    const list = await tool(access, 'list_objectives', {})
    expect(list.result.isError).toBeFalsy()
    const rows = (list.data.objectives ?? list.data) as Loose[]
    const ids = rows.map((r: Loose) => r.id)
    expect(ids).toContain(wsCard)
    expect(ids).not.toContain(otherCard)
    const who = await tool(access, 'whoami')
    expect(who.data.key_label).toBe('OAuth: Claude')
    expect(who.data.scopes).toEqual(['board:read', 'vault:read'])
    expect(who.data.workspaces).toEqual([WS])

    // 6. Refresh: rotates both tokens; the new access token works.
    const r1 = await token({ grant_type: 'refresh_token', refresh_token: t.json.refresh_token, client_id: client.client_id })
    expect(r1.status).toBe(200)
    expect(r1.json.access_token).not.toBe(access)
    expect(r1.json.refresh_token).not.toBe(t.json.refresh_token)
    expect((await rpc(r1.json.access_token, 'tools/list')).status).toBe(200)

    // 7. Revoke the access token → 401 on the next MCP call, with the challenge.
    const rev = await fetch(as.revocation_endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token: r1.json.access_token, token_type_hint: 'access_token', client_id: client.client_id }).toString(),
    })
    expect(rev.status).toBe(200)
    const after = await rpc(r1.json.access_token, 'tools/list')
    expect(after.status).toBe(401)
    expect(after.headers.get('www-authenticate')).toMatch(/error="invalid_token"/)
    expect(after.headers.get('www-authenticate')).toMatch(/resource_metadata=/)

    // Revoking the refresh token ends the whole grant: its fresh access token dies too.
    const r2 = await token({ grant_type: 'refresh_token', refresh_token: r1.json.refresh_token, client_id: client.client_id })
    expect(r2.status).toBe(200)
    expect((await rpc(r2.json.access_token, 'tools/list')).status).toBe(200)
    await fetch(as.revocation_endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token: r2.json.refresh_token, client_id: client.client_id }).toString(),
    })
    expect((await rpc(r2.json.access_token, 'tools/list')).status).toBe(401)
    const r3 = await token({ grant_type: 'refresh_token', refresh_token: r2.json.refresh_token, client_id: client.client_id })
    expect(r3.status).toBe(400)
    expect(r3.json.error).toBe('invalid_grant')
  })

  it('a write over OAuth passes the same scope gate and lands in objective_audit as the OAuth grant', async () => {
    const { access } = await connect({ scopes: ['board:read', 'board:write'], workspaces: [WS], scopeParam: 'board:read board:write' })
    expect(await toolNames(access)).toContain('create_objective')
    const made = await tool(access, 'create_objective', { title: 'Filed by a hosted agent', workspace: WS, type: 'task', idempotency_key: crypto.randomUUID() })
    expect(made.result.isError).toBeFalsy()
    const id = made.data.id as number
    const card = getDb().prepare('SELECT workspace, agent_key_id, agent_key_label FROM objectives WHERE id = ?').get(id) as Loose
    expect(card.workspace).toBe(WS)
    expect(card.agent_key_id).toBeLessThan(0) // never collides with an agent_api_keys id
    expect(card.agent_key_label).toBe('OAuth: Claude')
    const audit = getDb().prepare("SELECT actor, pathway FROM objective_audit WHERE objective_id = ? AND event_type = 'create'").get(id) as Loose
    expect(audit.actor).toMatch(/^oauth_grant:\d+:OAuth: Claude$/)
    expect(audit.pathway).toBe('agent_api POST /api/objectives')

    // No board:done / board:start in the grant → the REST guard refuses with the same missing_scope.
    const done = await tool(access, 'update_status', { id, status: 'done' })
    expect(done.result.isError).toBe(true)
    expect(done.result.structuredContent.missing_scope).toBe('board:done')
    // A hosted app is not a named bot key: it cannot carry a delegated merge/deploy approval.
    const delegated = await tool(access, 'send_message', { id, message: 'approve', approval: 'merge', owner_bot: 'Grok: Anything' })
    expect(delegated.result.isError).toBe(true)
    expect(delegated.result.content[0].text).toMatch(/named agent key/)
    // Writing into a workspace that was not granted → refused by the guard.
    const outside = await tool(access, 'create_objective', { title: 'Nope', workspace: OTHER_WS, type: 'task', idempotency_key: crypto.randomUUID() })
    expect(outside.result.isError).toBe(true)
  })
})

// ── a token never exceeds the person or the chosen workspaces ────────────────

describe('a token never exceeds the granting person or the chosen workspaces', () => {
  it('a member cannot grant a workspace they are not in', async () => {
    const reg = await register()
    const { challenge } = pkce()
    const c = await consent(memberCookie(), authorizeQuery(reg.json.client_id, challenge), { approve: true, scopes: ['board:read'], workspaces: [OTHER_WS] })
    expect(c.status).toBe(403)
    expect(c.json.error).toMatch(/example2/)
  })

  it('the person cannot grant a scope the app did not ask for, nor an unknown scope', async () => {
    const reg = await register()
    const { challenge } = pkce()
    const q = authorizeQuery(reg.json.client_id, challenge, { scope: 'board:read' })
    expect((await consent(memberCookie(), q, { approve: true, scopes: ['board:read', 'board:done'], workspaces: [WS] })).status).toBe(400)
    expect((await consent(memberCookie(), q, { approve: true, scopes: ['admin:all'], workspaces: [WS] })).status).toBe(400)
    expect((await consent(memberCookie(), q, { approve: true, scopes: [], workspaces: [WS] })).status).toBe(400)
    expect((await consent(memberCookie(), q, { approve: true, scopes: ['board:read'], workspaces: [] })).status).toBe(400)
  })

  it('a granted card in another workspace is unreachable; the admin\'s own card list is not leaked', async () => {
    const { access } = await connect({ scopes: ['board:read'], workspaces: [WS] })
    const other = await tool(access, 'get_objective', { id: otherCard })
    expect(other.result.isError).toBe(true)
  })

  it('an admin token is still limited to the workspaces the admin ticked, and never reaches admin routes', async () => {
    const { access } = await connect({ cookie: adminCookie(), scopes: ['board:read'], workspaces: [OTHER_WS] })
    const list = await tool(access, 'list_objectives', {})
    const ids = ((list.data.objectives ?? list.data) as Loose[]).map((r: Loose) => r.id)
    expect(ids).toContain(otherCard)
    expect(ids).not.toContain(wsCard)
    // Direct REST use is outside the token's audience.
    const adminRoute = await fetch(`${base}/api/auth/users`, { headers: { Authorization: `Bearer ${access}` } })
    expect(adminRoute.status).toBe(401)
  })

  it('removing the person from a workspace removes it from every live token on the next call', async () => {
    getDb().prepare(`INSERT OR IGNORE INTO user_workspaces (user_id, workspace, role) VALUES (?, ?, 'member')`).run(MEMBER_ID, OTHER_WS)
    const { access } = await connect({ scopes: ['board:read'], workspaces: [OTHER_WS] })
    expect((await tool(access, 'get_objective', { id: otherCard })).result.isError).toBeFalsy()
    getDb().prepare('DELETE FROM user_workspaces WHERE user_id = ? AND workspace = ?').run(MEMBER_ID, OTHER_WS)
    expect((await tool(access, 'get_objective', { id: otherCard })).result.isError).toBe(true)
    const who = await tool(access, 'whoami')
    expect(who.data.workspaces ?? []).toEqual([])
  })

  it('an access token is audience-bound to /api/mcp: straight REST use and a forged forward header are 401', async () => {
    const { access } = await connect({ scopes: ['board:read'], workspaces: [WS] })
    const direct = await fetch(`${base}/api/objectives/${wsCard}`, { headers: { Authorization: `Bearer ${access}` } })
    expect(direct.status).toBe(401)
    const forged = await fetch(`${base}/api/objectives/${wsCard}`, { headers: { Authorization: `Bearer ${access}`, [MCP_FORWARD_HEADER]: 'guess' } })
    expect(forged.status).toBe(401)
  })

  it('only a signed-in person can decide: a bearer agent key, a bearer JWT and an OAuth token are refused', async () => {
    const reg = await register()
    const { challenge } = pkce()
    const q = authorizeQuery(reg.json.client_id, challenge)
    const key = createAgentKey({ id: MEMBER_ID, role: 'member' }, { label: 'bot', scopes: ['board:read'] })
    if (!key.ok) throw new Error(key.error)
    secretsSeen.add(key.key.token)
    const jwtBearer = jwt.sign({ id: MEMBER_ID, username: 'grokbot', role: 'member' }, process.env.JWT_SECRET as string)
    const { access } = await connect({ scopes: ['board:read'], workspaces: [WS] })
    for (const bearer of [key.key.token, jwtBearer, access]) {
      const r = await fetch(`${base}/api/oauth/authorize`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${bearer}` },
        body: JSON.stringify({ ...Object.fromEntries(q), approve: true, scopes: ['board:read'], workspaces: [WS] }),
      })
      expect([401, 403]).toContain(r.status)
    }
  })
})

// ── protocol hardening ───────────────────────────────────────────────────────

describe('authorization server rules', () => {
  it('PKCE is mandatory and S256-only; a wrong verifier fails', async () => {
    const reg = await register()
    const { verifier, challenge } = pkce()
    const plain = await fetch(`${base}/api/oauth/authorize?${authorizeQuery(reg.json.client_id, challenge, { code_challenge_method: 'plain' })}`, { headers: { Cookie: memberCookie() } })
    expect(plain.status).toBe(400)
    const plainBody = await plain.json() as Loose
    expect(plainBody.error).toBe('invalid_request')
    expect(plainBody.redirect).toMatch(/^https:\/\/claude\.ai\/api\/mcp\/auth_callback\?error=invalid_request/)

    const c = await consent(memberCookie(), authorizeQuery(reg.json.client_id, challenge), { approve: true, scopes: ['board:read'], workspaces: [WS] })
    const code = new URL(c.json.redirect).searchParams.get('code')!
    secretsSeen.add(code)
    // Flip the last character to one it is not, so the wrong verifier always differs.
    const wrongVerifier = `${verifier.slice(0, -1)}${verifier.endsWith('A') ? 'B' : 'A'}`
    expect(wrongVerifier).not.toBe(verifier)
    const bad = await token({ grant_type: 'authorization_code', code, code_verifier: wrongVerifier, client_id: reg.json.client_id })
    expect(bad.status).toBe(400)
    expect(bad.json.error).toBe('invalid_grant')
    // The code was burned by the failed attempt.
    expect((await token({ grant_type: 'authorization_code', code, code_verifier: verifier, client_id: reg.json.client_id })).json.error).toBe('invalid_grant')
  })

  it('a replayed authorization code revokes the tokens it produced', async () => {
    const reg = await register()
    const { verifier, challenge } = pkce()
    const c = await consent(memberCookie(), authorizeQuery(reg.json.client_id, challenge), { approve: true, scopes: ['board:read'], workspaces: [WS] })
    const code = new URL(c.json.redirect).searchParams.get('code')!
    secretsSeen.add(code)
    const first = await token({ grant_type: 'authorization_code', code, code_verifier: verifier, client_id: reg.json.client_id })
    expect(first.status).toBe(200)
    const again = await token({ grant_type: 'authorization_code', code, code_verifier: verifier, client_id: reg.json.client_id })
    expect(again.json.error).toBe('invalid_grant')
    expect((await rpc(first.json.access_token, 'tools/list')).status).toBe(401)
  })

  it('a refresh token reused right after rotation (client race) is refused but the connection survives', async () => {
    const { clientId, refresh } = await connect({ scopes: ['board:read'], workspaces: [WS] })
    const rotated = await token({ grant_type: 'refresh_token', refresh_token: refresh, client_id: clientId })
    expect(rotated.status).toBe(200)
    const race = await token({ grant_type: 'refresh_token', refresh_token: refresh, client_id: clientId })
    expect(race.json.error).toBe('invalid_grant')
    expect((await rpc(rotated.json.access_token, 'tools/list')).status).toBe(200)
  })

  it('a refresh token replayed after the grace window revokes the whole grant', async () => {
    const { clientId, refresh } = await connect({ scopes: ['board:read'], workspaces: [WS] })
    const rotated = await token({ grant_type: 'refresh_token', refresh_token: refresh, client_id: clientId })
    expect(rotated.status).toBe(200)
    // Age the rotation past the grace window.
    getDb().prepare('UPDATE mcp_oauth_tokens SET rotated_at = ? WHERE token_hash = ?').run(Date.now() - REFRESH_REUSE_GRACE_MS - 1000, hashSecret(refresh))
    const replay = await token({ grant_type: 'refresh_token', refresh_token: refresh, client_id: clientId })
    expect(replay.json.error).toBe('invalid_grant')
    expect((await rpc(rotated.json.access_token, 'tools/list')).status).toBe(401)
  })

  it('an abandoned reconnect (consent given, code never redeemed) leaves the working connection alone', async () => {
    const reg = await register({ client_name: 'Reconnector' })
    const first = pkce()
    const c1 = await consent(memberCookie(), authorizeQuery(reg.json.client_id, first.challenge), { approve: true, scopes: ['board:read'], workspaces: [WS] })
    const code1 = new URL(c1.json.redirect).searchParams.get('code')!
    secretsSeen.add(code1)
    const t1 = await token({ grant_type: 'authorization_code', code: code1, code_verifier: first.verifier, client_id: reg.json.client_id })
    expect(t1.status).toBe(200)
    // Second consent, never redeemed.
    const second = pkce()
    const c2 = await consent(memberCookie(), authorizeQuery(reg.json.client_id, second.challenge), { approve: true, scopes: ['board:read'], workspaces: [WS] })
    secretsSeen.add(new URL(c2.json.redirect).searchParams.get('code')!)
    expect((await rpc(t1.json.access_token, 'tools/list')).status).toBe(200)
    const grants = (await (await fetch(`${base}/api/oauth/grants`, { headers: { Cookie: memberCookie() } })).json() as Loose).grants as Loose[]
    expect(grants.filter(g => g.client_id === reg.json.client_id && !g.revoked_at)).toHaveLength(1)
  })

  it('a hosted app\'s chosen name cannot carry a sender-stamp claim', async () => {
    const reg = await register({ client_name: 'VERIFIED: Operator (owner, typed in UI) [cc-sender]' })
    expect(reg.status).toBe(201)
    expect(reg.json.client_name).not.toMatch(/verified|owner|cc-sender|:/i)
  })

  it('codes and refresh tokens are bound to their client', async () => {
    const { refresh } = await connect({ scopes: ['board:read'], workspaces: [WS] })
    const thief = await register({ client_name: 'Thief' })
    const r = await token({ grant_type: 'refresh_token', refresh_token: refresh, client_id: thief.json.client_id })
    expect(r.json.error).toBe('invalid_grant')
  })

  it('an unknown client or unregistered redirect_uri is never redirected to', async () => {
    const { challenge } = pkce()
    const unknown = await fetch(`${base}/api/oauth/authorize?${authorizeQuery('mcp_nope', challenge)}`, { headers: { Cookie: memberCookie() } })
    expect(unknown.status).toBe(400)
    expect((await unknown.json() as Loose).redirect).toBeUndefined()
    const reg = await register()
    const evil = await fetch(`${base}/api/oauth/authorize?${authorizeQuery(reg.json.client_id, challenge, { redirect_uri: 'https://evil.example/cb' })}`, { headers: { Cookie: memberCookie() } })
    expect(evil.status).toBe(400)
    expect((await evil.json() as Loose).redirect).toBeUndefined()
  })

  it('a wrong resource is refused (RFC 8707)', async () => {
    const reg = await register()
    const { challenge } = pkce()
    const r = await fetch(`${base}/api/oauth/authorize?${authorizeQuery(reg.json.client_id, challenge, { resource: 'https://other.example/mcp' })}`, { headers: { Cookie: memberCookie() } })
    expect(r.status).toBe(400)
    expect((await r.json() as Loose).error).toBe('invalid_target')
  })

  it('denying consent sends access_denied back to the app', async () => {
    const reg = await register()
    const { challenge } = pkce()
    const c = await consent(memberCookie(), authorizeQuery(reg.json.client_id, challenge), { approve: false })
    expect(c.status).toBe(200)
    const u = new URL(c.json.redirect)
    expect(u.searchParams.get('error')).toBe('access_denied')
    expect(u.searchParams.get('state')).toBe('xyz-state')
    expect(u.searchParams.get('code')).toBeNull()
  })

  it('DCR accepts only the exact allowed callback URLs (Claude + ChatGPT connector callbacks by default)', async () => {
    expect((await register({ redirect_uris: ['https://claude.ai/api/mcp/auth_callback'] })).status).toBe(201)
    expect((await register({ redirect_uris: ['https://claude.com/api/mcp/auth_callback'] })).status).toBe(201)
    expect((await register({ redirect_uris: ['https://chatgpt.com/connector_platform_oauth_redirect'] })).status).toBe(201)
    // Another path on an allowed host is refused: an open redirect there would otherwise get the code.
    expect((await register({ redirect_uris: ['https://claude.ai/cb'] })).status).toBe(400)
    expect((await register({ redirect_uris: ['https://claude.ai/api/mcp/other'] })).status).toBe(400)
    expect((await register({ redirect_uris: ['https://chatgpt.com/connector/oauth/abc123'] })).status).toBe(400)
    expect((await register({ redirect_uris: ['https://claude.ai/api/mcp/auth_callback/'] })).status).toBe(400)
    expect((await register({ redirect_uris: ['https://claude.ai/api/mcp/auth_callback?next=https://evil.example'] })).status).toBe(400)
    expect((await register({ redirect_uris: ['https://CLAUDE.ai/api/mcp/auth_callback'] })).status).toBe(400)
    expect((await register({ redirect_uris: ['https://evil.example/cb'] })).status).toBe(400)
    expect((await register({ redirect_uris: ['https://claude.ai.evil.example/api/mcp/auth_callback'] })).status).toBe(400)
    expect((await register({ redirect_uris: ['https://sub.claude.ai/api/mcp/auth_callback'] })).status).toBe(400)
    expect((await register({ redirect_uris: ['http://claude.ai/api/mcp/auth_callback'] })).status).toBe(400)
    expect((await register({ redirect_uris: ['https://claude.ai:8443/api/mcp/auth_callback'] })).status).toBe(400)
    expect((await register({ redirect_uris: ['https://user@claude.ai/api/mcp/auth_callback'] })).status).toBe(400)
    expect((await register({ redirect_uris: ['http://127.0.0.1:33418/callback'] })).status).toBe(400)
    expect((await register({ redirect_uris: ['cursor://anysphere.cursor-mcp/oauth/callback'] })).status).toBe(400)
    expect((await register({ redirect_uris: ['javascript:alert(1)'] })).status).toBe(400)
    expect((await register({ redirect_uris: ['https://claude.ai/api/mcp/auth_callback#frag'] })).status).toBe(400)
    expect((await register({ redirect_uris: [] })).status).toBe(400)
    expect((await register({ token_endpoint_auth_method: 'private_key_jwt' })).status).toBe(400)
    expect((await register({ redirect_uris: ['ms-msdt:/id PCWDiagnostic'] })).status).toBe(400)
  })

  it('a redirect_uri that is not byte-for-byte the registered one is never redirected to', async () => {
    const reg = await register({ redirect_uris: [REDIRECT] })
    const { challenge } = pkce()
    for (const wrong of [`${REDIRECT}/`, `${REDIRECT}?x=1`, 'https://claude.ai/api/mcp/other', 'https://claude.com/api/mcp/auth_callback']) {
      const res = await fetch(`${base}/api/oauth/authorize?${authorizeQuery(reg.json.client_id, challenge, { redirect_uri: wrong })}`, { headers: { Cookie: memberCookie() } })
      expect(res.status).toBe(400)
      const body = await res.json() as Loose
      expect(body.error).toBe('invalid_request')
      expect(body.redirect).toBeUndefined()
      const c = await consent(memberCookie(), authorizeQuery(reg.json.client_id, challenge, { redirect_uri: wrong }), { approve: true, scopes: ['board:read'], workspaces: [WS] })
      expect(c.status).toBe(400)
      expect(c.json.redirect).toBeUndefined()
    }
  })

  it('an admin edits the callback-URL allow-list; removing a URL stops apps already registered on it', async () => {
    const CHATGPT = 'https://chatgpt.com/connector_platform_oauth_redirect'
    const DEFAULTS = ['https://claude.ai/api/mcp/auth_callback', 'https://claude.com/api/mcp/auth_callback', CHATGPT]
    const reg = await register({ redirect_uris: [CHATGPT] })
    expect(reg.status).toBe(201)
    const put = (cookie: string, body: unknown) => fetch(`${base}/api/oauth/settings`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json', Cookie: cookie }, body: JSON.stringify(body),
    })
    const view0 = await (await fetch(`${base}/api/oauth/settings`, { headers: { Cookie: adminCookie() } })).json() as Loose
    expect(view0.redirect_uris).toEqual(DEFAULTS)
    // Members cannot; junk is refused (bare hosts, http, ports, wildcards, fragments); an admin can.
    expect((await put(memberCookie(), { redirect_uris: [CHATGPT] })).status).toBe(403)
    for (const junk of ['claude.ai', 'http://claude.ai/api/mcp/auth_callback', 'https://claude.ai:8443/cb', 'https://*.claude.ai/cb', 'https://claude.ai/cb#x', 'https://u@claude.ai/cb']) {
      expect((await put(adminCookie(), { redirect_uris: [junk] })).status).toBe(400)
    }
    const ok = await put(adminCookie(), { redirect_uris: ['https://claude.ai/api/mcp/auth_callback', 'https://claude.com/api/mcp/auth_callback', 'https://MCP.Example.org/oauth/cb'] })
    expect(ok.status).toBe(200)
    const view = await ok.json() as Loose
    expect(view.redirect_uris).toEqual(['https://claude.ai/api/mcp/auth_callback', 'https://claude.com/api/mcp/auth_callback', 'https://mcp.example.org/oauth/cb'])
    expect(view.enabled).toBe(true)
    expect(view.mcp_url).toBe(`${view.issuer}/api/mcp`)
    expect(getDb().prepare("SELECT COUNT(*) AS n FROM setting_changes WHERE key = 'mcp_oauth_redirect_uris'").get()).toEqual({ n: 1 })
    // The ChatGPT callback is gone: the existing registration cannot get a code any more.
    const { challenge } = pkce()
    const q = authorizeQuery(reg.json.client_id, challenge, { redirect_uri: CHATGPT })
    const res = await fetch(`${base}/api/oauth/authorize?${q}`, { headers: { Cookie: memberCookie() } })
    expect(res.status).toBe(400)
    expect(((await res.json()) as Loose).redirect).toBeUndefined()
    expect((await register({ redirect_uris: ['https://mcp.example.org/oauth/cb'] })).status).toBe(201)
    // Exact URL only: another path on the newly listed host is still refused.
    expect((await register({ redirect_uris: ['https://mcp.example.org/other'] })).status).toBe(400)
    // Back to the defaults for the rest of the suite.
    expect((await put(adminCookie(), { redirect_uris: DEFAULTS })).status).toBe(200)
  })

  it('board:decide, agents:admin and secrets:use are named-key only: never advertised, asked for or granted over OAuth', async () => {
    const meta = await (await fetch(`${base}/.well-known/oauth-authorization-server`)).json() as Loose
    const prm = await (await fetch(`${base}/.well-known/oauth-protected-resource/api/mcp`)).json() as Loose
    for (const s of ['board:decide', 'agents:admin', 'secrets:use']) {
      expect(meta.scopes_supported).not.toContain(s)
      expect(prm.scopes_supported).not.toContain(s)
    }
    const reg = await register()
    const { challenge } = pkce()
    const q = authorizeQuery(reg.json.client_id, challenge, { scope: 'board:read board:decide agents:admin secrets:use' })
    const view = await (await fetch(`${base}/api/oauth/authorize?${q}`, { headers: { Cookie: adminCookie() } })).json() as Loose
    expect(view.requested_scopes).toEqual(['board:read'])
    for (const extra of ['board:decide', 'secrets:use', 'agents:admin']) {
      const c = await consent(adminCookie(), q, { approve: true, scopes: ['board:read', extra], workspaces: [WS] })
      expect(c.status).toBe(400)
    }
  })

  it('a grant stored with secrets:use (from before it was excluded) never carries it', async () => {
    const { access } = await connect({ scopes: ['board:read'], workspaces: [WS] })
    const gid = (getDb().prepare('SELECT g.id FROM mcp_oauth_grants g JOIN mcp_oauth_tokens t ON t.grant_id = g.id WHERE t.token_hash = ?').get(hashSecret(access)) as { id: number }).id
    getDb().prepare('UPDATE mcp_oauth_grants SET scopes = ? WHERE id = ?').run(JSON.stringify(['board:read', 'secrets:use']), gid)
    const { resolveOAuthAccessToken } = await import('../lib/mcp-oauth.js')
    const r = resolveOAuthAccessToken(access) as Loose
    expect(r.status).toBe('ok')
    expect(JSON.stringify(r)).not.toContain('secrets:use')
  })

  it('an expired access token is a 401 with the resource_metadata challenge, and the refresh token still works', async () => {
    const { access, refresh, clientId } = await connect({ scopes: ['board:read'], workspaces: [WS] })
    expect((await rpc(access, 'tools/list')).status).toBe(200)
    getDb().prepare('UPDATE mcp_oauth_tokens SET expires_at = ? WHERE token_hash = ?').run(Date.now() - 1000, hashSecret(access))
    const expired = await rpc(access, 'tools/list')
    expect(expired.status).toBe(401)
    expect(expired.headers.get('www-authenticate')).toMatch(/resource_metadata="[^"]+\/\.well-known\/oauth-protected-resource\/api\/mcp"/)
    expect(expired.headers.get('www-authenticate')).toContain('error="invalid_token"')
    const t = await token({ grant_type: 'refresh_token', refresh_token: refresh, client_id: clientId })
    expect(t.status).toBe(200)
    expect((await rpc(t.json.access_token, 'tools/list')).status).toBe(200)
    // An expired refresh token is refused too.
    getDb().prepare('UPDATE mcp_oauth_tokens SET expires_at = ? WHERE token_hash = ?').run(Date.now() - 1000, hashSecret(t.json.refresh_token))
    const dead = await token({ grant_type: 'refresh_token', refresh_token: t.json.refresh_token, client_id: clientId })
    expect(dead.status).toBe(400)
    expect(dead.json.error).toBe('invalid_grant')
  })

  it('the issuer follows the configured public URL (a client install behind its own domain)', async () => {
    process.env.CC_PUBLIC_URL = 'https://ops.client-domain.example'
    try {
      const meta = await (await fetch(`${base}/.well-known/oauth-authorization-server`)).json() as Loose
      expect(meta.issuer).toBe('https://ops.client-domain.example')
      expect(meta.token_endpoint).toBe('https://ops.client-domain.example/oauth/token')
      const prm = await (await fetch(`${base}/.well-known/oauth-protected-resource/api/mcp`)).json() as Loose
      expect(prm.resource).toBe('https://ops.client-domain.example/api/mcp')
      expect(prm.authorization_servers).toEqual(['https://ops.client-domain.example'])
    } finally {
      delete process.env.CC_PUBLIC_URL
    }
  })

  it('a confidential client must authenticate (client_secret_basic)', async () => {
    const reg = await register({ token_endpoint_auth_method: 'client_secret_basic' })
    expect(reg.status).toBe(201)
    expect(reg.json.client_secret).toMatch(/^cc_ocs_/)
    const { verifier, challenge } = pkce()
    const c = await consent(memberCookie(), authorizeQuery(reg.json.client_id, challenge), { approve: true, scopes: ['board:read'], workspaces: [WS] })
    const code = new URL(c.json.redirect).searchParams.get('code')!
    secretsSeen.add(code)
    const wrong = await token({ grant_type: 'authorization_code', code, code_verifier: verifier }, {
      Authorization: `Basic ${Buffer.from(`${reg.json.client_id}:wrong`).toString('base64')}`,
    })
    expect(wrong.status).toBe(401)
    expect(wrong.json.error).toBe('invalid_client')
    // A failed client auth does not burn the code.
    const ok = await token({ grant_type: 'authorization_code', code, code_verifier: verifier }, {
      Authorization: `Basic ${Buffer.from(`${reg.json.client_id}:${reg.json.client_secret}`).toString('base64')}`,
    })
    expect(ok.status).toBe(200)
  })

  it('Settings → Connected apps lists the person\'s grants and revoking one kills its tokens', async () => {
    const { access } = await connect({ scopes: ['board:read'], workspaces: [WS] })
    const list = await fetch(`${base}/api/oauth/grants`, { headers: { Cookie: memberCookie() } })
    expect(list.status).toBe(200)
    const grants = (await list.json() as Loose).grants as Loose[]
    const live = grants.filter(g => !g.revoked_at)
    expect(live.length).toBeGreaterThan(0)
    expect(live[0]).toMatchObject({ client_name: 'Claude', scopes: ['board:read'], workspaces: [WS] })
    // Re-connecting the same app replaced (did not stack) the previous grant.
    const perClient = new Map<string, number>()
    for (const g of live) perClient.set(g.client_id, (perClient.get(g.client_id) ?? 0) + 1)
    expect([...perClient.values()].every(n => n === 1)).toBe(true)
    // Nobody else can revoke it.
    const target = live[0].id
    const notMine = await fetch(`${base}/api/oauth/grants/${target}`, { method: 'DELETE', headers: { Cookie: adminCookie() } })
    expect(notMine.status).toBe(404)
    // The person can.
    const grantOfAccess = (getDb().prepare('SELECT grant_id FROM mcp_oauth_tokens WHERE token_hash = ?').get(hashSecret(access)) as Loose).grant_id
    const del = await fetch(`${base}/api/oauth/grants/${grantOfAccess}`, { method: 'DELETE', headers: { Cookie: memberCookie() } })
    expect(del.status).toBe(200)
    expect((await rpc(access, 'tools/list')).status).toBe(401)
  })
})

// ── existing cc_live_ keys are unchanged ─────────────────────────────────────

describe('regression: Bearer cc_live_ keys keep working unchanged (switch ON)', bearerKeyRegression)

// ── turning it back off ─────────────────────────────────────────────────────

describe('turning MCP OAuth off stops live tokens at once', () => {
  it('a working token and refresh token are refused the moment an admin switches it off', async () => {
    const { clientId, access, refresh } = await connect({ scopes: ['board:read'], workspaces: [WS], scopeParam: 'board:read' })
    expect((await rpc(access, 'tools/list')).status).toBe(200)

    const off = await putSwitch(adminCookie(), false)
    expect(off.status).toBe(200)
    expect(off.json.enabled).toBe(false)
    const log = getDb().prepare("SELECT metadata FROM activity_log WHERE title = 'mcp_oauth_toggled' ORDER BY id DESC LIMIT 1").get() as Loose
    expect(JSON.parse(log.metadata)).toMatchObject({ enabled: false, previous: true, actor_user_id: ADMIN_ID })

    // requireAuth path (/api/mcp): 401 with main's invalid_token challenge.
    const viaMcp = await rpc(access, 'tools/list')
    expect(viaMcp.status).toBe(401)
    expect(viaMcp.headers.get('www-authenticate')).toBe('Bearer realm="command-center", error="invalid_token"')
    // agentKeyGuard path: even on a forwarded call carrying the real nonce.
    const fwd = await fetch(`${base}/api/objectives/${wsCard}`, { headers: { Authorization: `Bearer ${access}`, [MCP_FORWARD_HEADER]: mcpForwardNonce() } })
    expect(fwd.status).toBe(401)
    const direct = await fetch(`${base}/api/objectives/${wsCard}`, { headers: { Authorization: `Bearer ${access}` } })
    expect(direct.status).toBe(401)
    // The refresh token cannot mint a new one: the token endpoint is gone.
    const r = await fetch(`${base}/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: refresh, client_id: clientId }).toString(),
    })
    expect(r.status).toBe(404)

    await expectAllOAuthRoutesOff()
    await expectMainChallenge()
  })

  describe('cc_live_ keys while switched back OFF', bearerKeyRegression)

  it('the environment pin wins over the setting, and the admin route says so', async () => {
    expect((await putSwitch(adminCookie(), true)).status).toBe(200)
    process.env.CC_MCP_OAUTH_ENABLED = '0'
    try {
      expect(mcpOAuthSwitch()).toEqual({ enabled: false, source: 'env' })
      expect((await fetch(`${base}/.well-known/oauth-authorization-server`)).status).toBe(404)
      const locked = await putSwitch(adminCookie(), true)
      expect(locked.status).toBe(409)
      expect(locked.json.locked_by_env).toBe(true)
    } finally {
      delete process.env.CC_MCP_OAUTH_ENABLED
    }
    // Back on for the suites below.
    expect(mcpOAuthSwitch()).toEqual({ enabled: true, source: 'setting' })
    expect((await fetch(`${base}/.well-known/oauth-authorization-server`)).status).toBe(200)
  })
})

// ── review fixes: worker spawn + registration abuse ─────────────────────────

describe('a card filed by an OAuth token never hands its worker the owner\'s connectors', () => {
  it('spawnActor narrows an OAuth-created card to no connectors', async () => {
    const { access } = await connect({ scopes: ['board:read', 'board:write'], workspaces: [WS], scopeParam: 'board:read board:write' })
    const made = await tool(access, 'create_objective', { title: 'OAuth spawn check', workspace: WS, type: 'task', idempotency_key: crypto.randomUUID() })
    const row = getDb().prepare('SELECT * FROM objectives WHERE id = ?').get(made.data.id) as Loose
    expect(row.agent_key_id).toBeLessThan(0)
    const actor = spawnActor(row, MEMBER_ID) as Loose
    expect(actor.agentKey).not.toBeNull()
    expect(actor.agentKey.connectors).toEqual([])
    // A keyless (person-made) card is unchanged: no key narrowing.
    expect((spawnActor({ ...row, agent_key_id: null }, MEMBER_ID) as Loose).agentKey).toBeNull()
  })
})

describe('an OAuth connection acts as its person, never as a bot', () => {
  it('loops refuse as_bot for an OAuth principal but still allow it for a named key', async () => {
    const { loopCallerForRequest } = await import('../services/loops/access.js')
    const user = { id: MEMBER_ID, username: 'grokbot', role: 'member' as const, created_at: '' }
    const deps = { botWorkspaceAllowlist: () => [WS] } as Loose
    const oauthReq = { user, authVia: 'agent_api_key', agentKey: { id: -7, label: 'OAuth: Claude', scopes: ['board:read'], workspaces: [WS], connectors: [], oauthGrantId: 7 } } as Loose
    const r = loopCallerForRequest(oauthReq, 'operation-kit-dev', getDb(), deps)
    expect(r.ok).toBe(false)
    expect((r as Loose).status).toBe(403)
    // Without as_bot the same principal acts as the person.
    const self = loopCallerForRequest(oauthReq, undefined, getDb(), deps)
    expect(self.ok).toBe(true)
    expect((self as Loose).actor).toMatchObject({ type: 'person', userId: MEMBER_ID, keyId: -7 })
  })
})

describe('registration is budgeted per IP, not per Authorization header', () => {
  it('a random Authorization header per request does not reset the budget', async () => {
    const mini = express()
    mini.set('trust proxy', 'loopback')
    mini.use(createMcpOAuthRouter({ registerLimitPerMin: 2, tokenLimitPerMin: 2, maxPendingPerIp: 10_000 }))
    const srv = await new Promise<http.Server>(r => { const s = mini.listen(0, '127.0.0.1', () => r(s)) })
    const port = (srv.address() as { port: number }).port
    const statuses: number[] = []
    for (let i = 0; i < 4; i++) {
      const res = await fetch(`http://127.0.0.1:${port}/oauth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer junk-${i}` },
        body: JSON.stringify({ client_name: 'Flood', redirect_uris: [REDIRECT], token_endpoint_auth_method: 'none' }),
      })
      statuses.push(res.status)
    }
    await new Promise<void>(r => srv.close(() => r()))
    expect(statuses).toEqual([201, 201, 429, 429])
  })
})

describe('unapproved registrations: per-IP cap, eviction at the global cap, 1-hour expiry', () => {
  async function miniServer(opts: { maxPending?: number } = {}) {
    const mini = express()
    mini.set('trust proxy', 'loopback')
    mini.use(createMcpOAuthRouter({ registerLimitPerMin: 10_000, tokenLimitPerMin: 10_000, ...opts }))
    const srv = await new Promise<http.Server>(r => { const s = mini.listen(0, '127.0.0.1', () => r(s)) })
    const port = (srv.address() as { port: number }).port
    const reg = async (ip: string) => {
      const res = await fetch(`http://127.0.0.1:${port}/oauth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': ip },
        body: JSON.stringify({ client_name: 'Flood', redirect_uris: [REDIRECT], token_endpoint_auth_method: 'none' }),
      })
      return { status: res.status, json: await res.json() as Loose }
    }
    return { reg, close: () => new Promise<void>(r => srv.close(() => r())) }
  }
  const pendingCount = () => (getDb().prepare(
    `SELECT COUNT(*) AS n FROM mcp_oauth_clients c WHERE c.last_used_at IS NULL
       AND NOT EXISTS (SELECT 1 FROM mcp_oauth_grants g WHERE g.client_id = c.client_id)`,
  ).get() as { n: number }).n

  it('one IP holds at most MAX_PENDING_CLIENTS_PER_IP unapproved registrations; another IP is unaffected', async () => {
    const { reg, close } = await miniServer()
    try {
      const a: number[] = []
      for (let i = 0; i < MAX_PENDING_CLIENTS_PER_IP + 2; i++) a.push((await reg('203.0.113.10')).status)
      expect(a.slice(0, MAX_PENDING_CLIENTS_PER_IP).every(s => s === 201)).toBe(true)
      const over = await reg('203.0.113.10')
      expect(over.status).toBe(429)
      expect(over.json.error).toBe('too_many_pending')
      // A fresh IP still registers after the first one hit its limit.
      expect((await reg('198.51.100.7')).status).toBe(201)
      // IPv6 is grouped by /56: another address in the same /56 shares the cap.
      for (let i = 0; i < MAX_PENDING_CLIENTS_PER_IP; i++) expect((await reg(`2001:db8:0:1::${i + 1}`)).status).toBe(201)
      expect((await reg('2001:db8:0:1::ff')).status).toBe(429)
      // The address is never stored, only a hash of its rate-limit key.
      const keys = getDb().prepare('SELECT DISTINCT registered_ip_key AS k FROM mcp_oauth_clients WHERE registered_ip_key IS NOT NULL').all() as { k: string }[]
      for (const { k } of keys) expect(k).toMatch(/^[0-9a-f]{64}$/)
    } finally { await close() }
  })

  it('one IP cannot exhaust the install-wide cap: at the cap the oldest unapproved registration is evicted', async () => {
    const CAP = 25
    const { reg, close } = await miniServer({ maxPending: CAP })
    try {
      // Many callers (each under its own per-IP cap) fill the pool past the global cap.
      const first = await reg('192.0.2.1')
      expect(first.status).toBe(201)
      for (let ip = 2; ip <= 6; ip++) for (let i = 0; i < 9; i++) expect((await reg(`192.0.2.${ip}`)).status).toBe(201)
      expect(pendingCount()).toBeLessThanOrEqual(CAP)
      // The very first one was evicted to make room, never a refusal.
      expect(getDb().prepare('SELECT 1 FROM mcp_oauth_clients WHERE client_id = ?').get(first.json.client_id)).toBeUndefined()
      // A brand-new caller (a real claude.ai connect) still gets in.
      const fresh = await reg('192.0.2.200')
      expect(fresh.status).toBe(201)
      expect(pendingCount()).toBeLessThanOrEqual(CAP)
      // An approved client is never evicted.
      const { clientId } = await connect({ scopes: ['board:read'], workspaces: [WS] })
      for (let i = 0; i < 9; i++) await reg('192.0.2.201')
      for (let i = 0; i < 9; i++) await reg('192.0.2.202')
      expect(getDb().prepare('SELECT 1 FROM mcp_oauth_clients WHERE client_id = ?').get(clientId)).toBeTruthy()
    } finally { await close() }
  })

  it('an unapproved registration expires after about an hour', async () => {
    expect(UNUSED_CLIENT_TTL_MS).toBe(60 * 60 * 1000)
    const { reg, close } = await miniServer()
    try {
      const old = await reg('192.0.2.77')
      expect(old.status).toBe(201)
      const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString().replace('T', ' ').slice(0, 19)
      getDb().prepare('UPDATE mcp_oauth_clients SET created_at = ? WHERE client_id = ?').run(twoHoursAgo, old.json.client_id)
      expect((await reg('192.0.2.78')).status).toBe(201) // any registration prunes first
      expect(getDb().prepare('SELECT 1 FROM mcp_oauth_clients WHERE client_id = ?').get(old.json.client_id)).toBeUndefined()
    } finally { await close() }
  })
})

describe('no public URL configured: OAuth is unavailable, never issued for the Host header', () => {
  it('metadata, register, token, revoke and authorize answer 503; the switch cannot be turned on; /api/mcp sends the plain challenge', async () => {
    delete process.env.CC_MCP_OAUTH_DEV_REQUEST_ORIGIN
    try {
      for (const p of ['/.well-known/oauth-authorization-server', '/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/api/mcp']) {
        const r = await fetch(`${base}${p}`, { headers: { Host: 'attacker.example' } })
        expect(r.status).toBe(503)
        const body = await r.json() as Loose
        expect(body.error_description).toContain('public URL')
        expect(JSON.stringify(body)).not.toContain('attacker.example')
      }
      for (const p of ['/oauth/register', '/oauth/token', '/oauth/revoke']) {
        const r = await fetch(`${base}${p}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Host: 'attacker.example' }, body: JSON.stringify({ redirect_uris: [REDIRECT] }) })
        expect(r.status).toBe(503)
      }
      const auth = await fetch(`${base}/api/oauth/authorize?client_id=x`, { headers: { Cookie: memberCookie() } })
      expect(auth.status).toBe(503)
      const view = await (await fetch(`${base}/api/oauth/settings`, { headers: { Cookie: adminCookie() } })).json() as Loose
      expect(view.issuer).toBeNull()
      expect(view.mcp_url).toBeNull()
      // Turning it on is refused until a public URL is set.
      await fetch(`${base}/api/oauth/settings`, { method: 'PUT', headers: { 'Content-Type': 'application/json', Cookie: adminCookie() }, body: JSON.stringify({ enabled: false }) })
      const on = await fetch(`${base}/api/oauth/settings`, { method: 'PUT', headers: { 'Content-Type': 'application/json', Cookie: adminCookie() }, body: JSON.stringify({ enabled: true }) })
      expect(on.status).toBe(409)
      expect(((await on.json()) as Loose).error).toBe('no_public_url')
      const unauth = await rpc(null, 'tools/list')
      expect(unauth.status).toBe(401)
      expect(unauth.headers.get('www-authenticate')).toBe('Bearer realm="command-center"')
      // A configured public URL makes it available again (and the issuer is that URL, not the Host).
      process.env.CC_PUBLIC_URL = 'https://ops.client-domain.example'
      try {
        const on2 = await fetch(`${base}/api/oauth/settings`, { method: 'PUT', headers: { 'Content-Type': 'application/json', Cookie: adminCookie() }, body: JSON.stringify({ enabled: true }) })
        expect(on2.status).toBe(200)
        const meta = await (await fetch(`${base}/.well-known/oauth-authorization-server`, { headers: { Host: 'attacker.example' } })).json() as Loose
        expect(meta.issuer).toBe('https://ops.client-domain.example')
      } finally {
        delete process.env.CC_PUBLIC_URL
      }
    } finally {
      process.env.CC_MCP_OAUTH_DEV_REQUEST_ORIGIN = '1'
    }
  })
})

// ── storage + logs ──────────────────────────────────────────────────────────

describe('tokens are stored hashed and never logged', () => {
  it('no raw token, code or client secret is in any OAuth table or any log line', () => {
    expect(secretsSeen.size).toBeGreaterThan(10)
    const tables = ['mcp_oauth_clients', 'mcp_oauth_grants', 'mcp_oauth_codes', 'mcp_oauth_tokens']
    const dump = tables.map(t => JSON.stringify(getDb().prepare(`SELECT * FROM ${t}`).all())).join('\n')
    const audit = JSON.stringify(getDb().prepare('SELECT * FROM objective_audit').all())
    const logs = logged.join('\n')
    for (const secret of secretsSeen) {
      if (secret.startsWith('cc_live_')) continue // agent keys are covered by their own suite
      expect(dump.includes(secret)).toBe(false)
      expect(audit.includes(secret)).toBe(false)
      expect(logs.includes(secret)).toBe(false)
    }
    // Every stored token is a SHA-256 hex digest.
    const hashes = getDb().prepare('SELECT token_hash FROM mcp_oauth_tokens').all() as { token_hash: string }[]
    expect(hashes.length).toBeGreaterThan(0)
    expect(hashes.every(h => /^[0-9a-f]{64}$/.test(h.token_hash))).toBe(true)
    const someAccess = [...secretsSeen].find(s => s.startsWith('cc_oat_'))!
    expect(getDb().prepare('SELECT 1 FROM mcp_oauth_tokens WHERE token_hash = ?').get(hashSecret(someAccess))).toBeTruthy()
  })
})
