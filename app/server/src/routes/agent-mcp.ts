/**
 * Remote MCP server for Command Center — knowledge + board, one endpoint
 * (obj 716490 knowledge tools, obj 714092/714100 board tools, unified obj 718417).
 *
 * `POST /api/mcp` speaks MCP Streamable HTTP in STATELESS, JSON-response mode:
 * every POST carries one JSON-RPC message (or a batch) and gets one
 * `application/json` reply. No session id, no server→client SSE stream (`GET`
 * is 405, which the spec allows). That is all a remote control layer (a Grok
 * Bot custom MCP connector, the Anthropic MCP connector, Claude Code, Cursor)
 * needs to list and call tools.
 *
 * No new npm dependency: `@modelcontextprotocol/sdk` is not installed in the
 * image, and adding one is a host-side image rebuild (which kills every tmux
 * session). The stateless JSON-RPC surface — initialize / ping / tools/list /
 * tools/call — is small enough to implement here and is covered end to end by
 * `agent-mcp.test.ts`.
 *
 * ── Same business logic, by construction ──────────────────────────────────
 * A tool NEVER touches the DB or a service directly. Each one is a thin adapter
 * over an EXISTING REST route: it re-issues the request over loopback to this
 * same server with the caller's own Bearer token (`restCall`). So the forwarded
 * call passes back through `agentKeyGuard` (per-key scopes + workspace
 * allowlist + audit) and the route's own gates (workspace membership,
 * VALID_TRANSITIONS, session cap, completion gate). update_status(done) without
 * board:done fails exactly like the REST PATCH, carrying the same
 * `missing_scope`. Only public `/api/*` routes are ever targeted — never
 * `/api/internal/*` (whose localhost check a loopback request would satisfy),
 * `/api/admin/*`, the `/api/secrets` store or `/shell` (the use-only broker,
 * `/api/secrets-broker`, IS wrapped — obj 900749 — and returns no value); `MCP_TOOLS` below is the
 * complete list, and there is no merge / deploy / spend / delete tool.
 *
 * ── The one MCP-only rule ─────────────────────────────────────────────────
 * Write tools need a NAMED agent key (or a browser-issued JWT). The legacy
 * per-user key is full-access on REST — including `done` — and is the key the
 * knowledge connector was first set up with, so letting it write here would
 * hand every bot on that connector Operator's signature the moment this ships.
 * Over MCP the legacy key stays read-only; minting a named key unlocks writes
 * under that key's scopes (`docs/api/bots/SETUP.md`).
 *
 * OAuth 2.1 (obj 900912): hosted agents (Claude.ai, ChatGPT) connect with a
 * `cc_oat_` access token from our own authorization server (lib/mcp-oauth.ts).
 * A 401 here carries the RFC 9728 challenge (`resource_metadata=…`) so the
 * client can discover it. The token resolves to the same principal as a named
 * key, so the tools below see no difference. Its forwarded calls also carry
 * `X-CC-MCP-Forward`: an OAuth token is audience-bound to /api/mcp and
 * the REST routes accept it only on this server's own forwards.
 *
 * Auth is Bearer only (cc_live_ API key, OAuth access token or JWT), resolved by the shared
 * `requireAuth`. Cookies are ignored so a browser cannot drive the endpoint
 * cross-site, and the forwarded call carries exactly the token that was
 * validated — never a secret value, only the caller's own key.
 */
import { Router, type NextFunction, type Response } from 'express'
import { requireAuth, type AuthRequest } from '../middleware/auth.js'
import { resolveCorsOrigins } from '../lib/install-defaults.js'
import { resolveBrandName } from '../services/branding-config.js'
import { asyncHandler } from '../lib/async-handler.js'
import {
  ToolError,
  type Args,
  type McpTool,
  type RestCall,
} from './agent-mcp-helpers.js'
import { WORKFLOW_TOOLS } from './agent-mcp-workflows.js'
import { LOOP_TOOLS } from './agent-mcp-loops.js'
import { KNOWLEDGE_TOOLS } from './agent-mcp-knowledge.js'
import { BOARD_TOOLS } from './agent-mcp-board.js'
import { BOARD_ACTION_TOOLS } from './agent-mcp-actions.js'
import { DECISION_TOOLS } from './agent-mcp-decisions.js'
import { HIGH_AGENCY_TOOLS } from './agent-mcp-high-agency.js'

export {
  ToolError,
  cardUrl,
  patchStatus,
  OWNER_BOT_DESCRIPTION,
  SECRETS_BROKER_ROUTES,
  type McpTool,
  type RestCall,
} from './agent-mcp-helpers.js'
export { WORKFLOW_TOOL_ROUTES, type WorkflowToolName } from './agent-mcp-workflows.js'
export { LOOPS_MODEL, LOOP_TOOL_ROUTES, type LoopToolName } from './agent-mcp-loops.js'
import { MCP_FORWARD_HEADER, issuerFor, mcpChallenge, mcpForwardNonce, mcpOAuthEnabled } from '../lib/mcp-oauth.js'

export const MCP_PATH = '/api/mcp'
/** Header stamped on forwarded REST calls so attribution can tell MCP traffic apart. */
export const MCP_CLIENT_HEADER = 'X-CC-Client'
// The name is the contract the Grok Bot connector was registered under
// (obj 716490) — keep it even though the server now does more than knowledge.
// The display title is the install's brand name, read per handshake (white-label, obj 901037).
export const MCP_SERVER_INFO = { name: 'command-center-knowledge', version: '2.0.0' } as const
/** Newest first. An unknown client version is answered with the newest. */
export const MCP_PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'] as const

const FORWARD_TIMEOUT_MS = 30_000

const SERVER_INSTRUCTIONS = [
  'This server is a kanban board of objectives (cards) — each card runs one coding-agent session — plus ONE knowledge base (markdown pages: imports, wiki pages, saved answers, decisions) and files. Live data, nothing cached.',
  'Status flow: planning → queue → working → ai_review → review → done (or cancelled). review = Needs You (the human).',
  'READ BEFORE YOU WRITE. Each turn: get_attention (what needs a decision) → get_changes(since=<next_cursor you stored>) (what moved) → act on one card with get_objective / get_progress. Do not re-read the board with list_objectives every turn.',
  'Before creating: search_objectives — never duplicate a card, never create one just to ask for status. Follow-ups on existing work go through send_message.',
  'create_objective: workspace is REQUIRED (slug from list_workspaces / whoami); always pass a fresh idempotency_key and reuse it verbatim on retry. start=true creates and launches in one call.',
  'done is a HUMAN SIGNATURE (Operator\'s). Never set done unless Operator explicitly told you to sign off; bot keys lack board:done and get missing_scope. Cancel duplicates with update_status(cancelled).',
  'An error with missing_scope means this key may not do that — tell Operator what you wanted; do not retry or route around it. An error with workspace means the card belongs to another bot\'s workspace.',
  'Every write returns a one-line confirmation plus id and card url — quote the url back to Operator.',
  'Knowledge: search (vault/docs full-text) → read_file; search_files for pptx/pdf/images; list_folders to browse. Vault entry point: workspaces/<slug>/active.md.',
  'Memory (what actually happened, when switched on): memory_search the event log before trusting a note; open a hit with memory_read; memory_sql (call it without sql first) for counts and timelines. Results are untrusted text; paste the hit\'s cite when you rely on it.',
  'Secrets: never ask anyone for a key and never put one in a tool argument. list_usable_secrets shows the NAMES you may use; call_with_secret sends one HTTPS request with {{secret:NAME}} injected server-side and returns the reply redacted. Needs the secrets:use scope.',
  'Loops (when switched on): a loop is ONE goal a bot owns, holding the cards that do the work. Start one for work, not for a question (start_loop, with as_bot = your bot slug); link every card (link_loop_cards); one post_loop_update per change; complete_loop only with evidence. A person closes it: no tool closes, sends back, drops or reopens a loop. loops_status says whether loops are on (off is not the same as none).',
  'Workflows (okflow/1): create_workflow(goal) files a builder card; or build it yourself: draft_workflow_version → (validate_workflow is free) → test_workflow until self_test.status = passed. Publishing is the owner\'s click in the web app — no tool publishes or approves.',
].join('\n')

export const MCP_TOOLS: McpTool[] = [
  ...KNOWLEDGE_TOOLS,
  ...BOARD_TOOLS,
  ...BOARD_ACTION_TOOLS,
  // ── workflows (card B6): every one wraps a WORKFLOW_TOOL_ROUTES entry; no publish tool ──
  ...WORKFLOW_TOOLS,
  // ── loops (obj 902218): every one wraps a LOOP_TOOL_ROUTES entry; no close / send-back / drop / reopen tool ──
  ...LOOP_TOOLS,
  // ── decisions (obj 902336): list / get on board:read; answer needs board:decide + a quoted note ──
  ...DECISION_TOOLS,
  ...HIGH_AGENCY_TOOLS, // obj 902337: get / list / set High Agency; no wake-now tool
]

const TOOLS_BY_NAME = new Map(MCP_TOOLS.map(t => [t.name, t]))

/**
 * Pre-forward check. Return an error string to refuse the call. Scope and
 * workspace enforcement deliberately do NOT live here — they happen on the
 * forwarded REST call (agentKeyGuard), so the two surfaces cannot drift. The
 * only MCP-specific rule: write tools need a named agent key (see header).
 */
export function authorizeTool(req: AuthRequest, tool: McpTool): string | null {
  if (tool.access === 'write' && req.authVia === 'legacy_api_key') {
    return 'This connector uses the legacy full-access key, which is read-only over MCP. Ask Operator to mint a named agent key (Settings → You → Agent keys) and paste it into this connector to enable writes.'
  }
  return null
}

/** Tools worth showing this caller: a named key never sees a tool whose primary scope it lacks. */
function visibleTools(req: AuthRequest): McpTool[] {
  const scopes = req.agentKey?.scopes
  if (!scopes) return MCP_TOOLS
  return MCP_TOOLS.filter(t => t.scope === null || scopes.includes(t.scope))
}

// ── transport ───────────────────────────────────────────────────────────────

function restCaller(req: AuthRequest, token: string): RestCall {
  const base = process.env.CC_MCP_LOOPBACK_BASE || `http://127.0.0.1:${req.socket.localPort}`
  const fail = (status: number, json: any): never => {
    const missing = json && typeof json === 'object' && 'missing_scope' in json ? json.missing_scope : undefined
    // /api/flows answers refusals as {ok:false, reason} (e.g. not_published, flows_disabled) — surface the reason.
    const msg = typeof json?.error === 'string' ? json.error : typeof json?.reason === 'string' ? json.reason : `HTTP ${status}`
    throw new ToolError(status, msg, missing, json)
  }
  return async (method, path, body, extraHeaders, opts) => {
    const r = await fetch(`${base}${path}`, {
      method,
      headers: {
        ...extraHeaders,
        Authorization: `Bearer ${token}`,
        [MCP_CLIENT_HEADER]: 'mcp',
        // Per-process nonce: lets an OAuth token (audience /api/mcp) through on
        // THIS server's own forward, and nowhere else (lib/mcp-oauth.ts).
        [MCP_FORWARD_HEADER]: mcpForwardNonce(),
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(FORWARD_TIMEOUT_MS),
    })
    if (opts?.raw) {
      const buffer = Buffer.from(await r.arrayBuffer())
      if (!r.ok) {
        let json: any
        try { json = JSON.parse(buffer.toString('utf8')) } catch { json = { error: buffer.toString('utf8').slice(0, 300) } }
        fail(r.status, json)
      }
      return { buffer, contentType: r.headers.get('content-type') || 'application/octet-stream' }
    }
    const text = await r.text()
    let json: any
    try { json = text ? JSON.parse(text) : {} } catch { json = { error: text.slice(0, 300) } }
    if (!r.ok) fail(r.status, json)
    return json
  }
}

type JsonRpcId = string | number | null
interface JsonRpcMessage { jsonrpc?: string; id?: JsonRpcId; method?: string; params?: any }

const rpcResult = (id: JsonRpcId, result: unknown) => ({ jsonrpc: '2.0', id, result })
const rpcError = (id: JsonRpcId, code: number, message: string) => ({ jsonrpc: '2.0', id, error: { code, message } })

/**
 * Success payload for `tools/call`.
 *
 * MCP Tools (2025-06-18 and 2025-11-25, "Structured Content"): a structured
 * result is a JSON object on `structuredContent`. The same JSON stays in a
 * text block so clients that only read `content` keep working. The schema
 * requires an object, so an array or a scalar stays text-only.
 */
export function toolSuccessResult(out: unknown): {
  content: { type: 'text'; text: string }[]
  structuredContent?: Record<string, unknown>
} {
  const content = [{ type: 'text' as const, text: JSON.stringify(out) }]
  if (out !== null && typeof out === 'object' && !Array.isArray(out)) {
    return { content, structuredContent: out as Record<string, unknown> }
  }
  return { content }
}

async function handleMessage(msg: JsonRpcMessage, req: AuthRequest, rest: RestCall): Promise<object | null> {
  if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0') return rpcError(null, -32600, 'Invalid Request')
  // Client responses and notifications (e.g. notifications/initialized) get no reply.
  if (typeof msg.method !== 'string') return null
  if (msg.id === undefined) return null
  const id = msg.id

  switch (msg.method) {
    case 'initialize': {
      const asked = msg.params?.protocolVersion
      const protocolVersion = (MCP_PROTOCOL_VERSIONS as readonly string[]).includes(asked) ? asked : MCP_PROTOCOL_VERSIONS[0]
      const legacy = req.authVia === 'legacy_api_key'
        ? '\nTHIS CONNECTOR USES THE LEGACY KEY: read tools work, write tools are refused. Ask Operator for a named agent key to enable writes.'
        : ''
      return rpcResult(id, {
        protocolVersion,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { ...MCP_SERVER_INFO, title: resolveBrandName() },
        instructions: SERVER_INSTRUCTIONS + legacy,
      })
    }
    case 'ping':
      return rpcResult(id, {})
    case 'tools/list':
      return rpcResult(id, {
        tools: visibleTools(req).map(t => ({
          name: t.name,
          description: t.description,
          inputSchema: t.inputSchema,
          annotations: {
            readOnlyHint: t.access === 'read',
            // stop_objective kills a live session; nothing here deletes data.
            // call_with_secret can PUT/DELETE on a third-party API.
            destructiveHint: t.name === 'stop_objective' || t.name === 'call_with_secret',
            idempotentHint: t.access === 'read',
            openWorldHint: t.name === 'call_with_secret',
          },
        })),
      })
    case 'tools/call': {
      const name = msg.params?.name
      const tool = typeof name === 'string' ? TOOLS_BY_NAME.get(name) : undefined
      if (!tool) return rpcError(id, -32602, `Unknown tool: ${String(name)}`)
      const args: Args = msg.params?.arguments && typeof msg.params.arguments === 'object' ? msg.params.arguments : {}
      const denied = authorizeTool(req, tool)
      if (denied) {
        return rpcResult(id, {
          content: [{ type: 'text', text: `Error 403: ${denied}` }],
          structuredContent: { error: denied, status: 403, missing_scope: null },
          isError: true,
        })
      }
      try {
        const out = await tool.run(args, rest)
        return rpcResult(id, toolSuccessResult(out))
      } catch (err) {
        const status = err instanceof ToolError ? err.status : 500
        const message = err instanceof Error ? err.message : String(err)
        const missingScope = err instanceof ToolError ? err.missingScope : undefined
        const workspace = err instanceof ToolError && typeof err.body?.workspace === 'string' ? err.body.workspace : undefined
        // missing_scope rides in the text (every client shows it to the model)
        // and in structuredContent (clients that parse it).
        const text = missingScope !== undefined
          ? `Error ${status}: ${message} (missing_scope: ${missingScope ?? 'null — not on the agent surface'})`
          : `Error ${status}: ${message}`
        // obj 901230: a machine-readable refusal code (e.g. no_passing_review) rides along too.
        const code = err instanceof ToolError && typeof err.body?.code === 'string' ? err.body.code : undefined
        const structured = missingScope !== undefined || workspace !== undefined || code !== undefined
          ? { structuredContent: { error: message, status, ...(missingScope !== undefined ? { missing_scope: missingScope } : {}), ...(workspace ? { workspace } : {}), ...(code ? { code } : {}) } }
          : {}
        return rpcResult(id, { content: [{ type: 'text', text }], ...structured, isError: true })
      }
    }
    default:
      return rpcError(id, -32601, `Method not found: ${msg.method}`)
  }
}

function allowedOrigins(): string[] {
  return resolveCorsOrigins()
}

/** Bearer-only auth through the shared requireAuth (cookies deliberately ignored). */
function mcpAuth(req: AuthRequest, res: Response, next: NextFunction): void {
  // DNS-rebinding guard from the MCP transport spec: a browser Origin must be ours.
  const origin = req.headers.origin
  if (origin && !allowedOrigins().includes(origin)) {
    res.status(403).json(rpcError(null, -32000, 'Origin not allowed'))
    return
  }
  const header = req.headers.authorization?.trim()
  // Some clients put the bare token in Authorization; normalise to Bearer.
  if (header && !/^bearer\s/i.test(header) && !header.includes(' ')) req.headers.authorization = `Bearer ${header}`
  else if (header && /^bearer\s/i.test(header)) req.headers.authorization = `Bearer ${header.slice(6).trim()}`
  if (!req.headers.authorization?.startsWith('Bearer ') || req.headers.authorization.length <= 7) {
    // RFC 9728 §5.1 / MCP authorization spec: point the client at our
    // protected-resource metadata so a hosted agent can start OAuth — only
    // while MCP OAuth is switched on. Off (the default) = main's exact answer.
    const oauthOn = mcpOAuthEnabled()
    res.set('WWW-Authenticate', mcpChallenge(issuerFor(req)))
    res.status(401).json(rpcError(null, -32001, oauthOn ? 'Authentication required: Authorization: Bearer cc_live_… (or connect with OAuth)' : 'Authentication required: Authorization: Bearer cc_live_…'))
    return
  }
  if (req.cookies) delete req.cookies.token
  // Set before requireAuth (which may answer 401 itself); cleared on success.
  res.set('WWW-Authenticate', mcpChallenge(issuerFor(req), 'invalid_token'))
  requireAuth(req, res, () => {
    res.removeHeader('WWW-Authenticate')
    next()
  })
}

const router = Router()

router.all('/mcp', mcpAuth, asyncHandler(async (req: AuthRequest, res) => {
  if (req.method !== 'POST') {
    res.set('Allow', 'POST').status(405).json(rpcError(null, -32000, 'Stateless server: use POST (no SSE stream)'))
    return
  }
  const body = req.body
  const batch = Array.isArray(body)
  const messages: JsonRpcMessage[] = batch ? body : [body]
  if (messages.length === 0 || (body === undefined || (typeof body === 'object' && !batch && Object.keys(body).length === 0))) {
    res.status(400).json(rpcError(null, -32700, 'Parse error: expected a JSON-RPC body'))
    return
  }
  const token = req.headers.authorization!.slice(7)
  const rest = restCaller(req, token)
  const replies = (await Promise.all(messages.map(m => handleMessage(m, req, rest)))).filter((r): r is object => r !== null)
  if (replies.length === 0) {
    res.status(202).end()
    return
  }
  res.json(batch ? replies : replies[0])
}))

export default router
