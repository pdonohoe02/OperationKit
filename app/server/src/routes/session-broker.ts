/**
 * /api/session-broker — host-side connector broker for card sessions
 * (obj 901743, public issue #136). Logic: services/connector-broker.ts.
 *
 * Auth is the card's own `X-CC-Session-Token` (spawn-minted, objective-scoped)
 * and nothing else: no cookie, no API key. Every request is decided on the LIVE
 * card row, so an ended card, a moved card or a changed owner is refused.
 *
 *   GET|POST /github/git/<owner>/<repo>.git/{info/refs,git-upload-pack,git-receive-pack}
 *        git smart-HTTP RELAY for ONE repo the card may use (obj 901943). The
 *        session's git reaches it through an env-scoped `url.….insteadOf` and
 *        authenticates with its own session token (Basic, user `cc-session`);
 *        the GitHub credential is added here, on the host, and never returned.
 *   POST /github/gh
 *        runs an allowlisted, repo-scoped `gh` command ON THE HOST for the
 *        session's `gh` wrapper; only stdout / stderr / exit code come back.
 *   GET  /github/git-credential, /github/token
 *        retired (410): they used to return the owner's raw token.
 *   POST /google/mcp
 *        MCP (stateless JSON-RPC) for Gmail, Calendar, Drive, Docs, Sheets,
 *        Slides and Forms (obj 902591) with the card's connector mode and the
 *        grant's scopes enforced before any Google request. GET is 405.
 *   POST /google/needs-access
 *        the worker found no usable Google: put ONE Connect / Add permission
 *        prompt on the card (the server decides which, from live state).
 *   POST|DELETE /mcp/:slug
 *        relay to a workspace MCP server, adding its credential on the host.
 *
 * Not under /api/internal (whose gate refuses sandbox peers) and not under
 * /api/secrets-broker (gated on `session_secret_access`): a connector the owner
 * connected must keep working in a jailed card without an extra flag.
 */
import { Router, type Request, type Response } from 'express'
import { isLocalhost } from '../lib/is-localhost.js'
import { rateLimit } from '../services/file-access.js'
import {
  brokerGithubCredential,
  brokerGoogle,
  callGoogleTool,
  googleToolResultForSession,
  googleToolsForMode,
  GoogleToolRefusal,
  googleRefusalAccessRequest,
  resolveBrokerCard,
  resolveRelayServer,
  type BrokerCard,
  type BrokerRefusal,
} from '../services/connector-broker.js'
import { mcpFetch, requestHeadersFor } from '../services/workspace-mcp-servers.js'
import {
  GIT_RELAY_PASS_REQUEST,
  GIT_RELAY_PASS_RESPONSE,
  checkGhArgs,
  githubBasicAuth,
  githubGitUrl,
  githubRelayFetch,
  GithubRelayHostError,
  parseGitRelayRequest,
  runGhOnHost,
} from '../services/github-broker-relay.js'
import { Readable } from 'stream'

const router = Router()

const RATE = () => Number(process.env.CC_SESSION_BROKER_RATE_PER_MIN) || 120

interface BrokerReq extends Request {
  brokerCard?: BrokerCard
}

/**
 * A refusal for git / gh (text) or the JSON callers. The text form is always
 * `text/plain` with `nosniff`, so a browser never renders it as HTML even when
 * the message quotes the caller's own argv (CodeQL js/reflected-xss); the git
 * relay's refusals carry no request text at all.
 */
function sendRefusal(res: Response, r: BrokerRefusal, asText = false): void {
  res.setHeader('Cache-Control', 'private, no-store')
  res.setHeader('X-Content-Type-Options', 'nosniff')
  if (asText) res.status(r.status).type('text/plain').send(`${r.code}: ${r.error}\n`)
  else res.status(r.status).json({ error: r.error, code: r.code })
}

const MAX_RPC_BATCH = 20

router.use((req: BrokerReq, res, next) => {
  // On-box callers only (loopback, the docker bridge gateway, the jail network),
  // with no forwarding headers: a session token that leaks into a transcript or
  // PR must not work through the public proxy.
  if (!isLocalhost(req)) {
    res.status(403).json({ error: 'The session broker only answers on-box sessions.', code: 'not_on_box' })
    return
  }
  const isGit = req.path.startsWith('/github/git/')
  const r = resolveBrokerCard(isGit ? withGitBasicToken(req.headers) : req.headers)
  if (!r.ok) {
    // git only sends a credential after a Basic challenge; the helper then
    // answers with the session's OWN token for this origin (never a GitHub one).
    if (isGit && r.status === 401) res.setHeader('WWW-Authenticate', 'Basic realm="session broker"')
    sendRefusal(res, r)
    return
  }
  const retry = rateLimit(`session-broker:${r.card.objective.id}`, RATE())
  if (retry !== null) {
    res.setHeader('Retry-After', String(retry))
    res.status(429).json({ error: 'Rate limit exceeded', retry_after: retry })
    return
  }
  req.brokerCard = r.card
  next()
})

/** git authenticates with Basic `cc-session:<CC_SESSION_TOKEN>`; read it as the session token header. */
export const GIT_BASIC_USER = 'cc-session'
function withGitBasicToken(headers: BrokerReq['headers']): BrokerReq['headers'] {
  if (headers['x-cc-session-token']) return headers
  const auth = typeof headers.authorization === 'string' ? headers.authorization : ''
  const m = /^Basic\s+([A-Za-z0-9+/=]+)$/i.exec(auth.trim())
  if (!m) return headers
  const decoded = Buffer.from(m[1], 'base64').toString('utf8')
  const i = decoded.indexOf(':')
  if (i < 0 || decoded.slice(0, i) !== GIT_BASIC_USER) return headers
  return { ...headers, 'x-cc-session-token': decoded.slice(i + 1) }
}

function auditGithub(card: BrokerCard, repo: string, via: string, outcome: string): void {
  // Names only — never the credential.
  console.log(`[session-broker] github ${via} obj=${card.objective.id} repo=${repo} -> ${outcome}`)
}

// ── GitHub ──────────────────────────────────────────────────────────────────

// The two routes that used to hand the owner's raw token to the session are
// retired. Old wrappers in a still-running session get a clear refusal (and no
// credential); new sessions use the relay and /github/gh below.
for (const p of ['/github/git-credential', '/github/token']) {
  router.get(p, (req: BrokerReq, res) => {
    auditGithub(req.brokerCard!, '(none)', p === '/github/token' ? 'gh' : 'git', 'retired')
    sendRefusal(res, {
      ok: false,
      status: 410,
      code: 'github_token_not_issued',
      error: 'The broker no longer hands out GitHub credentials. Restart the session: git and gh now go through the broker without one.',
    }, true)
  })
}

router.all(/^\/github\/git\/(.+)$/, async (req: BrokerReq, res) => {
  const card = req.brokerCard!
  res.setHeader('Cache-Control', 'private, no-store')
  const target = parseGitRelayRequest(String((req.params as Record<string, string>)[0] ?? ''), req.method, typeof req.query.service === 'string' ? req.query.service : undefined)
  if (!target.ok) {
    sendRefusal(res, target, true)
    return
  }
  if (target.write && card.claims.readOnly) {
    auditGithub(card, target.repo, `git ${target.service}`, 'read_only_session')
    sendRefusal(res, { ok: false, status: 403, code: 'read_only_session', error: 'This is a read-only (reviewer) session: push is refused.' }, true)
    return
  }
  const cred = brokerGithubCredential(card, target.repo)
  if (!cred.ok) {
    auditGithub(card, target.repo, `git ${target.service}`, cred.code)
    sendRefusal(res, cred, true)
    return
  }
  const headers: Record<string, string> = { authorization: githubBasicAuth(cred.token), 'accept-encoding': 'identity' }
  for (const h of GIT_RELAY_PASS_REQUEST) {
    const v = req.headers[h]
    if (typeof v === 'string' && v) headers[h] = v
  }
  if (!headers['user-agent']?.startsWith('git/')) headers['user-agent'] = `git/cc-session-broker ${headers['user-agent'] ?? ''}`.trim()
  const isPost = req.method === 'POST'
  let up: globalThis.Response
  try {
    up = await githubRelayFetch()(githubGitUrl(target), {
      method: req.method,
      headers,
      redirect: isPost ? 'manual' : 'follow',
      ...(isPost ? { body: Readable.toWeb(req) as unknown as BodyInit, duplex: 'half' as const } : {}),
    })
  } catch (err) {
    if (err instanceof GithubRelayHostError) {
      auditGithub(card, target.repo, `git ${target.service}`, err.code)
      sendRefusal(res, { ok: false, status: 502, code: err.code, error: 'GitHub sent the request somewhere other than github.com; the relay refused to follow.' }, true)
      return
    }
    auditGithub(card, target.repo, `git ${target.service}`, 'upstream_error')
    sendRefusal(res, { ok: false, status: 502, code: 'github_unreachable', error: 'GitHub did not answer.' }, true)
    return
  }
  auditGithub(card, target.repo, `git ${target.service}`, `relayed (${cred.source}) ${up.status}`)
  if (up.status === 401) {
    // Never forward GitHub's challenge: git would retry with the session token.
    try { await up.body?.cancel() } catch { /* ignore */ }
    sendRefusal(res, { ok: false, status: 403, code: 'github_credential_rejected', error: "GitHub rejected the card owner's credential for this repo." }, true)
    return
  }
  res.status(up.status)
  for (const h of GIT_RELAY_PASS_RESPONSE) {
    const v = up.headers.get(h)
    if (v) res.setHeader(h, v)
  }
  res.setHeader('Cache-Control', 'private, no-store')
  if (!up.body || req.method === 'HEAD') {
    res.end()
    return
  }
  Readable.fromWeb(up.body as import('stream/web').ReadableStream).on('error', () => res.destroy()).pipe(res)
})

/** Read the gh wrapper's form body: repeated `a` (argv), plus `repo` and `branch`. */
async function readForm(req: BrokerReq, limit = 4 * 1024 * 1024): Promise<URLSearchParams | null> {
  if (req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body) && Object.keys(req.body).length > 0) return null
  const chunks: Buffer[] = []
  let size = 0
  for await (const c of req) {
    size += (c as Buffer).length
    if (size > limit) return null
    chunks.push(c as Buffer)
  }
  return new URLSearchParams(Buffer.concat(chunks).toString('utf8'))
}

router.post('/github/gh', async (req: BrokerReq, res) => {
  const card = req.brokerCard!
  res.setHeader('Cache-Control', 'private, no-store')
  const form = await readForm(req).catch(() => null)
  if (!form) {
    sendRefusal(res, { ok: false, status: 400, code: 'gh_args_invalid', error: 'Send the gh arguments as a form body (a=…&a=…), at most 4 MB.' }, true)
    return
  }
  const plan = checkGhArgs(form.getAll('a'), { repo: form.get('repo'), branch: form.get('branch'), readOnly: !!card.claims.readOnly })
  const cmd = form.getAll('a').filter(a => !a.startsWith('-')).slice(0, 2).join(' ').slice(0, 40) || '(none)'
  if (!plan.ok) {
    auditGithub(card, form.get('repo') || '(none)', `gh ${cmd}`, plan.code)
    sendRefusal(res, plan, true)
    return
  }
  const cred = brokerGithubCredential(card, plan.repo)
  if (!cred.ok) {
    auditGithub(card, plan.repo, `gh ${cmd}`, cred.code)
    sendRefusal(res, cred, true)
    return
  }
  const r = await runGhOnHost(plan, cred.token)
  auditGithub(card, plan.repo, `gh ${cmd}`, `ran on host (${cred.source}) exit=${r.code}`)
  // Framing the wrapper splits on: stderr bytes first, then stdout.
  res.setHeader('X-CC-Gh-Exit', String(r.code))
  res.setHeader('X-CC-Gh-Stderr-Bytes', String(r.stderr.length))
  res.status(200).type('application/octet-stream').send(Buffer.concat([r.stderr, r.stdout]))
})

// ── Google Workspace (MCP) ──────────────────────────────────────────────────

const MCP_PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']

interface RpcMessage { jsonrpc?: string; id?: string | number | null; method?: string; params?: Record<string, unknown> }

function rpcResult(id: RpcMessage['id'], result: unknown) {
  return { jsonrpc: '2.0', id: id ?? null, result }
}
function rpcError(id: RpcMessage['id'], code: number, message: string) {
  return { jsonrpc: '2.0', id: id ?? null, error: { code, message } }
}

router.all('/google/mcp', async (req: BrokerReq, res) => {
  if (req.method !== 'POST') {
    res.set('Allow', 'POST').status(405).json(rpcError(null, -32000, 'Stateless server: use POST'))
    return
  }
  const card = req.brokerCard!
  const access = brokerGoogle(card)
  const body = req.body
  const batch = Array.isArray(body)
  const messages: RpcMessage[] = batch ? body : [body]
  if (!body || messages.length === 0) {
    res.status(400).json(rpcError(null, -32700, 'Parse error: expected a JSON-RPC body'))
    return
  }
  if (messages.length > MAX_RPC_BATCH) {
    res.status(400).json(rpcError(null, -32600, `Batch too large (max ${MAX_RPC_BATCH} messages).`))
    return
  }
  const handle = async (m: RpcMessage): Promise<object | null> => {
    if (!m || typeof m !== 'object' || typeof m.method !== 'string') return rpcError(m?.id, -32600, 'Invalid request')
    const isNotification = m.id === undefined || m.id === null
    switch (m.method) {
      case 'initialize': {
        const asked = typeof m.params?.protocolVersion === 'string' ? (m.params.protocolVersion as string) : ''
        return rpcResult(m.id, {
          protocolVersion: MCP_PROTOCOL_VERSIONS.includes(asked) ? asked : MCP_PROTOCOL_VERSIONS[0],
          capabilities: { tools: {} },
          serverInfo: { name: 'cc-google-workspace', version: '1.0.0' },
          instructions: access.ok
            ? `Google Workspace for ${access.email}, mode ${access.mode}${access.readAreas.length ? ` + read-only ${access.readAreas.join(', ')}` : ''}. Brokered by the host: no credential is in this session. Drafts are saved, never sent.`
            : `Google Workspace is not available to this card: ${access.error}`,
        })
      }
      case 'ping':
        return rpcResult(m.id, {})
      case 'tools/list':
        return rpcResult(m.id, { tools: access.ok ? googleToolsForMode(access.mode, access.readAreas).map(t => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })) : [] })
      case 'tools/call': {
        const name = typeof m.params?.name === 'string' ? (m.params.name as string) : ''
        const args = (m.params?.arguments && typeof m.params.arguments === 'object' ? m.params.arguments : {}) as Record<string, unknown>
        if (!access.ok) {
          googleRefusalAccessRequest(card, access, name)
          return rpcResult(m.id, { isError: true, content: [{ type: 'text', text: `${access.code}: ${access.error}` }] })
        }
        try {
          const out = await callGoogleTool(access, name, args)
          console.log(`[session-broker] google ${name} obj=${card.objective.id} mode=${access.mode} -> ok`)
          return rpcResult(m.id, { content: [{ type: 'text', text: googleToolResultForSession(card, name, out) }] })
        } catch (err) {
          const refused = err instanceof GoogleToolRefusal
          // A refresh Google refused (stale grant): the owner must connect again.
          if (!refused && /Reconnect Google/.test((err as Error).message)) {
            googleRefusalAccessRequest(card, { ok: false, status: 409, code: 'google_token_unreadable', error: (err as Error).message }, name)
          }
          console.log(`[session-broker] google ${name} obj=${card.objective.id} mode=${access.mode} -> ${refused ? 'refused' : 'error'}`)
          return rpcResult(m.id, { isError: true, content: [{ type: 'text', text: (err as Error).message }] })
        }
      }
      default:
        if (isNotification) return null
        return rpcError(m.id, -32601, `Method not found: ${m.method}`)
    }
  }
  const replies = (await Promise.all(messages.map(handle))).filter((r): r is object => r !== null)
  res.setHeader('Cache-Control', 'private, no-store')
  if (replies.length === 0) {
    res.status(202).end()
    return
  }
  res.json(batch ? replies : replies[0])
})

// POST /google/needs-access — the worker's one "I need Google" signal when its
// session has no google-workspace tools at all (GOOGLE_WORKSPACE_CONNECTION=
// absent). The body is ignored: the server re-derives the reason from the live
// card and owner, records ONE prompt for the card, and answers with the reason.
router.post('/google/needs-access', (req: BrokerReq, res) => {
  const card = req.brokerCard!
  res.setHeader('Cache-Control', 'private, no-store')
  const access = brokerGoogle(card)
  if (access.ok) {
    res.json({ ok: true, state: 'available', email: access.email, mode: access.mode, note: 'Google is available to this card; use the google-workspace tools.' })
    return
  }
  const recorded = googleRefusalAccessRequest(card, access, null)
  res.status(200).json({ ok: true, state: 'needs_owner', code: access.code, reason: recorded?.reason ?? null, prompt: recorded?.kind ?? null, message: access.error })
})

// ── Workspace MCP relay ─────────────────────────────────────────────────────

const RELAY_PASS_REQUEST = ['content-type', 'accept', 'mcp-session-id', 'mcp-protocol-version', 'last-event-id']
const RELAY_PASS_RESPONSE = ['content-type', 'mcp-session-id']

router.all('/mcp/:slug', async (req: BrokerReq, res) => {
  if (req.method !== 'POST' && req.method !== 'DELETE') {
    // No server→client SSE stream through the relay; the spec allows a 405 here.
    res.set('Allow', 'POST, DELETE').status(405).json(rpcError(null, -32000, 'Relay: use POST'))
    return
  }
  const card = req.brokerCard!
  const row = resolveRelayServer(card, String(req.params.slug))
  if (!row) {
    res.status(404).json(rpcError(null, -32000, 'No such MCP server for this card.'))
    return
  }
  const headers: Record<string, string> = {}
  for (const h of RELAY_PASS_REQUEST) {
    const v = req.headers[h]
    if (typeof v === 'string' && v) headers[h] = v
  }
  try {
    Object.assign(headers, await requestHeadersFor(row))
  } catch {
    res.status(502).json(rpcError(null, -32000, 'The MCP server credential could not be read.'))
    return
  }
  let up: globalThis.Response
  try {
    up = await mcpFetch()(row.url, {
      method: req.method,
      headers,
      ...(req.method === 'POST' ? { body: JSON.stringify(req.body ?? null) } : {}),
    })
  } catch {
    res.status(502).json(rpcError(null, -32000, `${row.name} did not answer.`))
    return
  }
  for (const h of RELAY_PASS_RESPONSE) {
    const v = up.headers.get(h)
    if (v) res.setHeader(h, v)
  }
  res.setHeader('Cache-Control', 'private, no-store')
  const buf = Buffer.from(await up.arrayBuffer())
  res.status(up.status).send(buf)
})

export default router
