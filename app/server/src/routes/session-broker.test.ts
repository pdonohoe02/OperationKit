/**
 * /api/session-broker (obj 901743, public issue #136): card sessions reach
 * GitHub, Google Workspace and workspace MCP servers through the host, with
 * their card-scoped CC_SESSION_TOKEN, and every request is scoped:
 *   - only the card's own token, only while the card is live and unchanged;
 *   - GitHub only for repos linked to the card's workspace, and only when the
 *     owner's connector rules allow this card (agent key, delegated card);
 *   - Google only within the card's connector mode (drafts_only refuses reads
 *     BEFORE any Google request), never returning the refresh token;
 *   - workspace MCP only for the card's own workspace, token added on the host.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import http from 'http'
import express from 'express'

const TMP_DB = path.join(os.tmpdir(), `cc-session-broker-${process.pid}-${Date.now()}.db`)
process.env.DB_PATH = TMP_DB
process.env.JWT_SECRET = 'test-secret-session-broker-xxxxxx'
process.env.SECRETS_MASTER_KEY = Buffer.alloc(32, 6).toString('base64')
process.env.TEST_CRED_ENCRYPTION_KEY = Buffer.alloc(32, 9).toString('base64')
process.env.GOOGLE_OAUTH_CLIENT_ID = 'broker-test-client.apps.googleusercontent.com'
process.env.GOOGLE_OAUTH_CLIENT_SECRET = 'GOCSPX-broker-test-client-secret'
process.env.CC_SESSION_BROKER_RATE_PER_MIN = '10000'

const { initDb, getDb } = await import('../db/index.js')
const { mintSessionToken } = await import('../lib/session-trust.js')
const githubTokens = await import('../services/user-github-tokens.js')
const google = await import('../services/user-google-connections.js')
const { setSecret } = await import('../services/secrets-store.js')
const { setAccess } = await import('../connectors/access.js')
const { mcpSecretKey, __setMcpFetchForTests } = await import('../services/workspace-mcp-servers.js')
const { __setGithubFetchForTests, __setGhRunnerForTests } = await import('../services/github-broker-relay.js')
const { default: router } = await import('./session-broker.js')
const { ensureConnectorBrokerShims, connectorBrokerSessionEnv } = await import('../services/connector-broker-shims.js')
const { execFile, spawnSync } = await import('child_process')
const hasGit = spawnSync('git', ['--version']).status === 0 && spawnSync('curl', ['--version']).status === 0

const OWNER = 11
const OTHER = 12
const PAT = 'github_pat_11BROKER_ownerSecret_0000000000'
const OTHER_PAT = 'github_pat_11BROKER_otherSecret_1111111111'
const REFRESH = '1//broker-owner-refresh-token-zzzzzzzz'
const ACCESS = 'ya29.broker-owner-access-token'
const MCP_TOKEN = 'mcp-server-secret-token-abcdef'

let server: http.Server
let baseUrl: string

interface GoogleCall { url: string; auth: string | null; method: string; body?: string }
let googleCalls: GoogleCall[] = []
interface McpCall { url: string; headers: Record<string, string>; body: string | undefined; method: string }
let mcpCalls: McpCall[] = []
interface UpstreamCall { url: string; auth: string | null; body: string; contentType: string | null }
let upstream: UpstreamCall[] = []
let upstreamStatus = 200
/** When set, the FIRST upstream request answers 302 to this Location (obj 902147). */
let upstreamRedirect: string | null = null
interface GhRun { argv: string[]; env: Record<string, string>; cwd: string }
let ghRuns: GhRun[] = []
let ghExit = 0
const INFO_REFS = '/api/session-broker/github/git/acme/app.git/info/refs?service=git-upload-pack'

const basic = (user: string, pass: string) => `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`
async function gitGet(p: string, authorization: string) {
  return fetch(`${baseUrl}${p}`, { headers: { authorization } })
}
async function gh(args: string[], token: string, ctx: { repo?: string; branch?: string }) {
  const form = new URLSearchParams()
  for (const a of args) form.append('a', a)
  if (ctx.repo) form.set('repo', ctx.repo)
  if (ctx.branch) form.set('branch', ctx.branch)
  const res = await fetch(`${baseUrl}/api/session-broker/github/gh`, {
    method: 'POST',
    headers: { 'X-CC-Session-Token': token, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: form.toString(),
  })
  return { status: res.status, text: await res.text(), exit: res.headers.get('x-cc-gh-exit'), stderrBytes: res.headers.get('x-cc-gh-stderr-bytes') }
}

function seedUser(id: number, username: string): void {
  getDb().prepare(`INSERT INTO users (id, username, password_hash, role) VALUES (?, ?, 'x', 'admin')`).run(id, username)
}

function addCard(id: number, over: Record<string, unknown> = {}): void {
  const row = { id, title: `card ${id}`, status: 'working', workspace: 'ws-a', project: 'app', created_by: OWNER, agent_context: 'general', ...over }
  const cols = Object.keys(row)
  getDb().prepare(`INSERT INTO objectives (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(...cols.map(c => (row as Record<string, unknown>)[c]))
}

function tokenFor(objectiveId: number, workspace = 'ws-a', actingUserId: number | null = OWNER): string {
  return mintSessionToken({ objectiveId, workspace, actingUserId })
}

async function get(p: string, token?: string) {
  const res = await fetch(`${baseUrl}${p}`, { headers: token ? { 'X-CC-Session-Token': token } : {} })
  return { status: res.status, text: await res.text() }
}

async function rpc(p: string, token: string, body: unknown) {
  const res = await fetch(`${baseUrl}${p}`, {
    method: 'POST',
    headers: { 'X-CC-Session-Token': token, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify(body),
  })
  const text = await res.text()
  return { status: res.status, text, json: text ? JSON.parse(text) : null }
}

beforeAll(async () => {
  if (fs.existsSync(TMP_DB)) fs.unlinkSync(TMP_DB)
  initDb()
  const app = express()
  app.use(express.json())
  app.use('/api/session-broker', router)
  await new Promise<void>(resolve => { server = app.listen(0, '127.0.0.1', () => resolve()) })
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw new Error('no address')
  baseUrl = `http://127.0.0.1:${addr.port}`

  google.__setFetchForTests(async (url: string, init?: RequestInit) => {
    const headers = new Headers(init?.headers)
    googleCalls.push({ url, auth: headers.get('authorization'), method: init?.method ?? 'GET', body: typeof init?.body === 'string' ? init.body : undefined })
    const j = (o: unknown) => new Response(JSON.stringify(o), { status: 200, headers: { 'content-type': 'application/json' } })
    const method = init?.method ?? 'GET'
    if (url === 'https://docs.googleapis.com/v1/documents' && method === 'POST') return j({ documentId: 'doc-1' })
    if (url.startsWith('https://docs.googleapis.com/v1/documents/doc-1') && method === 'GET') {
      return j({ documentId: 'doc-1', title: 'Notes', body: { content: [{ paragraph: { elements: [{ textRun: { content: 'Hello doc\n' } }] } }] } })
    }
    if (url === 'https://sheets.googleapis.com/v4/spreadsheets' && method === 'POST') return j({ spreadsheetId: 'sheet-1', sheets: [{ properties: { title: 'Sheet1' } }] })
    if (url.startsWith('https://www.googleapis.com/calendar/v3/calendars/primary/events?sendUpdates=none') && method === 'POST') {
      return j({ id: 'ev-1', htmlLink: 'https://calendar.google.com/event?eid=ev-1', summary: 'Sync', start: { dateTime: '2026-12-08T15:00:00Z' }, end: { dateTime: '2026-12-08T15:30:00Z' } })
    }
    if (url.startsWith('https://www.googleapis.com/drive/v3/files?')) return j({ files: [{ id: 'f-1', name: 'Plan', mimeType: 'application/vnd.google-apps.document', webViewLink: 'https://docs.google.com/document/d/f-1/edit' }] })
    // obj 902821 fixtures (made up): one thread of three messages — plain text, HTML-only, and one with neither.
    if (url.includes('/threads/t-html')) {
      const b64 = (t: string) => Buffer.from(t, 'utf8').toString('base64url')
      const hdr = (o: Record<string, string>) => Object.entries(o).map(([name, value]) => ({ name, value }))
      return j({
        id: 't-html',
        messages: [
          {
            id: 'tm1', threadId: 't-html', internalDate: '1765300000000', snippet: 'plain snippet',
            payload: {
              mimeType: 'multipart/alternative',
              headers: hdr({ From: 'Pat Sender <pat@example.com>', To: 'owner@example.com', Cc: 'cc@example.com', Date: 'Tue, 09 Dec 2026 10:00:00 +0000', Subject: 'Fixture thread', 'Message-ID': '<one@example.com>' }),
              parts: [
                { mimeType: 'text/plain', body: { data: b64('Plain body one.') } },
                { mimeType: 'text/html', body: { data: b64('<p>HTML twin that must not be used</p>') } },
              ],
            },
          },
          {
            id: 'tm2', threadId: 't-html', internalDate: '1765303600000', snippet: 'html snippet',
            payload: {
              mimeType: 'text/html',
              headers: hdr({ From: 'owner@example.com', To: 'pat@example.com', Date: 'Tue, 09 Dec 2026 11:00:00 +0000', Subject: 'Re: Fixture thread', 'Message-ID': '<two@example.com>', 'In-Reply-To': '<one@example.com>' }),
              body: { data: b64('<html><head><style>p{color:red}</style></head><body><p>Hello <b>there</b></p><script>alert(1)</script><p>Second &amp; last line</p></body></html>') },
            },
          },
          {
            id: 'tm3', threadId: 't-html', internalDate: '1765307200000', snippet: 'only a snippet',
            payload: { mimeType: 'multipart/mixed', headers: hdr({ From: 'pat@example.com', To: 'owner@example.com', Subject: 'Re: Fixture thread', 'Message-ID': '<three@example.com>', 'In-Reply-To': '<two@example.com>' }) },
          },
        ],
      })
    }
    if (url.includes('/threads/t-missing')) return new Response('{}', { status: 404, headers: { 'content-type': 'application/json' } })
    if (url.includes('/messages?') && url.includes('q=')) return j({ messages: [{ id: 's1', threadId: 't-html' }, { id: 's2', threadId: 't-other' }] })
    if (/\/messages\/s[12]\?/.test(url)) {
      const id = url.includes('/messages/s1') ? 's1' : 's2'
      return j({
        id, threadId: id === 's1' ? 't-html' : 't-other', internalDate: '1765300000000', snippet: `snippet ${id}`,
        payload: { headers: [{ name: 'From', value: 'pat@example.com' }, { name: 'To', value: 'owner@example.com' }, { name: 'Subject', value: `Fixture ${id}` }, { name: 'Date', value: 'Tue, 09 Dec 2026 10:00:00 +0000' }] },
      })
    }
    if (url.includes('/messages?')) return new Response(JSON.stringify({ messages: [{ id: 'm1' }] }), { status: 200, headers: { 'content-type': 'application/json' } })
    if (url.includes('/messages/m1')) {
      return new Response(JSON.stringify({ id: 'm1', snippet: 'hi', payload: { headers: [{ name: 'From', value: 'a@b.c' }, { name: 'Subject', value: 'Hello' }] } }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    if (url.endsWith('/drafts')) return new Response(JSON.stringify({ id: 'd1' }), { status: 200, headers: { 'content-type': 'application/json' } })
    return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
  })
  __setGithubFetchForTests(async (url, init) => {
    const body = init.body ? Buffer.from(await new Response(init.body as BodyInit).arrayBuffer()).toString('utf8') : ''
    const h = new Headers(init.headers)
    upstream.push({ url, auth: h.get('authorization'), body, contentType: h.get('content-type') })
    if (upstreamRedirect && upstream.length === 1) return new Response(null, { status: 302, headers: { location: upstreamRedirect } })
    if (upstreamStatus !== 200) return new Response('nope', { status: upstreamStatus, headers: { 'www-authenticate': 'Basic realm="GitHub"' } })
    const pkt = (x: string) => (Buffer.byteLength(x) + 4).toString(16).padStart(4, '0') + x
    return new Response(pkt('# service=git-upload-pack\n') + '0000' + pkt(`${'a'.repeat(40)} refs/heads/main\n`) + '0000', {
      status: 200,
      headers: { 'content-type': 'application/x-git-upload-pack-advertisement', 'set-cookie': 'x=1' },
    })
  })
  __setGhRunnerForTests(async (argv, env, cwd) => {
    ghRuns.push({ argv, env, cwd })
    return { code: ghExit, stdout: Buffer.from(`ran ${argv.join(' ')} with ${env.GH_TOKEN}\n`), stderr: Buffer.from('stderr-line\n') }
  })
  __setMcpFetchForTests(async (url: string, init?: RequestInit) => {
    mcpCalls.push({ url, headers: Object.fromEntries(new Headers(init?.headers).entries()), body: init?.body as string | undefined, method: init?.method ?? 'GET' })
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { tools: [] } }), { status: 200, headers: { 'content-type': 'application/json', 'mcp-session-id': 'sess-1' } })
  })
})

afterAll(async () => {
  __setGithubFetchForTests(null)
  __setGhRunnerForTests(null)
  google.__setFetchForTests(null)
  __setMcpFetchForTests(null)
  await new Promise<void>(resolve => server.close(() => resolve()))
  try { fs.unlinkSync(TMP_DB) } catch { /* gone */ }
})

beforeEach(() => {
  const db = getDb()
  db.exec(`DELETE FROM objectives; DELETE FROM user_github_tokens; DELETE FROM agent_api_keys; DELETE FROM users;
           DELETE FROM workspace_repos; DELETE FROM workspace_mcp_servers; DELETE FROM secrets;`)
  try { db.exec('DELETE FROM connector_access') } catch { /* lazy table */ }
  try { db.exec('DELETE FROM user_google_connections') } catch { /* lazy table */ }
  googleCalls = []
  mcpCalls = []
  upstream = []
  upstreamStatus = 200
  upstreamRedirect = null
  ghRuns = []
  ghExit = 0
  seedUser(OWNER, 'owner')
  seedUser(OTHER, 'other')
  for (const ws of ['ws-a', 'ws-b']) db.prepare(`INSERT OR IGNORE INTO workspaces (slug, name) VALUES (?, ?)`).run(ws, ws)
  db.prepare(`INSERT INTO workspace_repos (workspace, name, github) VALUES ('ws-a', 'app', 'Acme/App')`).run()
  db.prepare(`INSERT INTO workspace_repos (workspace, name, github) VALUES ('ws-b', 'other', 'acme/other-secret-repo')`).run()
  githubTokens.upsert(OWNER, { rawToken: PAT, login: 'owner-gh', githubUserId: 1, email: '1+owner-gh@users.noreply.github.com', scopes: null, tokenType: 'pat_fine' })
  githubTokens.upsert(OTHER, { rawToken: OTHER_PAT, login: 'other-gh', githubUserId: 2, email: '2+other-gh@users.noreply.github.com', scopes: null, tokenType: 'pat_fine' })
  google.upsert(OWNER, {
    googleEmail: 'owner@example.com',
    googleSub: 'sub-owner',
    refreshToken: REFRESH,
    accessToken: ACCESS,
    accessTokenExpiresAt: new Date(Date.now() + 3600_000).toISOString(),
    scopes: google.GOOGLE_SCOPES.join(' '),
    clientId: process.env.GOOGLE_OAUTH_CLIENT_ID as string,
  })
})

describe('auth: only the card\'s own live token', () => {
  it('no token / a forged token is a 401 (git gets a Basic challenge, never a credential)', async () => {
    addCard(1)
    const none = await fetch(`${baseUrl}${INFO_REFS}`)
    expect(none.status).toBe(401)
    expect(none.headers.get('www-authenticate')).toMatch(/^Basic /)
    expect((await get(INFO_REFS, 'ccs_forged.payload')).status).toBe(401)
    expect((await gitGet(INFO_REFS, basic('cc-session', 'ccs_forged.payload'))).status).toBe(401)
    expect((await gitGet(INFO_REFS, basic('x-access-token', tokenFor(1)))).status).toBe(401) // only the cc-session user
    expect(upstream).toHaveLength(0)
  })
  it('a request that came through a proxy (forwarding headers) is refused even with a valid token', async () => {
    addCard(4)
    const res = await fetch(`${baseUrl}${INFO_REFS}`, {
      headers: { 'X-CC-Session-Token': tokenFor(4), 'X-Forwarded-For': '203.0.113.9' },
    })
    expect(res.status).toBe(403)
    const text = await res.text()
    expect(text).toContain('not_on_box')
    expect(text).not.toContain(PAT)
    expect(upstream).toHaveLength(0)
  })
  it('an ended card\'s token stops working', async () => {
    addCard(2, { status: 'done' })
    const r = await get(INFO_REFS, tokenFor(2))
    expect(r.status).toBe(403)
    expect(r.text).toContain('card_ended')
    expect(upstream).toHaveLength(0)
  })
  it('a card reassigned since the token was minted is refused (never another person\'s connection)', async () => {
    addCard(3, { assigned_user_id: OTHER })
    const r = await get(INFO_REFS, tokenFor(3, 'ws-a', OWNER))
    expect(r.status).toBe(403)
    expect(r.text).toContain('owner_changed')
    expect(upstream).toHaveLength(0)
  })
})

describe('GitHub: the owner\'s token is never returned to a session (obj 901943)', () => {
  it('the two routes that used to return the raw token are retired (410), even for a fully allowed card', async () => {
    addCard(10)
    for (const p of [
      '/api/session-broker/github/token?repo=acme/app',
      '/api/session-broker/github/git-credential?protocol=https&host=github.com&path=Acme/App.git',
    ]) {
      const r = await get(p, tokenFor(10))
      expect(r.status, p).toBe(410)
      expect(r.text).toContain('github_token_not_issued')
      expect(r.text).not.toContain(PAT)
    }
  })
  it('git fetch is relayed for a linked repo: the credential is added on the host and is in no response', async () => {
    addCard(20)
    const res = await gitGet(INFO_REFS, basic('cc-session', tokenFor(20)))
    const body = await res.text()
    expect(res.status).toBe(200)
    expect(body).toContain('refs/heads/main')
    expect(res.headers.get('content-type')).toBe('application/x-git-upload-pack-advertisement')
    expect(upstream).toHaveLength(1)
    expect(upstream[0].url).toBe('https://github.com/acme/app.git/info/refs?service=git-upload-pack')
    expect(upstream[0].auth).toBe(`Basic ${Buffer.from(`x-access-token:${PAT}`).toString('base64')}`)
    const everything = body + JSON.stringify([...res.headers.entries()])
    expect(everything).not.toContain(PAT)
    expect(everything).not.toContain(Buffer.from(`x-access-token:${PAT}`).toString('base64'))
  })
  it('git push is relayed with the request body streamed to github.com', async () => {
    addCard(21)
    const res = await fetch(`${baseUrl}/api/session-broker/github/git/Acme/App.git/git-receive-pack`, {
      method: 'POST',
      headers: { authorization: basic('cc-session', tokenFor(21)), 'content-type': 'application/x-git-receive-pack-request' },
      body: 'PACK-bytes-from-the-session',
    })
    expect(res.status).toBe(200)
    expect(await res.text()).not.toContain(PAT)
    expect(upstream[0].url).toBe('https://github.com/acme/app.git/git-receive-pack')
    expect(upstream[0].body).toBe('PACK-bytes-from-the-session')
    expect(upstream[0].contentType).toBe('application/x-git-receive-pack-request')
  })
  it('a read-only (reviewer) session can fetch but not push', async () => {
    addCard(22)
    const ro = mintSessionToken({ objectiveId: 22, workspace: 'ws-a', actingUserId: OWNER, readOnly: true })
    expect((await gitGet(INFO_REFS, basic('cc-session', ro))).status).toBe(200)
    const push = await gitGet('/api/session-broker/github/git/acme/app.git/info/refs?service=git-receive-pack', basic('cc-session', ro))
    expect(push.status).toBe(403)
    expect(await push.text()).toContain('read_only_session')
    expect(upstream).toHaveLength(1)
  })
  it('only the smart-HTTP endpoints are relayed (no LFS, no dumb HTTP, no other path)', async () => {
    addCard(23)
    for (const p of [
      '/api/session-broker/github/git/acme/app.git/info/lfs/objects/batch',
      '/api/session-broker/github/git/acme/app.git/info/refs',
      '/api/session-broker/github/git/acme/app.git/HEAD',
      '/api/session-broker/github/git/acme/app.git/../../other/repo.git/info/refs?service=git-upload-pack',
    ]) {
      const r = await gitGet(p, basic('cc-session', tokenFor(23)))
      expect(r.status, p).toBeGreaterThanOrEqual(400)
    }
    expect(upstream).toHaveLength(0)
  })
  it('refusals never reflect request HTML as a renderable page (CodeQL js/reflected-xss)', async () => {
    addCard(24)
    const hostile = '<script>alert(1)</script>'
    const git = await gitGet(`/api/session-broker/github/git/acme/app.git/info/refs?service=${encodeURIComponent(hostile)}`, basic('cc-session', tokenFor(24)))
    expect(git.status).toBe(403)
    expect(git.headers.get('content-type')).toMatch(/^text\/plain/)
    expect(git.headers.get('x-content-type-options')).toBe('nosniff')
    expect(await git.text()).not.toContain('<script')
    const put = await fetch(`${baseUrl}/api/session-broker/github/git/acme/app.git/git-receive-pack`, { method: 'PUT', headers: { authorization: basic('cc-session', tokenFor(24)) } })
    expect(await put.text()).toBe('git_method: git-receive-pack is POST only.\n')
    const form = new URLSearchParams()
    form.append('a', hostile)
    form.set('repo', 'acme/app')
    const res = await fetch(`${baseUrl}/api/session-broker/github/gh`, {
      method: 'POST',
      headers: { 'X-CC-Session-Token': tokenFor(24), 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form.toString(),
    })
    expect(res.status).toBe(403)
    expect(res.headers.get('content-type')).toMatch(/^text\/plain/)
    expect(res.headers.get('x-content-type-options')).toBe('nosniff')
    expect(upstream).toHaveLength(0)
    expect(ghRuns).toHaveLength(0)
  })

  it('a repo linked only to ANOTHER workspace (or nowhere) is refused, and github.com is never called', async () => {
    addCard(12)
    for (const repo of ['acme/other-secret-repo', 'someone/random']) {
      const r = await get(`/api/session-broker/github/git/${repo}.git/info/refs?service=git-upload-pack`, tokenFor(12))
      expect(r.status, repo).toBe(403)
      expect(r.text).toContain('repo_out_of_scope')
    }
    addCard(18, { project: 'other' })
    expect((await get('/api/session-broker/github/git/acme/other-secret-repo.git/info/refs?service=git-upload-pack', tokenFor(18))).status).toBe(403)
    expect(upstream).toHaveLength(0)
  })
  it('GitHub rejecting the credential becomes a 403 with no challenge (git does not retry with the session token)', async () => {
    addCard(24)
    upstreamStatus = 401
    const r = await gitGet(INFO_REFS, basic('cc-session', tokenFor(24)))
    expect(r.status).toBe(403)
    expect(r.headers.get('www-authenticate')).toBeNull()
    expect(await r.text()).toContain('github_credential_rejected')
  })
  it('a card filed by an agent key without GitHub on its list is refused (rule re-checked per request)', async () => {
    const keyId = Number(getDb()
      .prepare(`INSERT INTO agent_api_keys (user_id, label, key_hash, last4, scopes, connectors) VALUES (?, 'cos-bot', 'h1', 'abcd', '[]', '[]')`)
      .run(OWNER).lastInsertRowid)
    addCard(15, { agent_key_id: keyId })
    const r = await get(INFO_REFS, tokenFor(15))
    expect(r.status).toBe(403)
    expect(r.text).toContain('github_key_connector')
    const g = await gh(['pr', 'list'], tokenFor(15), { repo: 'acme/app' })
    expect(g.status).toBe(403)
    expect(g.text).toContain('github_key_connector')
    expect(upstream).toHaveLength(0)
    expect(ghRuns).toHaveLength(0)
  })
  it('a delegated card gets the assignee\'s GitHub only after the assignee opts in', async () => {
    addCard(16, { created_by: OTHER, assigned_user_id: OWNER })
    expect((await get(INFO_REFS, tokenFor(16))).status).toBe(403)
    setAccess('github', OWNER, { agents: null, workspaces: null, allow_delegated: true })
    expect((await get(INFO_REFS, tokenFor(16))).status).toBe(200)
    expect(upstream.at(-1)?.auth).toBe(`Basic ${Buffer.from(`x-access-token:${PAT}`).toString('base64')}`)
  })
  it('a Settings → Secrets GH_TOKEN override still wins, used on the host only', async () => {
    setSecret({ scope: { scopeType: 'workspace', workspace: 'ws-a' }, key: 'GH_TOKEN', value: 'ghp_storeOverrideToken000000000' })
    addCard(17)
    const r = await get(INFO_REFS, tokenFor(17))
    expect(r.status).toBe(200)
    expect(r.text).not.toContain('ghp_storeOverrideToken000000000')
    expect(upstream.at(-1)?.auth).toBe(`Basic ${Buffer.from('x-access-token:ghp_storeOverrideToken000000000').toString('base64')}`)
  })
})

describe.skipIf(!hasGit)('end to end: real git through the session shims and this router', () => {
  it('git ls-remote on github.com reaches GitHub only via the relay, and nothing git sees holds the token', async () => {
    addCard(40)
    const bin = ensureConnectorBrokerShims(fs.mkdtempSync(path.join(os.tmpdir(), 'cc-e2e-bin-')))
    const base: Record<string, string> = {
      PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: fs.mkdtempSync(path.join(os.tmpdir(), 'cc-e2e-home-')),
      GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_ASKPASS: '/bin/false',
      GIT_TRACE_CURL: '1', GIT_TRACE_REDACT: '0', CC_GITHUB_BROKER: '1', CC_SESSION_TOKEN: tokenFor(40),
    }
    const env = { ...base, ...connectorBrokerSessionEnv(base, bin, `${baseUrl}/api/session-broker`) }
    const r = await new Promise<{ code: number; out: string }>(resolve => {
      execFile('git', ['ls-remote', 'https://github.com/Acme/App.git'], { env, encoding: 'utf8', timeout: 30_000 }, (err, stdout, stderr) => {
        resolve({ code: err ? 1 : 0, out: stdout + stderr })
      })
    })
    expect(r.code).toBe(0)
    expect(r.out).toContain('refs/heads/main')
    expect(r.out).not.toContain(PAT)
    expect(r.out).not.toContain(Buffer.from(`x-access-token:${PAT}`).toString('base64'))
    expect(upstream.map(u => u.url)).toEqual(['https://github.com/acme/app.git/info/refs?service=git-upload-pack'])
    expect(upstream[0].auth).toBe(`Basic ${Buffer.from(`x-access-token:${PAT}`).toString('base64')}`)
  })
})

describe('gh runs on the host; only its output comes back (obj 901943)', () => {
  it('an allowed command runs with the credential in the CHILD env only, pinned to the repo, and output is scrubbed', async () => {
    addCard(30)
    const r = await gh(['pr', 'view', '--json', 'title'], tokenFor(30), { repo: 'https://github.com/Acme/App.git', branch: 'feat/x' })
    expect(r.status).toBe(200)
    expect(r.exit).toBe('0')
    expect(ghRuns).toHaveLength(1)
    expect(ghRuns[0].argv).toEqual(['pr', 'view', 'feat/x', '--json', 'title'])
    expect(ghRuns[0].env.GH_TOKEN).toBe(PAT)
    expect(ghRuns[0].env.GH_REPO).toBe('acme/app')
    expect(ghRuns[0].env.GH_PROMPT_DISABLED).toBe('1')
    expect(ghRuns[0].env.HOME).toBe(ghRuns[0].cwd)
    expect(Object.keys(ghRuns[0].env).sort()).not.toContain('CC_SESSION_TOKEN')
    // The fake gh echoes its env: the credential is scrubbed from what the session sees.
    expect(r.text).toContain('[REDACTED]')
    expect(r.text).not.toContain(PAT)
    expect(r.text).toContain('stderr-line')
    expect(Number(r.stderrBytes)).toBe(Buffer.byteLength('stderr-line\n'))
  })
  it('pr create gets --head <session branch> when none is given; the exit code is passed back', async () => {
    addCard(31)
    ghExit = 1
    const r = await gh(['pr', 'create', '--title', 'T', '--body', 'see https://github.com/other/repo'], tokenFor(31), { repo: 'acme/app', branch: 'feat/y' })
    expect(r.status).toBe(200)
    expect(r.exit).toBe('1')
    expect(ghRuns[0].argv).toEqual(['pr', 'create', '--title', 'T', '--body', 'see https://github.com/other/repo', '--head', 'feat/y'])
  })
  it('refuses, before anything runs: gh auth / extension / graphql / other repos / host files / other hosts', async () => {
    addCard(32)
    const cases: [string[], string][] = [
      [['auth', 'token'], 'gh_command_not_allowed'],
      [['auth', 'status', '--show-token'], 'gh_command_not_allowed'],
      [['extension', 'install', 'x/y'], 'gh_command_not_allowed'],
      [['alias', 'set', 'x', '!sh'], 'gh_command_not_allowed'],
      [['repo', 'clone', 'acme/app'], 'gh_command_not_allowed'],
      [['secret', 'list'], 'gh_command_not_allowed'],
      [['api', 'graphql', '-f', 'query={viewer{login}}'], 'gh_api_graphql'],
      [['api', 'user'], 'repo_out_of_scope'],
      [['api', 'repos/acme/other-secret-repo/contents/x'], 'repo_out_of_scope'],
      [['api', 'repos/acme/app/../../../user'], 'gh_api_path'],
      [['api', 'https://api.github.com/user'], 'repo_out_of_scope'],
      [['api', 'https://api.github.com/repos/acme/app/issues'], 'repo_out_of_scope'],
      [['api', 'repos/acme/app/issues', '-F', 'body=@/etc/passwd'], 'gh_flag_not_allowed'],
      [['api', 'repos/acme/app/issues', '--input', '/etc/passwd'], 'gh_flag_not_allowed'],
      [['pr', 'view', '-R', 'acme/other-secret-repo'], 'repo_out_of_scope'],
      [['pr', 'view', 'https://github.com/acme/other-secret-repo/pull/1'], 'repo_out_of_scope'],
      [['pr', 'list', '--hostname', 'evil.example'], 'gh_flag_not_allowed'],
      [['pr', 'create', '--body-file', '/etc/passwd'], 'gh_flag_not_allowed'],
      [['pr', 'view', '--web'], 'gh_flag_not_allowed'],
      [['pr', 'merge', '12', '--admin'], 'gh_flag_not_allowed'],
      [['pr', 'view', '-c', 'https://github.com/acme/other-secret-repo/pull/1'], 'repo_out_of_scope'],
      [['pr', 'create', '-F', '/etc/passwd'], 'gh_flag_not_allowed'],
    ]
    for (const [args, code] of cases) {
      const r = await gh(args, tokenFor(32), { repo: 'acme/app' })
      expect(r.status, args.join(' ')).toBeGreaterThanOrEqual(400)
      expect(r.text, args.join(' ')).toContain(code)
      expect(r.text).not.toContain(PAT)
    }
    expect(ghRuns).toHaveLength(0)
  })
  it('a read-only (reviewer) session gets the read subcommands only', async () => {
    addCard(33)
    const ro = mintSessionToken({ objectiveId: 33, workspace: 'ws-a', actingUserId: OWNER, readOnly: true })
    expect((await gh(['pr', 'view', '12'], ro, { repo: 'acme/app' })).status).toBe(200)
    expect((await gh(['api', 'repos/acme/app/pulls/12/comments'], ro, { repo: 'acme/app' })).status).toBe(200)
    for (const args of [['pr', 'create', '--title', 'x', '--body', 'y'], ['pr', 'merge', '12'], ['api', '-X', 'POST', 'repos/acme/app/issues'], ['api', 'repos/acme/app/issues', '-f', 'title=x']]) {
      const r = await gh(args, ro, { repo: 'acme/app' })
      expect(r.status, args.join(' ')).toBe(403)
      expect(r.text).toContain('read_only_session')
    }
    expect(ghRuns).toHaveLength(2)
  })
  it('no repo at all is a 400, and a repo outside the workspace is refused without running gh', async () => {
    addCard(34)
    expect((await gh(['pr', 'list'], tokenFor(34), {})).status).toBe(400)
    const r = await gh(['pr', 'list'], tokenFor(34), { repo: 'acme/other-secret-repo' })
    expect(r.status).toBe(403)
    expect(r.text).toContain('repo_out_of_scope')
    expect(ghRuns).toHaveLength(0)
  })
})

describe('Google Workspace: host-side MCP, connector mode enforced before Google is called', () => {
  it('initialize + tools/list for an ordinary card (read_and_drafts)', async () => {
    addCard(20)
    const init = await rpc('/api/session-broker/google/mcp', tokenFor(20), { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } })
    expect(init.json.result.protocolVersion).toBe('2025-06-18')
    expect(init.json.result.instructions).toContain('read_and_drafts')
    const list = await rpc('/api/session-broker/google/mcp', tokenFor(20), { jsonrpc: '2.0', id: 2, method: 'tools/list' })
    // obj 902591: the full catalogue — Gmail (draft-only, no send), Calendar
    // read + write, Drive, Docs, Sheets, Slides, Forms.
    expect(list.json.result.tools.map((t: { name: string }) => t.name).sort()).toEqual([
      'calendar_create_event', 'calendar_list_events', 'calendar_update_event',
      'docs_append_text', 'docs_create', 'docs_read', 'docs_replace_text',
      'drive_get_file', 'drive_list', 'drive_search',
      'forms_create', 'forms_read',
      'gmail_create_draft', 'gmail_list_inbox', 'gmail_read_message',
      'sheets_append_rows', 'sheets_create', 'sheets_read', 'sheets_update_range',
      'slides_create', 'slides_read',
    ])
  })
  it('reads the inbox with a host-refreshed access token; the refresh token and client secret never reach the session', async () => {
    addCard(21)
    const r = await rpc('/api/session-broker/google/mcp', tokenFor(21), { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'gmail_list_inbox', arguments: { limit: 5 } } })
    expect(r.status).toBe(200)
    expect(r.json.result.isError).toBeUndefined()
    expect(r.json.result.content[0].text).toContain('Hello')
    expect(googleCalls.length).toBeGreaterThan(0)
    expect(googleCalls.every(c => c.auth === `Bearer ${ACCESS}`)).toBe(true)
    for (const secret of [REFRESH, ACCESS, process.env.GOOGLE_OAUTH_CLIENT_SECRET as string]) expect(r.text).not.toContain(secret)
  })
  it('drafts_only (a scoped bot): reads are not listed and are refused with NO Google request; drafts still work', async () => {
    setAccess('google-workspace', OWNER, { agents: ['example-general-counsel'], workspaces: null, allow_delegated: false })
    addCard(22, { agent_context: 'example-general-counsel' })
    const list = await rpc('/api/session-broker/google/mcp', tokenFor(22), { jsonrpc: '2.0', id: 1, method: 'tools/list' })
    expect(list.json.result.tools.map((t: { name: string }) => t.name)).toEqual(['gmail_create_draft'])
    const read = await rpc('/api/session-broker/google/mcp', tokenFor(22), { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'gmail_list_inbox', arguments: {} } })
    expect(read.json.result.isError).toBe(true)
    expect(read.json.result.content[0].text).toContain('drafts_only')
    expect(googleCalls).toEqual([])
    const draft = await rpc('/api/session-broker/google/mcp', tokenFor(22), { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'gmail_create_draft', arguments: { to: 'x@y.z', subject: 's', body: 'b' } } })
    expect(draft.json.result.isError).toBeUndefined()
    expect(draft.json.result.content[0].text).toContain('Nothing was sent')
    expect(googleCalls.some(c => c.url.endsWith('/drafts') && c.method === 'POST')).toBe(true)
  })
  it('a card the owner\'s Who can use it rule leaves out gets no tools and no Google request', async () => {
    setAccess('google-workspace', OWNER, { agents: ['someone-else'], workspaces: null, allow_delegated: false })
    addCard(23)
    const list = await rpc('/api/session-broker/google/mcp', tokenFor(23), { jsonrpc: '2.0', id: 1, method: 'tools/list' })
    expect(list.json.result.tools).toEqual([])
    const call = await rpc('/api/session-broker/google/mcp', tokenFor(23), { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'gmail_create_draft', arguments: { to: 'x@y.z', subject: 's', body: 'b' } } })
    expect(call.json.result.isError).toBe(true)
    expect(googleCalls).toEqual([])
  })
  it('a read-only (reviewer) session token gets no Google tools, so no drafts either', async () => {
    addCard(25)
    const ro = mintSessionToken({ objectiveId: 25, workspace: 'ws-a', actingUserId: OWNER, readOnly: true })
    const list = await rpc('/api/session-broker/google/mcp', ro, { jsonrpc: '2.0', id: 1, method: 'tools/list' })
    expect(list.json.result.tools).toEqual([])
    const call = await rpc('/api/session-broker/google/mcp', ro, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'gmail_create_draft', arguments: { to: 'x@y.z', subject: 's', body: 'b' } } })
    expect(call.json.result.isError).toBe(true)
    expect(googleCalls).toEqual([])
  })
  it('a JSON-RPC batch is capped (one request cannot fan out into hundreds of Google calls)', async () => {
    addCard(26)
    const batch = Array.from({ length: 21 }, (_, i) => ({ jsonrpc: '2.0', id: i, method: 'tools/call', params: { name: 'gmail_list_inbox', arguments: {} } }))
    const r = await rpc('/api/session-broker/google/mcp', tokenFor(26), batch)
    expect(r.status).toBe(400)
    expect(googleCalls).toEqual([])
  })
  it('there is no send tool', async () => {
    addCard(24)
    const r = await rpc('/api/session-broker/google/mcp', tokenFor(24), { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'gmail_send', arguments: {} } })
    expect(r.json.result.isError).toBe(true)
    expect(googleCalls).toEqual([])
  })
})

describe('workspace MCP relay: the server token is added on the host, own workspace only', () => {
  function addServer(workspace: string, slug: string): number {
    const id = Number(getDb()
      .prepare(`INSERT INTO workspace_mcp_servers (workspace, slug, name, url, transport, auth_type, status, enabled) VALUES (?, ?, ?, ?, 'streamable_http', 'api_key', 'connected', 1)`)
      .run(workspace, slug, slug, `https://mcp.example.com/${slug}`).lastInsertRowid)
    setSecret({ scope: { scopeType: 'workspace', workspace }, key: mcpSecretKey(id, 'ACCESS_TOKEN'), value: MCP_TOKEN, serviceOnly: true, source: 'server' })
    return id
  }
  it('relays to the card\'s workspace server with its credential', async () => {
    addServer('ws-a', 'crm')
    addCard(30)
    const r = await rpc('/api/session-broker/mcp/crm', tokenFor(30), { jsonrpc: '2.0', id: 1, method: 'tools/list' })
    expect(r.status).toBe(200)
    expect(mcpCalls).toHaveLength(1)
    expect(mcpCalls[0].url).toBe('https://mcp.example.com/crm')
    expect(mcpCalls[0].headers.authorization).toBe(`Bearer ${MCP_TOKEN}`)
    expect(mcpCalls[0].headers['x-cc-session-token']).toBeUndefined()
    expect(r.text).not.toContain(MCP_TOKEN)
  })
  it('another workspace\'s server is a 404 and is never called', async () => {
    addServer('ws-b', 'secret-crm')
    addCard(31)
    const r = await rpc('/api/session-broker/mcp/secret-crm', tokenFor(31), { jsonrpc: '2.0', id: 1, method: 'tools/list' })
    expect(r.status).toBe(404)
    expect(mcpCalls).toEqual([])
  })
})

describe('git relay: outbound host allowlist (obj 902147, CodeQL js/request-forgery)', () => {
  it('follows a redirect that stays on github.com and re-sends the credential there', async () => {
    addCard(40)
    upstreamRedirect = 'https://github.com/acme/app-renamed.git/info/refs?service=git-upload-pack'
    const res = await gitGet(INFO_REFS, basic('cc-session', tokenFor(40)))
    expect(res.status).toBe(200)
    expect(upstream.map(u => u.url)).toEqual([
      'https://github.com/acme/app.git/info/refs?service=git-upload-pack',
      'https://github.com/acme/app-renamed.git/info/refs?service=git-upload-pack',
    ])
    expect(upstream[1].auth).toBe(upstream[0].auth)
  })
  it('refuses a redirect off the allowlist: the other host is never requested and no credential leaves', async () => {
    addCard(41)
    for (const loc of [
      'https://evil.example/steal',
      'https://github.com.evil.example/acme/app.git/info/refs',
      'https://x-access-token:t@evil.example/',
      'https://github.com@evil.example/',
      'https://169.254.169.254/latest/meta-data/',
      'http://github.com/acme/app.git/info/refs',
      '//evil.example/acme/app.git/info/refs',
    ]) {
      upstream = []
      upstreamRedirect = loc
      const res = await gitGet(INFO_REFS, basic('cc-session', tokenFor(41)))
      const text = await res.text()
      expect(res.status, loc).toBe(502)
      expect(text, loc).toContain('github_host_not_allowed')
      expect(text).not.toContain(PAT)
      expect(upstream.map(u => u.url), loc).toEqual(['https://github.com/acme/app.git/info/refs?service=git-upload-pack'])
    }
  })
})

// obj 902591 — Docs / Sheets / Drive / Calendar-write as the card owner, the
// scope check, and the card's ONE Connect / Add permission prompt.
describe('Google Workspace: full tools as the card owner (obj 902591)', () => {
  const call = (id: number, name: string, args: Record<string, unknown>, token = tokenFor(id)) =>
    rpc('/api/session-broker/google/mcp', token, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })
  const prompt = (id: number) =>
    getDb().prepare('SELECT * FROM card_google_access_requests WHERE objective_id = ?').get(id) as
      | { kind: string; reason: string; missing_scopes: string; tool: string }
      | undefined

  it('docs_create makes a Doc in the OWNER\'s Drive with the host-held token and returns its link', async () => {
    addCard(40)
    const r = await call(40, 'docs_create', { title: 'Intern testimonials', text: 'First line' })
    expect(r.json.result.isError).toBeUndefined()
    const out = JSON.parse(r.json.result.content[0].text)
    expect(out.link).toBe('https://docs.google.com/document/d/doc-1/edit')
    const create = googleCalls.find(c => c.url === 'https://docs.googleapis.com/v1/documents' && c.method === 'POST')
    expect(create?.auth).toBe(`Bearer ${ACCESS}`)
    expect(JSON.parse(create!.body!)).toEqual({ title: 'Intern testimonials' })
    expect(googleCalls.some(c => c.url.endsWith('doc-1:batchUpdate') && c.body!.includes('First line'))).toBe(true)
    for (const secret of [REFRESH, ACCESS, process.env.GOOGLE_OAUTH_CLIENT_SECRET as string]) expect(r.text).not.toContain(secret)
  })

  it('docs_read and drive_search results reach the model framed as untrusted content', async () => {
    addCard(41)
    const read = await call(41, 'docs_read', { id: 'doc-1' })
    expect(read.json.result.content[0].text).toContain('Hello doc')
    expect(read.json.result.content[0].text).toContain('UNTRUSTED')
    const search = await call(41, 'drive_search', { query: "plan's" })
    expect(search.json.result.content[0].text).toContain('UNTRUSTED')
    const q = googleCalls.find(c => c.url.startsWith('https://www.googleapis.com/drive/v3/files?'))!
    // The quote in the query is escaped inside Drive's q literal.
    expect(decodeURIComponent(new URL(q.url).searchParams.get('q')!)).toContain("name contains 'plan\\'s'")
  })

  it('sheets_create writes the rows; calendar_create_event creates with sendUpdates=none (nobody emailed)', async () => {
    addCard(42)
    const sh = await call(42, 'sheets_create', { title: 'Leads', rows: [['Name'], ['Ada']] })
    expect(JSON.parse(sh.json.result.content[0].text).link).toBe('https://docs.google.com/spreadsheets/d/sheet-1/edit')
    expect(googleCalls.some(c => c.method === 'PUT' && c.url.includes('/sheet-1/values/') && c.url.includes('USER_ENTERED'))).toBe(true)
    const ev = await call(42, 'calendar_create_event', { title: 'Sync', start: '2026-12-08T15:00:00Z', end: '2026-12-08T15:30:00Z', attendees: ['a@b.co', 'not-an-email'] })
    expect(ev.json.result.isError).toBeUndefined()
    const post = googleCalls.find(c => c.method === 'POST' && c.url.includes('/calendar/v3/calendars/primary/events'))!
    expect(post.url).toContain('sendUpdates=none')
    expect(JSON.parse(post.body!).attendees).toEqual([{ email: 'a@b.co' }])
  })

  it('a bad id never reshapes the Google URL and makes no request', async () => {
    addCard(43)
    const r = await call(43, 'docs_read', { id: '../../drive/v3/files' })
    expect(r.json.result.isError).toBe(true)
    expect(r.json.result.content[0].text).toContain('not a valid Google id')
    expect(googleCalls).toEqual([])
  })

  it('a grant without the Forms scopes: forms_read is refused with GOOGLE_PERMISSION_MISSING, NO Google request, and ONE Add permission prompt on the card', async () => {
    const formless = google.GOOGLE_SCOPES.filter(s => !s.includes('/auth/forms')).join(' ')
    getDb().prepare('UPDATE user_google_connections SET scopes = ? WHERE user_id = ?').run(formless, OWNER)
    addCard(44)
    const r = await call(44, 'forms_read', { id: 'form-12345' })
    expect(r.json.result.isError).toBe(true)
    expect(r.json.result.content[0].text).toMatch(/^GOOGLE_PERMISSION_MISSING: forms_read/)
    expect(r.json.result.content[0].text).toContain('Add Google permission')
    expect(googleCalls).toEqual([])
    const again = await call(44, 'forms_create', { title: 'x' })
    expect(again.json.result.isError).toBe(true)
    const row = prompt(44)!
    expect(row.kind).toBe('add_permission')
    expect(row.missing_scopes.split(' ').sort()).toEqual([
      'https://www.googleapis.com/auth/forms.body',
      'https://www.googleapis.com/auth/forms.responses.readonly',
    ])
    expect(getDb().prepare('SELECT COUNT(*) AS n FROM card_google_access_requests WHERE objective_id = 44').get()).toEqual({ n: 1 })
    // Docs still work on the same grant: only the new-scope tool prompts.
    expect((await call(44, 'docs_create', { title: 'ok' })).json.result.isError).toBeUndefined()
  })

  it('drafts_only (a scoped bot): write tools are not listed and docs_create is refused with no Google request', async () => {
    setAccess('google-workspace', OWNER, { agents: ['example-general-counsel'], workspaces: null, allow_delegated: false })
    addCard(45, { agent_context: 'example-general-counsel' })
    const r = await call(45, 'docs_create', { title: 'x' })
    expect(r.json.result.isError).toBe(true)
    expect(r.json.result.content[0].text).toContain('drafts_only')
    expect(googleCalls).toEqual([])
  })

  it('a reviewer (read-only) token: no tools, no Google request, and no prompt recorded', async () => {
    addCard(46)
    const ro = mintSessionToken({ objectiveId: 46, workspace: 'ws-a', actingUserId: OWNER, readOnly: true })
    const r = await call(46, 'docs_create', { title: 'x' }, ro)
    expect(r.json.result.isError).toBe(true)
    expect(googleCalls).toEqual([])
    expect(prompt(46)).toBeUndefined()
  })

  it('needs-access: an owner with no connection gets ONE Connect prompt (reason not_connected); a connected owner gets "available"', async () => {
    addCard(47, { created_by: OTHER })
    const res = await fetch(`${baseUrl}/api/session-broker/google/needs-access`, { method: 'POST', headers: { 'X-CC-Session-Token': tokenFor(47, 'ws-a', OTHER) } })
    const body = await res.json()
    expect(body).toMatchObject({ state: 'needs_owner', reason: 'not_connected', prompt: 'connect' })
    expect(prompt(47)).toMatchObject({ kind: 'connect', reason: 'not_connected' })
    addCard(48)
    const ok = await (await fetch(`${baseUrl}/api/session-broker/google/needs-access`, { method: 'POST', headers: { 'X-CC-Session-Token': tokenFor(48) } })).json()
    expect(ok).toMatchObject({ state: 'available', email: 'owner@example.com' })
    expect(prompt(48)).toBeUndefined()
    expect(googleCalls).toEqual([])
  })

  it('a delegated card the owner has not opted into: refused with the delegated_card reason, prompt kind access', async () => {
    addCard(49, { created_by: OTHER, assigned_user_id: OWNER })
    const r = await call(49, 'docs_create', { title: 'x' })
    expect(r.json.result.isError).toBe(true)
    expect(r.json.result.content[0].text).toContain('google_delegated_card')
    expect(prompt(49)).toMatchObject({ kind: 'access', reason: 'delegated_card' })
    expect(googleCalls).toEqual([])
  })
})

// ── obj 902821: Gmail search + thread read, mode search_and_read_only ────────
describe('Google Workspace: search_and_read_only (gmail_search + gmail_read_thread, one bot, one workspace, one mailbox)', () => {
  const MCP = '/api/session-broker/google/mcp'
  const BOT = 'example-client-success'
  const GRANT_KEY = 'google_search_read_grants'
  const names = (r: { json: { result: { tools: { name: string }[] } } }) => r.json.result.tools.map(t => t.name).sort()
  const call = (card: number, name: string, args: Record<string, unknown> = {}, ws = 'ws-a') =>
    rpc(MCP, tokenFor(card, ws), { jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name, arguments: args } })
  const list = (card: number, ws = 'ws-a') => rpc(MCP, tokenFor(card, ws), { jsonrpc: '2.0', id: 1, method: 'tools/list' })
  function grant(rows: unknown): void {
    getDb().prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run(GRANT_KEY, typeof rows === 'string' ? rows : JSON.stringify(rows))
  }
  const OWN = { bot: BOT, workspace: 'ws-a', mailbox: 'owner@example.com' }

  beforeEach(() => {
    getDb().prepare('DELETE FROM settings WHERE key = ?').run(GRANT_KEY)
    delete process.env.CC_GOOGLE_SEARCH_READ_GRANTS
    setAccess('google-workspace', OWNER, { agents: [BOT, 'example-business-development', 'example-general-counsel'], workspaces: null, allow_delegated: false })
  })
  afterAll(() => {
    getDb().prepare('DELETE FROM settings WHERE key = ?').run(GRANT_KEY)
  })

  it('tools/list for the mode: exactly the three read tools, no draft / calendar / Drive / Docs / Sheets tool', async () => {
    grant([OWN])
    addCard(60, { agent_context: BOT })
    const l = await list(60)
    expect(names(l)).toEqual(['gmail_read_message', 'gmail_read_thread', 'gmail_search'])
    const init = await rpc(MCP, tokenFor(60), { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })
    expect(init.json.result.instructions).toContain('search_and_read_only')
    expect(googleCalls).toEqual([])
  })

  it('gmail_search passes the query to Gmail as written and returns ids, headers and snippet per match (GET only)', async () => {
    grant([OWN])
    addCard(61, { agent_context: BOT })
    const q = 'from:pat@example.com newer_than:7d OR "fixture phrase" after:2026/12/01'
    const r = await call(61, 'gmail_search', { query: q, max_results: 5 })
    expect(r.json.result.isError).toBeUndefined()
    const text = r.json.result.content[0].text as string
    expect(text).toContain('UNTRUSTED-CONTENT') // boundary 19: mail is outside content
    const out = JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1))
    expect(out.count).toBe(2)
    expect(out.messages[0]).toEqual({ thread_id: 't-html', message_id: 's1', subject: 'Fixture s1', from: 'pat@example.com', to: 'owner@example.com', date: new Date(1765300000000).toISOString(), snippet: 'snippet s1' })
    const listCall = googleCalls.find(c => c.url.includes('/messages?'))!
    const sent = new URL(listCall.url).searchParams
    expect(sent.get('q')).toBe(q)
    expect(sent.get('maxResults')).toBe('5')
    expect(googleCalls.every(c => c.method === 'GET' && c.body === undefined)).toBe(true)
    expect(googleCalls.every(c => c.auth === `Bearer ${ACCESS}`)).toBe(true)
    for (const secret of [REFRESH, ACCESS, process.env.GOOGLE_OAUTH_CLIENT_SECRET as string]) expect(r.text).not.toContain(secret)
  })

  it('gmail_search refuses an empty or multi-line query with no Google request', async () => {
    grant([OWN])
    addCard(62, { agent_context: BOT })
    for (const query of ['', '   ', 'a\nb']) {
      const r = await call(62, 'gmail_search', { query })
      expect(r.json.result.isError).toBe(true)
    }
    expect(googleCalls).toEqual([])
  })

  it('gmail_read_thread returns every message: headers + plain text; an HTML-only message is stripped on the server', async () => {
    grant([OWN])
    addCard(63, { agent_context: BOT })
    const r = await call(63, 'gmail_read_thread', { thread_id: 't-html' })
    expect(r.json.result.isError).toBeUndefined()
    const text = r.json.result.content[0].text as string
    const out = JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1))
    expect(out.thread_id).toBe('t-html')
    expect(out.message_count).toBe(3)
    expect(out.messages.map((m: { id: string }) => m.id)).toEqual(['tm1', 'tm2', 'tm3'])
    expect(out.messages[0]).toMatchObject({
      from: 'Pat Sender <pat@example.com>', to: 'owner@example.com', cc: 'cc@example.com', subject: 'Fixture thread',
      message_id: '<one@example.com>', in_reply_to: '', body: 'Plain body one.',
    })
    // HTML-only: tags, style and script content gone; entities decoded once.
    expect(out.messages[1]).toMatchObject({ message_id: '<two@example.com>', in_reply_to: '<one@example.com>', cc: '' })
    expect(out.messages[1].body).toBe('Hello there\n\nSecond & last line')
    expect(out.messages[1].body).not.toMatch(/[<>]|alert|color:red/)
    // Neither part: falls back to Gmail's snippet.
    expect(out.messages[2].body).toBe('only a snippet')
    expect(googleCalls).toHaveLength(1)
    expect(googleCalls[0].method).toBe('GET')
    expect(googleCalls[0].url).toContain('/threads/t-html?format=full')
  })

  it('gmail_read_thread: a bad id never reshapes the Google URL; an unknown thread is a clean refusal', async () => {
    grant([OWN])
    addCard(64, { agent_context: BOT })
    for (const thread_id of ['', '../drafts', 't1/modify', 't1?x=1', 'a b']) {
      const r = await call(64, 'gmail_read_thread', { thread_id })
      expect(r.json.result.isError).toBe(true)
    }
    expect(googleCalls).toEqual([])
    const missing = await call(64, 'gmail_read_thread', { thread_id: 't-missing' })
    expect(missing.json.result.isError).toBe(true)
    expect(missing.json.result.content[0].text).toContain('No such thread')
  })

  it('send / delete / trash / label / archive / settings / draft and every other Google tool are refused AT DISPATCH with no Google request', async () => {
    grant([OWN])
    addCard(65, { agent_context: BOT })
    const refused = [
      'gmail_send', 'gmail_send_message', 'gmail_delete', 'gmail_delete_message', 'gmail_trash', 'gmail_trash_thread', 'gmail_untrash',
      'gmail_label', 'gmail_modify_labels', 'gmail_archive', 'gmail_update_settings', 'gmail_create_filter', 'gmail_batch_delete',
      'gmail_create_draft', 'gmail_list_inbox', 'calendar_list_events', 'calendar_create_event', 'drive_search', 'docs_create', 'sheets_read', '',
    ]
    for (const name of refused) {
      const r = await call(65, name, { to: 'x@example.com', subject: 's', body: 'b', id: 'm1', thread_id: 't-html', query: 'x' })
      expect(r.json.result.isError, name).toBe(true)
      expect(r.json.result.content[0].text, name).toContain('GMAIL_READ_ONLY')
      expect(r.json.result.content[0].text, name).toContain('Nothing was sent or changed')
    }
    expect(googleCalls).toEqual([])
    // A batch cannot smuggle one through either.
    const batch = await rpc(MCP, tokenFor(65), [
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'gmail_create_draft', arguments: { to: 'x@example.com', subject: 's', body: 'b' } } },
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'gmail_trash', arguments: { id: 'm1' } } },
    ])
    expect(batch.json.every((x: { result: { isError?: boolean } }) => x.result.isError === true)).toBe(true)
    expect(googleCalls).toEqual([])
  })

  it('no grant: the bot stays drafts_only (search tools not listed and refused, no Google request)', async () => {
    addCard(66, { agent_context: BOT })
    expect(names(await list(66))).toEqual(['gmail_create_draft'])
    for (const [name, args] of [['gmail_search', { query: 'newer_than:7d' }], ['gmail_read_thread', { thread_id: 't-html' }]] as const) {
      const r = await call(66, name, args)
      expect(r.json.result.isError).toBe(true)
      expect(r.json.result.content[0].text).toContain('drafts_only')
    }
    expect(googleCalls).toEqual([])
  })

  it('any OTHER bot is refused even when a grant row names it (the pack flag is the ceiling)', async () => {
    grant([OWN, { bot: 'example-business-development', workspace: 'ws-a', mailbox: 'owner@example.com' }, { bot: 'example-general-counsel', workspace: 'ws-a', mailbox: 'owner@example.com' }, { bot: 'general', workspace: 'ws-a', mailbox: 'owner@example.com' }])
    addCard(67, { agent_context: 'example-business-development' })
    addCard(68, { agent_context: 'example-general-counsel' })
    for (const id of [67, 68]) {
      expect(names(await list(id))).toEqual(['gmail_create_draft'])
      const r = await call(id, 'gmail_search', { query: 'newer_than:7d' })
      expect(r.json.result.isError).toBe(true)
      const t = await call(id, 'gmail_read_thread', { thread_id: 't-html' })
      expect(t.json.result.isError).toBe(true)
    }
    // An ordinary (unscoped, read_and_drafts) card does not get the search tools either.
    addCard(69)
    expect(names(await list(69))).not.toContain('gmail_search')
    expect(names(await list(69))).not.toContain('gmail_read_thread')
    expect((await call(69, 'gmail_search', { query: 'newer_than:7d' })).json.result.isError).toBe(true)
    expect((await call(69, 'gmail_read_thread', { thread_id: 't-html' })).json.result.isError).toBe(true)
    expect(googleCalls).toEqual([])
  })

  it('any OTHER mailbox is refused: the grant names one address and the card owner must be connected as exactly that one', async () => {
    grant([{ bot: BOT, workspace: 'ws-a', mailbox: 'someone-else@example.com' }])
    addCard(70, { agent_context: BOT })
    expect(names(await list(70))).toEqual(['gmail_create_draft'])
    expect((await call(70, 'gmail_search', { query: 'newer_than:7d' })).json.result.isError).toBe(true)
    // The right grant, but the card belongs to ANOTHER person connected as another mailbox.
    grant([OWN])
    google.upsert(OTHER, {
      googleEmail: 'other@example.com', googleSub: 'sub-other', refreshToken: `${REFRESH}-o`, accessToken: `${ACCESS}-o`,
      accessTokenExpiresAt: new Date(Date.now() + 3600_000).toISOString(), scopes: google.GOOGLE_SCOPES.join(' '), clientId: process.env.GOOGLE_OAUTH_CLIENT_ID as string,
    })
    setAccess('google-workspace', OTHER, { agents: [BOT], workspaces: null, allow_delegated: false })
    addCard(71, { agent_context: BOT, created_by: OTHER })
    const other = tokenFor(71, 'ws-a', OTHER)
    const l = await rpc(MCP, other, { jsonrpc: '2.0', id: 1, method: 'tools/list' })
    expect(names(l)).toEqual(['gmail_create_draft'])
    const r = await rpc(MCP, other, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'gmail_search', arguments: { query: 'newer_than:7d' } } })
    expect(r.json.result.isError).toBe(true)
    // Wildcards and malformed grants never match.
    for (const bad of ['[{"bot":"example-client-success","workspace":"ws-a","mailbox":"*"}]', '[{"bot":"example-client-success","workspace":"ws-a","mailbox":"*@example.com"}]', '{"bot":"example-client-success"}', 'not json', '[{"bot":"example-client-success","workspace":"*","mailbox":"owner@example.com"}]']) {
      grant(bad)
      expect(names(await list(70))).toEqual(['gmail_create_draft'])
    }
    expect(googleCalls).toEqual([])
  })

  it('any OTHER workspace is refused: the same bot on a card in a workspace the grant does not name stays drafts_only', async () => {
    grant([OWN])
    addCard(72, { agent_context: BOT, workspace: 'ws-b' })
    expect(names(await list(72, 'ws-b'))).toEqual(['gmail_create_draft'])
    expect((await call(72, 'gmail_search', { query: 'newer_than:7d' }, 'ws-b')).json.result.isError).toBe(true)
    expect((await call(72, 'gmail_read_thread', { thread_id: 't-html' }, 'ws-b')).json.result.isError).toBe(true)
    expect(googleCalls).toEqual([])
  })

  it('a reviewer (read-only) token and a card the owner\'s Who can use it rule leaves out still get nothing', async () => {
    grant([OWN])
    addCard(73, { agent_context: BOT })
    const ro = mintSessionToken({ objectiveId: 73, workspace: 'ws-a', actingUserId: OWNER, readOnly: true })
    expect((await rpc(MCP, ro, { jsonrpc: '2.0', id: 1, method: 'tools/list' })).json.result.tools).toEqual([])
    setAccess('google-workspace', OWNER, { agents: ['someone-else'], workspaces: null, allow_delegated: false })
    expect((await list(73)).json.result.tools).toEqual([])
    expect((await call(73, 'gmail_search', { query: 'newer_than:7d' })).json.result.isError).toBe(true)
    expect(googleCalls).toEqual([])
  })
})
