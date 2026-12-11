/**
 * Agent-key guard (obj 714090) — server-side guardrails for named agent keys.
 *
 * Mounted ONCE at the app level, ahead of every /api router, so enforcement
 * lives in one place instead of being sprinkled through ~20 route files. It
 * only acts on requests that authenticate with a key from `agent_api_keys`;
 * browser cookies, JWTs and the legacy users.api_token_hash key pass straight
 * through untouched (requireAuth handles them exactly as before).
 *
 * For an agent key it:
 *   1. Maps (method, path[, body.status]) → the scope the call needs, and
 *      answers 403 { error, missing_scope } when the key lacks it. Anything not
 *      on the agent surface (docs/api/README.md) is DENIED — admin, secrets,
 *      internal, and key minting (/api/auth/*) are unreachable by construction.
 *      A new agent-surface route must be added to `requiredScope` below.
 *   2. Enforces the key's workspace allowlist on objective list / read /
 *      create / edit, plus a response filter on list-shaped GETs. (Vault
 *      access is governed by vault:read / vault:write only.)
 *   3. Records every successful mutation under /api/objectives in
 *      objective_audit with the key label as actor, so the board can tell a
 *      Grok Bot's move from Operator's.
 */
import type { Response, NextFunction } from 'express'
import type { AgentScope } from '@operationkit/shared'
import { getDb } from '../db/index.js'
import { isApiKey, userFromApiKey } from '../lib/api-keys.js'
import { resolveAgentKey, touchAgentKey, type AgentKeyPrincipal } from '../lib/agent-keys.js'
import { logObjectiveAudit, type AuditEventType } from '../services/objective-audit.js'
import { extractToken, type AuthRequest } from './auth.js'
import { isMcpForward, isOAuthAccessToken, oauthAudienceAllows, resolveOAuthAccessToken } from '../lib/mcp-oauth.js'
import { defaultWorkspaceSlug } from '../services/workspaces.js'

export type ScopeRule =
  | { kind: 'public' }
  | { kind: 'identity' }
  | { kind: 'scope'; scope: AgentScope; also?: AgentScope }
  | { kind: 'off_surface' }

const OBJ_ID = /^\/api\/objectives\/(\d+)(?:\/|$)/

/**
 * The path every guard check compares against (Neon audit N5, obj 901942).
 *
 * Express routing is case-insensitive by default (app and every Router — the
 * app never turns on 'case sensitive routing'), and non-strict about one
 * trailing slash. So `/api/Objectives/5/STATUS/` reaches the same handler as
 * `/api/objectives/5/status`. The guard must see the two as the same path, or
 * a mixed-case request slips past a narrower rule — e.g. a board:write key
 * PATCHing `/Status` with status=done would fall through to the board:write
 * catch-all instead of needing board:done. Lower-case it and drop one
 * trailing slash, exactly as the router treats it.
 */
export function normalizeGuardPath(path: string): string {
  const lower = path.toLowerCase()
  return lower.length > 1 && lower.endsWith('/') ? lower.slice(0, -1) : lower
}

/**
 * The agent surface, as a scope map. Order matters: first match wins.
 * Exported so the tests (and OpenAPI docs) assert the same table.
 */
export function requiredScope(method: string, path: string, body: unknown): ScopeRule {
  const m = method.toUpperCase()
  const p = normalizeGuardPath(path)

  if (m === 'GET' && (p === '/api/health' || p === '/api/agent' || p === '/api/openapi.json')) {
    return { kind: 'public' }
  }
  if (m === 'GET' && p === '/api/auth/me') return { kind: 'identity' }
  // Remote MCP (obj 714092): the endpoint itself only needs a valid key. Every
  // tools/call is re-issued over loopback to the REST route it wraps WITH THE
  // SAME KEY, so it passes back through this guard and gets that route's exact
  // scope + workspace checks (obj 714100).
  if (p === '/api/mcp') return { kind: 'identity' }

  // Control-layer feeds (obj 714091). Rows are narrowed to the key's workspace
  // allowlist in SQL (lib/agent-control.ts), not just by the response scrubber.
  if (m === 'GET' && (p === '/api/agent/changes' || p === '/api/agent/attention' || p === '/api/agent/secret-requests' || p === '/api/agent/seats')) {
    return { kind: 'scope', scope: 'board:read' }
  }

  if (m === 'GET' && (p === '/api/workspaces' || p === '/api/models' || p === '/api/agents' || p === '/api/briefing/briefing')) {
    return { kind: 'scope', scope: 'board:read' }
  }

  if (p === '/api/objectives' || p.startsWith('/api/objectives/')) {
    if (m === 'GET') return { kind: 'scope', scope: 'board:read' }
    // Read-only search, even though it is a POST.
    if (m === 'POST' && p === '/api/objectives/search/ai') return { kind: 'scope', scope: 'board:read' }
    if (m === 'POST' && p === '/api/objectives') {
      // start:true (obj 714091) creates AND launches a session — it needs the
      // start scope too, or a write-only key could start work through create.
      const start = (body as { start?: unknown } | undefined)?.start === true
      return start ? { kind: 'scope', scope: 'board:write', also: 'board:start' } : { kind: 'scope', scope: 'board:write' }
    }

    const id = OBJ_ID.exec(p)
    if (id) {
      const rest = p.slice(`/api/objectives/${id[1]}`.length)
      if (m === 'DELETE' && rest === '') return { kind: 'scope', scope: 'board:delete' }
      if (m === 'PATCH' && rest === '/status') {
        const status = (body as { status?: unknown } | undefined)?.status
        // done is the human signature. cancelled is its own scope (obj 718417)
        // so a bot can retire a duplicate without holding board:done.
        if (status === 'done') return { kind: 'scope', scope: 'board:done' }
        if (status === 'cancelled') return { kind: 'scope', scope: 'board:cancel' }
        if (status === 'working') return { kind: 'scope', scope: 'board:start' }
        return { kind: 'scope', scope: 'board:write' }
      }
      // obj 719065: relaying a card's secret request mints a write-only upload
      // token — its own scope, never in the default set.
      if (m === 'POST' && /^\/secret-requests\/[^/]+\/upload-token$/.test(rest)) {
        return { kind: 'scope', scope: 'board:secrets_request' }
      }
      // obj 900869: a bot approving a Needs You card is NOT the board:done
      // signature — the route itself only lets an eligible card through (an
      // active delegation grant, or the bot's own reviewed work). Claiming a
      // card only sets owner_bot. Both are ordinary writes.
      if (m === 'POST' && (rest === '/bot-approve' || rest === '/claim')) {
        return { kind: 'scope', scope: 'board:write' }
      }
      // Starting planning / approving a plan launches a session = a start. So
      // does requesting an AI review (obj 902256): it spawns a reviewer.
      if (m === 'POST' && (rest === '/planning/start' || rest === '/planning/approve' || rest === '/request-review')) {
        return { kind: 'scope', scope: 'board:start' }
      }
      // obj 902467 (audit F3): resolving a Stage-0 strategy decision resumes the
      // strategy on the owner's verdict — that is answering a decision, not a
      // board write. The route re-checks the scope itself.
      if (m === 'POST' && /^\/decisions\/\d+\/resolve$/.test(rest)) {
        return { kind: 'scope', scope: 'board:decide' }
      }
      // obj 902606: a message to a queued/planning card is only STORED unless
      // `wake: true`, which starts the card — a start, so it needs board:start.
      if (m === 'POST' && rest === '/message' && (body as { wake?: unknown } | undefined)?.wake === true) {
        return { kind: 'scope', scope: 'board:write', also: 'board:start' }
      }
      // PUT edit, /message, /stop (incl. requeue), /interrupt, uploads, decisions, corrections …
      return { kind: 'scope', scope: 'board:write' }
    }
    return { kind: 'off_surface' }
  }

  // Workflows (obj 900642, card B6 — docs/design/WORKFLOWS.md §7.6). Reads need
  // board:read; creating, drafting and validating need board:write; a self-test
  // or a live run needs board:start. PUBLISH (and so the owner's send/spend
  // approval) is never on the agent surface: an outside agent builds and tests,
  // a human signed in to the web app publishes (§5.4). The route checks the
  // workspace (key allowlist ∩ owner's memberships) itself.
  if (p === '/api/flows' || p.startsWith('/api/flows/')) return flowScope(m, p)

  if (p === '/api/docs/search' || p === '/api/docs/related' || p === '/api/docs/tree' || p === '/api/docs/file') {
    if (m === 'GET') return { kind: 'scope', scope: 'vault:read' }
    if (m === 'PUT' && p === '/api/docs/file') return { kind: 'scope', scope: 'vault:write' }
  }

  // Knowledge-base wiki (obj 720117): an agent may file an answer as a wiki page
  // (MCP file_answer). Imports, cleanup and rebuild stay off-surface.
  if (m === 'POST' && p === '/api/kb-wiki/answers') return { kind: 'scope', scope: 'vault:write' }
  // Knowledge-gap flags (obj 901767): filing a flag is not a wiki edit, but it
  // is a write to the shared queue, so filing and closing need vault:write;
  // reading the queue (a curator run) needs vault:read.
  if (p === '/api/kb-wiki/flags' && m === 'GET') return { kind: 'scope', scope: 'vault:read' }
  if (m === 'POST' && (p === '/api/kb-wiki/flags' || /^\/api\/kb-wiki\/flags\/\d+\/status$/.test(p))) return { kind: 'scope', scope: 'vault:write' }
  // Link graph (obj 720162): read-only lookups (MCP kb_related / kb_who_knows).
  if (m === 'GET' && (p === '/api/kb-wiki/graph' || p === '/api/kb-wiki/graph/related' || p === '/api/kb-wiki/graph/who-knows' || p === '/api/kb-wiki/graph/unresolved')) return { kind: 'scope', scope: 'vault:read' }

  // Built-in chat agents' definitions (obj 719987) — so Claude / ChatGPT / Grok
  // can load the same agent through MCP. Chat history and drafts stay off-surface.
  if (m === 'GET' && (p === '/api/agent-chat/agents' || /^\/api\/agent-chat\/agents\/[a-z0-9-]+$/.test(p))) {
    return { kind: 'scope', scope: 'vault:read' }
  }

  // High Agency over the connector (obj 902337). Reads are board:read; the
  // route narrows them to the key's workspace list and its person's view.
  // Changing on/off, level or filing needs agents:admin, an opt-in scope that
  // is never in the default set; the route also needs the key's person to be
  // an install admin. Wake now (POST …/high-agency/wake) stays off-surface: it
  // is a person's click in the browser.
  if (m === 'GET' && (p === '/api/agent-chat/high-agency' || /^\/api\/agent-chat\/agents\/[a-z0-9-]+\/high-agency$/.test(p))) {
    return { kind: 'scope', scope: 'board:read' }
  }
  if (m === 'PUT' && /^\/api\/agent-chat\/agents\/[a-z0-9-]+\/high-agency$/.test(p)) {
    return { kind: 'scope', scope: 'agents:admin' }
  }

  // Secrets broker, use-without-reveal (obj 900749). Opt-in scope, never in the
  // default set. Neither route returns a value: /list is names + allowed hosts,
  // /http injects server-side to a policy-allowed host and redacts the reply.
  // The route treats an agent key as a NON-admin caller narrowed to the key's
  // workspaces (services/secrets-broker.ts callerForAgentKey). The store CRUD
  // (/api/secrets*) stays off-surface.
  if ((m === 'GET' && p === '/api/secrets-broker/list') || (m === 'POST' && p === '/api/secrets-broker/http')) {
    return { kind: 'scope', scope: 'secrets:use' }
  }

  // Event-log memory search (obj 902183): read-only, board history, so board:read.
  // POST /sql is a read too (one checked SELECT). The route itself checks the key's
  // list ∩ the user's memberships; a key with no list acts as its person (obj 902335).
  if (p === '/api/memory' || p.startsWith('/api/memory/')) {
    if (m === 'GET' && /^\/api\/memory\/(search|schema|events\/r?\d+|calls\/r?\d+|cards\/\d+\/timeline)$/.test(p)) return { kind: 'scope', scope: 'board:read' }
    if (m === 'POST' && p === '/api/memory/sql') return { kind: 'scope', scope: 'board:read' }
    return { kind: 'off_surface' }
  }

  // Loops (obj 902218, docs/design/LOOPS.md §5.1, §10). Reads are board:read,
  // the owner bot's / person's writes board:write. Close, send back, drop and
  // reopen are a person's sign-off in the browser: never on the key surface.
  // The route checks the workspace (key list ∩ the person's memberships; a key
  // with no list = its person's view, obj 902335) and answers a loop outside it with a 404.
  if (p === '/api/loops' || p.startsWith('/api/loops/')) return loopScope(m, p)

  // Decisions (obj 902336). Reading the person's pending asks is board:read;
  // ANSWERING one is the person's signature, so it needs board:decide — a scope
  // no key holds by default. The route re-checks everything (named key, the
  // person could answer in the browser, a quoted note_for_audit).
  if (p === '/api/decisions' || p.startsWith('/api/decisions/')) return decisionScope(m, p)

  // Non-markdown file search/stat/download (PR #533) — knowledge, read-only.
  if (m === 'GET' && (p === '/api/files/search' || p === '/api/files/stat' || p === '/api/files/download')) {
    return { kind: 'scope', scope: 'vault:read' }
  }

  return { kind: 'off_surface' }
}

const FLOW_ID = String.raw`\d+`

/**
 * `/api/flows*` for an agent key. An allowlist: any flows path not named here
 * (publish, and whatever a later card adds) is off-surface until it is added.
 */
export function flowScope(method: string, path: string): ScopeRule {
  const m = method.toUpperCase()
  const p = normalizeGuardPath(path)
  const is = (re: string) => new RegExp(`^/api/flows${re}$`).test(p)
  if (m === 'GET') {
    // obj 900911: the Tools a workflow can call (read-only list; switching one on is cookie owner/admin only).
    if (is('/tools')) return { kind: 'scope', scope: 'board:read' }
    if (is('') || is('/runs') || is(`/${FLOW_ID}`) || is(`/${FLOW_ID}/runs`) || is(`/${FLOW_ID}/runs/${FLOW_ID}`) ||
        is(`/${FLOW_ID}/tests`) || is(`/${FLOW_ID}/tests/${FLOW_ID}`) ||
        // B8: repair incidents are readable; drafting one is the repair card's session only, approve/reject the owner's.
        is(`/${FLOW_ID}/repairs`) || is(`/${FLOW_ID}/repairs/${FLOW_ID}`)) {
      return { kind: 'scope', scope: 'board:read' }
    }
    return { kind: 'off_surface' }
  }
  if (m === 'POST') {
    if (is('') || is('/validate') || is(`/${FLOW_ID}/versions`)) return { kind: 'scope', scope: 'board:write' }
    if (is(`/${FLOW_ID}/test`) || is(`/${FLOW_ID}/runs`)) return { kind: 'scope', scope: 'board:start' }
  }
  // obj 900868: Notes + Tools on a workflow describe it; same scope as drafting.
  if (m === 'PATCH' && is(`/${FLOW_ID}`)) return { kind: 'scope', scope: 'board:write' }
  // POST /api/flows/:id/publish lands here on purpose.
  return { kind: 'off_surface' }
}

/**
 * `/api/loops*` for an agent key. An allowlist: any loops path not named here
 * (close / send-back / drop / reopen, and whatever a later card adds) is
 * off-surface until it is added.
 */
export function loopScope(method: string, path: string): ScopeRule {
  const m = method.toUpperCase()
  const p = normalizeGuardPath(path)
  const is = (re: string) => new RegExp(`^/api/loops${re}$`).test(p)
  const ID = '/(?:l-?)?[0-9]+'
  if (m === 'GET') {
    // obj 902338: /feed is the Feed page's paged feed, read by the loop_feed MCP tool.
    if (is('') || is('/status') || is('/summary') || is('/feed') || is(ID) || is(`${ID}/timeline`)) return { kind: 'scope', scope: 'board:read' }
    return { kind: 'off_surface' }
  }
  if (m === 'POST' && (is('') || is(`${ID}/(updates|cards|helpers|handoff|complete)`))) return { kind: 'scope', scope: 'board:write' }
  if (m === 'PATCH' && is(ID)) return { kind: 'scope', scope: 'board:write' }
  if (m === 'DELETE' && (is(`${ID}/cards/[0-9]+`) || is(`${ID}/helpers/[a-z0-9][a-z0-9-]*`))) return { kind: 'scope', scope: 'board:write' }
  // POST /api/loops/:id/close | send-back | drop | reopen land here on purpose.
  return { kind: 'off_surface' }
}

/**
 * `/api/decisions*` for an agent key (obj 902336). An allowlist: raising, the
 * Q&A thread, the log, the badge count and the history stay off-surface.
 */
export function decisionScope(method: string, path: string): ScopeRule {
  const m = method.toUpperCase()
  const p = normalizeGuardPath(path)
  if (m === 'GET' && (p === '/api/decisions/queue' || /^\/api\/decisions\/\d+$/.test(p))) return { kind: 'scope', scope: 'board:read' }
  if (m === 'POST' && /^\/api\/decisions\/\d+\/decide$/.test(p)) return { kind: 'scope', scope: 'board:decide' }
  return { kind: 'off_surface' }
}

/** Recursively drop list elements that belong to a workspace outside `allow`. */
export function scrubForWorkspaces(value: unknown, allow: Set<string>, slugIsWorkspace: boolean, depth = 0): unknown {
  if (depth > 6 || value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) {
    return value
      .filter(el => {
        if (!el || typeof el !== 'object' || Array.isArray(el)) return true
        const o = el as Record<string, unknown>
        if (typeof o.workspace === 'string' && !allow.has(o.workspace)) return false
        if (slugIsWorkspace && typeof o.slug === 'string' && !allow.has(o.slug)) return false
        return true
      })
      .map(el => scrubForWorkspaces(el, allow, slugIsWorkspace, depth + 1))
  }
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = scrubForWorkspaces(v, allow, slugIsWorkspace, depth + 1)
  }
  return out
}

function forbidWorkspace(res: Response, key: AgentKeyPrincipal, ws: string): void {
  res.status(403).json({
    error: `Agent key '${key.label}' is not allowed in workspace '${ws}'`,
    workspace: ws,
    allowed_workspaces: key.workspaces,
  })
}

/**
 * Workspace allowlist. Returns false when it already answered the request.
 * `existing` is the objective row for /api/objectives/:id routes (if found).
 */
function enforceWorkspaces(
  req: AuthRequest,
  res: Response,
  key: AgentKeyPrincipal,
  existing: { workspace: string } | undefined,
): boolean {
  const m = req.method.toUpperCase()
  const p = normalizeGuardPath(req.path)
  const q = req.query as Record<string, unknown>

  // Files API (obj 718417): an agent key reads workspace files only. Without
  // ?workspace= an admin's scope is every root, including the redacted system
  // roots (configs, logs, crontabs) — those stay a human/legacy-key surface.
  if (p.startsWith('/api/files/')) {
    if (q.system !== undefined || q.root !== undefined || q.content !== undefined) {
      res.status(403).json({ error: 'Agent keys cannot read system roots (system / root / content params)', missing_scope: null })
      return false
    }
    if (typeof q.workspace !== 'string' || !q.workspace || q.workspace === 'all') {
      if (key.workspaces?.length === 1) {
        q.workspace = key.workspaces[0]
      } else {
        res.status(400).json({ error: 'workspace is required on the files API for an agent key', allowed_workspaces: key.workspaces })
        return false
      }
    }
  }

  if (!key.workspaces) return true
  const allow = new Set(key.workspaces)

  if (existing && !allow.has(existing.workspace)) {
    forbidWorkspace(res, key, existing.workspace)
    return false
  }

  // Any explicitly requested workspace (query or body) must be allowed.
  const requested: string[] = []
  // ?workspace=a&workspace=b parses to an array, which the string checks below
  // would skip — refuse it outright rather than let it reach a handler.
  if (Array.isArray(q.workspace) || Array.isArray(q.workspaces)) {
    res.status(400).json({ error: 'workspace / workspaces must be given once (comma-separate several)' })
    return false
  }
  if (typeof q.workspace === 'string') requested.push(q.workspace)
  if (typeof q.workspaces === 'string') requested.push(...q.workspaces.split(','))
  const bodyWs = (req.body as { workspace?: unknown } | undefined)?.workspace
  if (m !== 'GET' && typeof bodyWs === 'string' && bodyWs) requested.push(bodyWs)
  const explicit = requested.map(s => s.trim()).filter(s => s && s !== 'all')
  const outside = explicit.find(ws => !allow.has(ws))
  if (outside) {
    forbidWorkspace(res, key, outside)
    return false
  }

  // Single-workspace key + a search with no workspace → search that one
  // (tighter than scrubbing the results afterwards).
  if (m === 'GET' && explicit.length === 0 && key.workspaces.length === 1 &&
      (p === '/api/objectives/search' || p === '/api/docs/search')) {
    q.workspace = key.workspaces[0]
  }

  // Board list with no explicit workspace → narrow it to the allowlist. The
  // list handler already intersects ?workspaces= with the user's memberships.
  if (m === 'GET' && p === '/api/objectives' && explicit.length === 0) {
    delete q.workspace
    q.workspaces = key.workspaces.join(',')
  }

  // Create with no workspace (body or ?workspace=): the handler defaults to
  // defaultWorkspaceSlug() (historically 'example'). Pin a single-workspace key to its workspace; otherwise check the
  // default. (A ?workspace= query was already checked as explicit above.)
  if (m === 'POST' && p === '/api/objectives' && !(typeof bodyWs === 'string' && bodyWs) && typeof q.workspace !== 'string') {
    if (key.workspaces.length === 1) {
      // obj 902467: a POST with no JSON body leaves req.body undefined; writing
      // into it threw a TypeError (500). A non-object body (array, string) is
      // not a create request at all.
      if (req.body === undefined || req.body === null) req.body = {}
      if (typeof req.body !== 'object' || Array.isArray(req.body)) {
        res.status(400).json({ error: 'Request body must be a JSON object' })
        return false
      }
      ;(req.body as Record<string, unknown>).workspace = key.workspaces[0]
    } else if (!allow.has(defaultWorkspaceSlug())) {
      res.status(400).json({
        error: 'workspace is required for an agent key restricted to several workspaces',
        allowed_workspaces: key.workspaces,
      })
      return false
    }
  }

  // List-shaped GETs: drop rows from other workspaces on the way out.
  if (m === 'GET' || p === '/api/objectives/search/ai') {
    const slugIsWorkspace = p === '/api/workspaces'
    const json = res.json.bind(res)
    res.json = (body: unknown) => json(scrubForWorkspaces(body, allow, slugIsWorkspace))
  }
  return true
}

function auditEventFor(method: string, rest: string, isCreate: boolean): AuditEventType {
  if (isCreate) return 'create'
  if (method === 'PATCH' && rest === '/status') return 'status_change'
  if (method === 'POST' && rest === '/message') return 'message'
  if (method === 'PUT' && rest === '') return 'edit'
  if (method === 'DELETE' && rest === '') return 'delete_hard'
  return 'agent_action'
}

/** Audit every successful mutation an agent key makes on the board. */
function attachAudit(
  req: AuthRequest,
  res: Response,
  key: AgentKeyPrincipal,
  existing: { id: number; workspace: string; status: string; title: string } | undefined,
): void {
  const m = req.method.toUpperCase()
  if (m === 'GET') return
  const p = normalizeGuardPath(req.path)
  if (p === '/api/objectives/search/ai') return
  const isCreate = m === 'POST' && p === '/api/objectives'
  if (!isCreate && !existing) return

  let responseBody: unknown
  const json = res.json.bind(res)
  res.json = (body: unknown) => {
    responseBody = body
    return json(body)
  }
  const rest = existing ? p.slice(`/api/objectives/${existing.id}`.length) : ''
  const body = req.body as { status?: unknown } | undefined
  res.on('finish', () => {
    if (res.statusCode >= 400) return
    const created = isCreate ? (responseBody as { id?: number; workspace?: string; title?: string } | undefined) : undefined
    const objectiveId = existing?.id ?? created?.id
    if (!objectiveId) return
    logObjectiveAudit(getDb(), {
      objectiveId,
      eventType: auditEventFor(m, rest, isCreate),
      fromStatus: existing && rest === '/status' ? existing.status : null,
      toStatus: rest === '/status' && typeof body?.status === 'string' ? body.status : null,
      actor: key.oauthGrantId ? `oauth_grant:${key.oauthGrantId}:${key.label}` : `agent_key:${key.id}:${key.label}`,
      pathway: `agent_api ${m} ${p}`,
      titleSnapshot: existing?.title ?? created?.title ?? null,
      workspace: existing?.workspace ?? created?.workspace ?? null,
    })
  })
}

export function agentKeyGuard(req: AuthRequest, res: Response, next: NextFunction): void {
  // Every path, not just /api/* — /shell (admin terminal) also uses requireAuth,
  // so an admin's agent key must be stopped here too. Requests without a
  // cc_live_ bearer (static assets, browsers) fall straight through below.
  const token = extractToken(req)
  let key: AgentKeyPrincipal
  if (token && isOAuthAccessToken(token)) {
    // OAuth 2.1 access token (obj 900912): the same principal shape as a named
    // key, so everything below — scope map, workspace allowlist, audit — is
    // shared. An invalid, expired or wrong-audience token falls through and
    // requireAuth answers the 401 (with the MCP challenge on /api/mcp).
    const oauth = resolveOAuthAccessToken(token)
    if (oauth.status === 'disabled') {
      // MCP OAuth is switched off (the default): refuse here too, so a route
      // that skips requireAuth cannot run with one. /api/mcp falls through so
      // its own requireAuth answers with main's exact challenge + JSON-RPC body.
      if (oauthAudienceAllows(req) && !isMcpForward(req)) return next()
      res.status(401).json({ error: 'Invalid or expired token' })
      return
    }
    if (oauth.status !== 'ok' || !oauthAudienceAllows(req)) return next()
    key = oauth.key
    req.user = oauth.user
  } else {
    if (!token || !isApiKey(token)) return next()
    // Legacy per-user key: full access, unchanged.
    if (userFromApiKey(token)) return next()

    const resolved = resolveAgentKey(token)
    if (resolved.status === 'unknown') return next() // requireAuth answers 401
    if (resolved.status === 'revoked') {
      res.status(401).json({ error: 'API key revoked' })
      return
    }
    key = resolved.key
    req.user = resolved.user
    touchAgentKey(key.id)
  }
  req.agentKey = key
  req.authVia = 'agent_api_key'

  const rule = requiredScope(req.method, req.path, req.body)
  if (rule.kind === 'public' || rule.kind === 'identity') return next()
  if (rule.kind === 'off_surface') {
    res.status(403).json({
      error: `Agent key '${key.label}' cannot call ${req.method.toUpperCase()} ${req.path} — not on the agent API surface`,
      missing_scope: null,
    })
    return
  }
  const missing = [rule.scope, rule.also].find(sc => sc && !key.scopes.includes(sc))
  if (missing) {
    res.status(403).json({
      error: `Agent key '${key.label}' is missing scope '${missing}'`,
      missing_scope: missing,
      scopes: key.scopes,
    })
    return
  }

  const id = OBJ_ID.exec(normalizeGuardPath(req.path))
  const existing = id
    ? (getDb()
        .prepare('SELECT id, workspace, status, title FROM objectives WHERE id = ?')
        .get(Number(id[1])) as { id: number; workspace: string; status: string; title: string } | undefined)
    : undefined

  if (!enforceWorkspaces(req, res, key, existing)) return
  attachAudit(req, res, key, existing)
  next()
}
