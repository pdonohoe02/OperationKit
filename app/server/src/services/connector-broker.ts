/**
 * Host-side connector broker for card sessions (obj 901743, public issue #136).
 *
 * A spawned session (Claude Code, Codex or Grok, tmux or jail) no longer holds
 * the card owner's GitHub PAT or Google refresh token / OAuth client in its
 * process env. It holds only its card-scoped `CC_SESSION_TOKEN`, and every
 * connector use is a request to this broker, decided on the LIVE card row:
 *
 *   GitHub — `brokerGithubCredential` resolves the credential for ONE repo, on
 *     the HOST, for the git relay and the host-side gh runner
 *     (services/github-broker-relay.ts, obj 901943). The repo must be linked to
 *     the card's workspace. The owner's connector rules (agent-key list, Who can
 *     use it, delegated-card opt-in, scoped-bot pack) are re-checked and audited
 *     on every request, so a tightened rule or a revoked key applies at once.
 *     The credential is never returned to the session, in a response or an env.
 *
 *   Google — `brokerGoogle` + `callGoogleTool`: the session's MCP client talks to
 *     the broker's MCP endpoint. The refresh token and client secret stay on the
 *     host; the broker refreshes the access token and calls Google itself, after
 *     enforcing the card's connector mode (`drafts_only` or `read_and_drafts`)
 *     and the grant's scopes. obj 902591: Drive, Docs, Sheets, Slides, Forms and
 *     Calendar create/edit run as the owner's own account (catalogue:
 *     lib/google-tool-catalog.ts). Gmail stays draft-only: there is no send
 *     tool and no raw API path. obj 902821: mode `search_and_read_only` (one
 *     granted bot, one workspace, one mailbox) is Gmail search + thread read
 *     only; every other call is refused by name at dispatch.
 *
 *   Workspace MCP servers — `resolveRelayServer`: their access tokens were
 *     `CC_MCP_TOKEN_<id>` env vars; the broker now relays the session's JSON-RPC
 *     to the server with the token added on the host.
 *
 * `brokerGithubCredential` is SERVER-ONLY: its result goes to github.com (relay
 * Authorization header, gh child env) and never into a response. Nothing logs it.
 *
 * Residual risk: without a GitHub App the credential the host USES is still the
 * owner's PAT, so a session can act on its card's linked repos (git, allowlisted
 * gh) with the owner's rights while the card is live. It can no longer read the
 * PAT, take it elsewhere, or use it on another repo or endpoint. A GitHub App
 * installation token (one repo, one hour) would narrow the host-side grant too.
 */
import type Database from 'better-sqlite3'
import type { Objective } from '@operationkit/shared'
import { getDb } from '../db/index.js'
import {
  sessionTokenFromHeaders,
  verifySessionToken,
  type SessionTokenClaims,
} from '../lib/session-trust.js'
import { checkConnectorCredential, type ConnectorDenyReason } from './connector-guard.js'
import { CONNECTOR_ID as GITHUB_CONNECTOR, getDecryptedForUser } from './user-github-tokens.js'
import { CONNECTOR_ID as GOOGLE_CONNECTOR, getForUser as getGoogleSummary } from './user-google-connections.js'
import { resolveSecrets } from './secrets-store.js'
import { resolveWriteWorkspace } from './workspaces.js'
import {
  isDelegatedCard,
  resolveActingUserId,
  safeBotScope,
  sessionSecretKeyFilter,
  spawnActor,
} from './session-spawn-env.js'
import {
  GmailArgError,
  GmailReadOnlyRefusal,
  gmailReadThread,
  gmailSearch,
  googleApiClient,
  googleConnectorsFor,
  type GoogleConnectors,
} from './agent-chat/google-connectors.js'
import { getOAuthClientById as getGoogleOAuthClientById } from './user-google-connections.js'
import {
  findGoogleTool,
  googleModeAllows as catalogModeAllows,
  googleToolsForMode as catalogToolsForMode,
  GOOGLE_SCOPE_MISSING_CODE,
  GOOGLE_TOOLS as CATALOG_TOOLS,
  SEARCH_READ_ONLY_TOOLS,
  missingScopesFor,
  scopeLabel,
  SCOPE,
  type GoogleAbsentReason,
  type GoogleMode,
  type GoogleToolDef as CatalogToolDef,
} from '../lib/google-tool-catalog.js'
import { GoogleArgError, WORKSPACE_TOOL_IMPLS } from './google-workspace-api.js'
import { kindForAbsentReason, recordGoogleAccessRequest } from './google-access-requests.js'
import { listServerRows, type McpServerRow } from './workspace-mcp-servers.js'
import { frameAndScan } from './injection-telemetry.js'
import { botGoogleReadAreas } from './bot-google-read.js'
import { searchReadModeApplies } from './google-search-read-grants.js'

// ── The card behind a request ───────────────────────────────────────────────

export interface BrokerCard {
  objective: Objective
  claims: SessionTokenClaims
  /** The owner whose connections this session acts with (assignee, else creator). */
  ownerUserId: number | null
  workspace: string
}

export type BrokerRefusal = { ok: false; status: number; code: string; error: string }

function refuse(status: number, code: string, error: string): BrokerRefusal {
  return { ok: false, status, code, error }
}

/**
 * Resolve the session token on a request to its LIVE card. Refused when the
 * token is missing / forged / expired, the card is gone or ended, the card moved
 * workspace, or the card changed owner since the token was minted (a session
 * minted for one person never reaches another person's connection).
 */
export function resolveBrokerCard(
  headers: Record<string, string | string[] | undefined>,
  db: Database.Database = getDb(),
): { ok: true; card: BrokerCard } | BrokerRefusal {
  let claims: SessionTokenClaims | null = null
  try {
    claims = verifySessionToken(sessionTokenFromHeaders(headers))
  } catch {
    claims = null
  }
  if (!claims) return refuse(401, 'session_token_invalid', 'A valid X-CC-Session-Token is required.')
  let row: (Objective & { deleted_at?: string | null }) | undefined
  try {
    row = db.prepare('SELECT * FROM objectives WHERE id = ?').get(claims.objectiveId) as typeof row
  } catch {
    row = undefined
  }
  if (!row || row.deleted_at) return refuse(403, 'card_gone', 'This card no longer exists.')
  if (row.status === 'done' || row.status === 'cancelled') return refuse(403, 'card_ended', 'This card has ended; its session token no longer works.')
  const workspace = resolveWriteWorkspace(row.workspace)
  if (workspace !== claims.workspace) return refuse(403, 'workspace_changed', 'This card moved workspace since the session started.')
  const ownerUserId = resolveActingUserId(row)
  if ((claims.actingUserId ?? null) !== (ownerUserId ?? null)) {
    return refuse(403, 'owner_changed', 'This card changed owner since the session started; restart the session.')
  }
  return { ok: true, card: { objective: row, claims, ownerUserId, workspace } }
}

// ── GitHub ──────────────────────────────────────────────────────────────────

const SEGMENT = /^[A-Za-z0-9_.-]{1,100}$/

/**
 * `owner/repo` (lower-case) from anything a caller may hand over: `owner/repo`,
 * `owner/repo.git`, a git credential `path` (`Owner/Repo.git/info/lfs`), an
 * https or ssh GitHub URL. Null for anything else, including `..` segments.
 */
export function normalizeGithubRepo(input: string | null | undefined): string | null {
  let s = String(input ?? '').trim()
  if (!s) return null
  s = s.replace(/^git@github\.com:/i, '')
  s = s.replace(/^(?:https?|ssh|git):\/\/(?:[^@/]+@)?github\.com(?::\d+)?\//i, '')
  s = s.replace(/^github\.com\//i, '')
  s = s.replace(/^\/+/, '')
  const parts = s.split('/').filter(Boolean)
  if (parts.length < 2) return null
  const owner = parts[0]
  const repo = parts[1].replace(/\.git$/i, '')
  if (!SEGMENT.test(owner) || !SEGMENT.test(repo)) return null
  if (owner === '.' || owner === '..' || repo === '.' || repo === '..' || !repo) return null
  return `${owner}/${repo}`.toLowerCase()
}

/**
 * The repos a card's session may get a GitHub credential for: every repo linked
 * to the card's OWN workspace (Settings → Workspaces → repos). Deliberately not
 * widened by the card's free-text `project`, which would let a card name a repo
 * linked only to another workspace.
 */
export function allowedGithubRepos(
  objective: Pick<Objective, 'project' | 'workspace'>,
  db: Database.Database = getDb(),
): Set<string> {
  const out = new Set<string>()
  const add = (g: string | null | undefined) => {
    const n = normalizeGithubRepo(g)
    if (n) out.add(n)
  }
  try {
    const ws = resolveWriteWorkspace(objective.workspace)
    const rows = db
      .prepare(`SELECT github FROM workspace_repos WHERE workspace = ? AND github IS NOT NULL AND github != ''`)
      .all(ws) as { github: string }[]
    for (const r of rows) add(r.github)
  } catch {
    /* no table / no rows: nothing linked */
  }
  return out
}

export type GithubCredential =
  | { ok: true; token: string; repo: string; source: 'secret' | 'connection' }
  | BrokerRefusal

/**
 * The GitHub credential for one repo, for one live card. Precedence matches the
 * old spawn env: a `GH_TOKEN` / `GITHUB_TOKEN` row in Settings → Secrets that this
 * card may hold overrides the owner's connection. SERVER-ONLY result.
 */
export function brokerGithubCredential(
  card: BrokerCard,
  repoInput: string | null | undefined,
  db: Database.Database = getDb(),
): GithubCredential {
  return githubCredentialForCard(card.objective, card.ownerUserId, repoInput, db)
}

/**
 * The same resolution for a card the SERVER is working on with no session
 * (the delivery loop, obj 902620): exactly the credential the card's own
 * worker gets for `repo`, under the same checks. SERVER-ONLY result.
 */
export function githubCredentialForCard(
  objective: Objective,
  ownerUserId: number | null,
  repoInput: string | null | undefined,
  db: Database.Database = getDb(),
): GithubCredential {
  const repo = normalizeGithubRepo(repoInput)
  if (!repo) return refuse(400, 'repo_required', 'Name the GitHub repository as owner/repo.')
  if (!allowedGithubRepos(objective, db).has(repo)) {
    return refuse(
      403,
      'repo_out_of_scope',
      `${repo} is not linked to this card's workspace (${resolveWriteWorkspace(objective.workspace)}). Link it in Settings → Workspaces → repos.`,
    )
  }

  // Settings → Secrets override, filtered exactly as the spawn env would be.
  try {
    const filter = sessionSecretKeyFilter(objective, ownerUserId)
    const store = resolveSecrets({
      workspace: objective.workspace,
      userId: ownerUserId,
      audit: true,
      actorUserId: null,
      keyFilter: k => (k === 'GH_TOKEN' || k === 'GITHUB_TOKEN') && (filter ? filter(k) : true),
    })
    const t = store.GH_TOKEN || store.GITHUB_TOKEN
    if (t) return { ok: true, token: t, repo, source: 'secret' }
  } catch {
    /* fall through to the connection */
  }

  const actor = spawnActor(objective, ownerUserId)
  const decision = checkConnectorCredential({
    connectorId: GITHUB_CONNECTOR,
    ownerUserId,
    actor,
    use: { agent: objective.agent_context, workspace: objective.workspace },
    delegated: isDelegatedCard(objective),
    botScope: safeBotScope(objective),
  })
  if (!decision.allowed) return refuse(403, `github_${decision.reason}`, githubRefusalText(decision.reason, decision.detail))
  let token: string | null = null
  try {
    token = ownerUserId != null ? getDecryptedForUser(ownerUserId, actor) : null
  } catch {
    token = null
  }
  if (!token) return refuse(404, 'github_not_connected', "The card owner's GitHub connection is not set up or could not be read (Settings → Connectors → GitHub).")
  return { ok: true, token, repo, source: 'connection' }
}

/**
 * Names the rule that refused (obj 902823): the bot's own list, the owner's
 * Who can use it rule, a key, or delegated work. An unlinked repo is refused
 * earlier as `repo_out_of_scope`.
 */
function githubRefusalText(reason: ConnectorDenyReason, detail = ''): string {
  const where =
    reason === 'bot_scope'
      ? "An admin changes a bot's connector list on the bot's settings page; the owner's Who can use it rule cannot widen it."
      : 'The card owner controls this in Settings → Connectors → GitHub → Who can use it.'
  return `GitHub is not available to this card (${reason}${detail ? `: ${detail}` : ''}). ${where}`
}

/** Parse a git credential-helper request (`key=value` lines). */
export function parseGitCredentialRequest(text: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const line of String(text).split(/\r?\n/)) {
    const i = line.indexOf('=')
    if (i <= 0) continue
    out[line.slice(0, i).trim()] = line.slice(i + 1).trim()
  }
  return out
}

// ── Google Workspace ────────────────────────────────────────────────────────

export type GoogleAccess =
  | {
      ok: true
      mode: GoogleMode
      /** obj 902662: services the owner opened READ-ONLY to this drafts-only bot (empty otherwise). */
      readAreas: string[]
      email: string
      /** Space-separated scopes the owner granted (from the masked summary; no token). */
      scopes: string
      connectors: GoogleConnectors
      /** The card + owner, for tools that call Google directly and for access-request records. */
      card?: BrokerCard
    }
  | BrokerRefusal

/** The card's Google connector mode. A scoped bot keeps its pack's mode; every other card is read_and_drafts. */
export function googleModeFor(objective: Objective): GoogleMode {
  return safeBotScope(objective)?.google ?? 'read_and_drafts'
}

/**
 * The mode the broker ENFORCES for a card, given the owner's connected address
 * (obj 902821): `search_and_read_only` when a search-read grant names this
 * bot, this workspace and exactly this mailbox; otherwise the pack's mode.
 */
export function effectiveGoogleMode(objective: Objective, email: string | null | undefined): GoogleMode {
  const base = googleModeFor(objective)
  if (base !== 'drafts_only') return base
  try {
    return searchReadModeApplies(getDb(), safeBotScope(objective), resolveWriteWorkspace(objective.workspace), email) ? 'search_and_read_only' : base
  } catch {
    return base
  }
}

/** obj 902662: services the card owner allowed this drafts-only bot to READ, in this workspace. */
export function googleReadAreasFor(objective: Objective, ownerUserId: number | null = resolveActingUserId(objective)): string[] {
  if (googleModeFor(objective) !== 'drafts_only') return []
  try {
    return botGoogleReadAreas(getDb(), safeBotScope(objective), objective.workspace, ownerUserId)
  } catch {
    return []
  }
}

/**
 * Google for one live card: the owner's connection, gated by the same connector
 * rules as the spawn env (re-checked and audited now), with the card's mode.
 */
export function brokerGoogle(card: BrokerCard): GoogleAccess {
  // A read-only session token (the AI reviewer, obj 901525) writes nothing,
  // Gmail drafts included: it gets no Google tools at all.
  const { objective, ownerUserId } = card
  if (card.claims.readOnly) return refuse(403, 'google_read_only_session', 'This is a read-only (reviewer) session; it gets no Google tools.')
  if (ownerUserId == null) return refuse(403, 'google_no_owner', 'This card has no owner, so no Google account applies.')
  const actor = spawnActor(objective, ownerUserId)
  const decision = checkConnectorCredential({
    connectorId: GOOGLE_CONNECTOR,
    ownerUserId,
    actor,
    use: { agent: objective.agent_context, workspace: objective.workspace },
    delegated: isDelegatedCard(objective),
    botScope: safeBotScope(objective),
  })
  if (!decision.allowed) {
    return refuse(403, `google_${decision.reason}`, `Google Workspace is not available to this card (${decision.reason}).`)
  }
  let summary: ReturnType<typeof getGoogleSummary> = null
  try {
    summary = getGoogleSummary(ownerUserId)
  } catch {
    summary = null
  }
  const email = summary?.google_email ?? ''
  if (!email) return refuse(404, 'google_not_connected', 'The card owner has not connected Google (Settings → Account → Google Workspace).')
  let clientOk = false
  try {
    clientOk = getGoogleOAuthClientById(summary?.client_id ?? '') !== null
  } catch {
    clientOk = false
  }
  if (!clientOk) {
    return refuse(409, 'google_client_unknown', "The card owner's Google connection was made with a sign-in app this server no longer has; they need to connect Google again.")
  }
  const connectors = googleConnectorsFor({
    userId: ownerUserId,
    agent: objective.agent_context || 'general',
    workspace: objective.workspace,
    actor,
  })
  const mode = effectiveGoogleMode(objective, email)
  // search_and_read_only is exactly its own tool list: the read toggle (obj 902662) adds nothing to it.
  const readAreas = mode === 'search_and_read_only' ? [] : googleReadAreasFor(objective, ownerUserId)
  return { ok: true, mode, readAreas, email, scopes: summary?.scopes ?? '', connectors, card }
}

/** The broker's tool list: ONE catalogue shared with the prompt and Settings (lib/google-tool-catalog.ts). */
export type GoogleToolDef = CatalogToolDef
export const GOOGLE_TOOLS: readonly GoogleToolDef[] = CATALOG_TOOLS

/** True when the mode permits the tool. Enforced before ANY upstream request. */
export function googleModeAllows(mode: GoogleMode, tool: GoogleToolDef, readAreas: readonly string[] = []): boolean {
  return catalogModeAllows(mode, tool, readAreas)
}

export function googleToolsForMode(mode: GoogleMode, readAreas: readonly string[] = []): GoogleToolDef[] {
  return catalogToolsForMode(mode, readAreas)
}

export class GoogleToolRefusal extends Error {}

/** Starts every refusal made because the card is in `search_and_read_only` mode. */
export const GMAIL_READ_ONLY_CODE = 'GMAIL_READ_ONLY'

/**
 * The owner's grant lacks a scope a tool needs (obj 902591). The message starts
 * with `GOOGLE_PERMISSION_MISSING` and tells the worker the card already shows
 * the owner an "Add Google permission" button, so it reports once and stops.
 */
export class GoogleScopeMissing extends GoogleToolRefusal {
  constructor(readonly tool: string, readonly missing: string[]) {
    const labels = [...new Set(missing.map(scopeLabel))].join(', ')
    super(
      `${GOOGLE_SCOPE_MISSING_CODE}: ${tool} needs Google permission the card owner has not granted yet (${labels}: ${missing.join(' ')}). ` +
        'The card now shows the owner an "Add Google permission" button; tell the user that once and stop this line of work. Do not retry and do not use any other Google login.',
    )
  }
}

/** Scopes a call needs on top of the tool's own: a `folder_id` move needs Drive. */
function extraScopeGroups(tool: GoogleToolDef, args: Record<string, unknown>): string[][] {
  if (tool.needs === 'write' && typeof args.folder_id === 'string' && args.folder_id.trim()) {
    return [[SCOPE.drive, SCOPE.driveFile]]
  }
  return []
}

/**
 * Run one Google tool for a card. Mode and connector availability are checked
 * first; only then does the connector refresh a token and call Google.
 */
export async function callGoogleTool(
  access: Extract<GoogleAccess, { ok: true }>,
  name: string,
  args: Record<string, unknown>,
): Promise<unknown> {
  // obj 902821: a search_and_read_only card may call three read tools and
  // nothing else. Checked by NAME first, before the catalogue lookup, so a
  // send / delete / trash / label / archive / settings / draft call (a real
  // tool or a made-up name) is refused here, with no Google request.
  if (access.mode === 'search_and_read_only' && !SEARCH_READ_ONLY_TOOLS.includes(name)) {
    throw new GoogleToolRefusal(
      `${GMAIL_READ_ONLY_CODE}: ${name || '(no tool)'} is refused. This card's Google mode is search_and_read_only: it may only search and read Gmail (${SEARCH_READ_ONLY_TOOLS.join(', ')}). ` +
        'It cannot send, draft, delete, trash, label or archive mail, change settings, or use any other Google service. Nothing was sent or changed.',
    )
  }
  const tool = findGoogleTool(name)
  if (!tool) throw new GoogleToolRefusal(`Unknown tool: ${name}`)
  if (!googleModeAllows(access.mode, tool, access.readAreas ?? [])) {
    throw new GoogleToolRefusal(
      tool.onlyIn && !tool.onlyIn.includes(access.mode)
        ? `${name} is not allowed: this card's Google mode is ${access.mode}. ${name} exists only for a bot the owner granted read-only Gmail search (mode ${tool.onlyIn.join(', ')}).`
        : `${name} is not allowed: this card's Google mode is ${access.mode} (drafts only: no reading, no file or event changes).`,
    )
  }
  const missing = missingScopesFor({ scopes: [...tool.scopes, ...extraScopeGroups(tool, args)] }, access.scopes)
  if (missing.length) {
    if (access.card) {
      recordGoogleAccessRequest({
        objectiveId: access.card.objective.id,
        ownerUserId: access.card.ownerUserId,
        kind: 'add_permission',
        reason: 'scope_missing',
        missingScopes: missing,
        tool: name,
      })
    }
    throw new GoogleScopeMissing(name, missing)
  }
  if (name === 'gmail_search' || name === 'gmail_read_thread') {
    if (!access.card || access.card.ownerUserId == null) throw new GoogleToolRefusal('This card has no owner, so no Google account applies.')
    const { objective, ownerUserId } = access.card
    const api = googleApiClient({
      userId: ownerUserId,
      agent: objective.agent_context || 'general',
      workspace: objective.workspace,
      actor: spawnActor(objective, ownerUserId),
    })
    try {
      return name === 'gmail_search' ? await gmailSearch(api, args) : await gmailReadThread(api, args)
    } catch (err) {
      if (err instanceof GmailArgError || err instanceof GmailReadOnlyRefusal) throw new GoogleToolRefusal(err.message)
      throw err
    }
  }
  const impl = WORKSPACE_TOOL_IMPLS[name]
  if (impl) {
    if (!access.card || access.card.ownerUserId == null) throw new GoogleToolRefusal('This card has no owner, so no Google account applies.')
    const { objective, ownerUserId } = access.card
    const api = googleApiClient({
      userId: ownerUserId,
      agent: objective.agent_context || 'general',
      workspace: objective.workspace,
      actor: spawnActor(objective, ownerUserId),
    })
    try {
      return await impl(api, args)
    } catch (err) {
      if (err instanceof GoogleArgError) throw new GoogleToolRefusal(err.message)
      throw err
    }
  }
  const str = (k: string) => (typeof args[k] === 'string' ? (args[k] as string).trim() : '')
  const { mail, calendar } = access.connectors
  switch (name) {
    case 'gmail_list_inbox': {
      if (!mail) throw new GoogleToolRefusal('This Google connection was not granted Gmail read access.')
      const n = Number(args.limit)
      const limit = Number.isFinite(n) ? Math.min(50, Math.max(1, Math.floor(n))) : 20
      return { messages: await mail.listInbox(limit, args.unread_only === true) }
    }
    case 'gmail_read_message': {
      if (!mail) throw new GoogleToolRefusal('This Google connection was not granted Gmail read access.')
      const id = str('id')
      if (!id) throw new GoogleToolRefusal('id is required.')
      const m = await mail.read(id)
      if (!m) throw new GoogleToolRefusal('No such message.')
      return m
    }
    case 'gmail_create_draft': {
      if (!mail?.saveDraft) throw new GoogleToolRefusal('This Google connection was not granted Gmail drafts.')
      const to = str('to')
      const subject = str('subject')
      const body = typeof args.body === 'string' ? args.body : ''
      if (!to || !subject || !body) throw new GoogleToolRefusal('to, subject and body are required.')
      const saved = await mail.saveDraft({ to, subject, body, in_reply_to: str('in_reply_to') || null })
      return { saved: true, draft_id: saved.remote_id, note: 'Saved to Gmail Drafts. Nothing was sent.' }
    }
    case 'calendar_list_events': {
      if (!calendar) throw new GoogleToolRefusal('This Google connection was not granted Calendar access.')
      const from = str('from')
      const to = str('to')
      if (!from || !to || Number.isNaN(Date.parse(from)) || Number.isNaN(Date.parse(to))) {
        throw new GoogleToolRefusal('from and to must be ISO date-times.')
      }
      return { events: await calendar.listEvents(from, to) }
    }
  }
  throw new GoogleToolRefusal(`Unknown tool: ${name}`)
}

/**
 * The text a Google tool result reaches the session's model as. Mail and
 * calendar content is written by outsiders, so a read result is sealed in an
 * untrusted frame (and scanned) — boundary 19 in docs/security/untrusted-content.md.
 * A draft confirmation is server-written and stays plain.
 */
export function googleToolResultForSession(card: BrokerCard, toolName: string, out: unknown): string {
  const text = JSON.stringify(out, null, 2)
  const tool = findGoogleTool(toolName)
  if (!tool || tool.needs !== 'read') return text
  return frameAndScan(
    {
      source: tool.area === 'gmail' ? 'email' : tool.area === 'calendar' ? 'calendar' : 'google-drive',
      scope: card.workspace,
      label: toolName,
      text,
    },
    { objectiveId: card.objective.id, workspace: card.workspace, reader: `card:${card.objective.id}` },
  )
}

/**
 * Turn a Google refusal into the card's ONE owner prompt (obj 902591). A
 * reviewer (read-only) session and an ownerless card record nothing: nobody
 * could act on the button. Returns what was recorded.
 */
export function googleRefusalAccessRequest(
  card: BrokerCard,
  refusal: BrokerRefusal,
  tool: string | null,
): { kind: 'connect' | 'access'; reason: GoogleAbsentReason } | null {
  if (card.claims.readOnly || card.ownerUserId == null) return null
  const code = refusal.code.replace(/^google_/, '')
  let reason: GoogleAbsentReason | null = null
  if (code === 'not_connected') reason = 'not_connected'
  else if (code === 'client_unknown') reason = 'client_unknown'
  else if (code === 'token_unreadable') reason = 'token_unreadable'
  else if (code === 'delegated_card') reason = 'delegated_card'
  else if (code === 'bot_scope') reason = 'bot_scope'
  else if (code === 'access_rule' || code === 'key_connector') reason = 'access_rule'
  else if (code === 'cross_user' || code === 'no_grant') reason = 'not_connected'
  if (!reason) return null
  const kind = kindForAbsentReason(reason) === 'access' ? 'access' : 'connect'
  recordGoogleAccessRequest({ objectiveId: card.objective.id, ownerUserId: card.ownerUserId, kind, reason, tool })
  return { kind, reason }
}

// ── Workspace MCP relay ─────────────────────────────────────────────────────

/**
 * The workspace MCP server a card may reach under `slug`: connected, enabled,
 * in the card's workspace, and on a scoped bot's list. Null otherwise — the
 * caller answers 404 so a slug in another workspace is not confirmed to exist.
 */
export function resolveRelayServer(card: BrokerCard, slug: string): McpServerRow | null {
  if (!/^[a-z0-9-]{1,48}$/.test(slug)) return null
  let rows: McpServerRow[] = []
  try {
    rows = listServerRows(card.objective.workspace)
  } catch {
    return null
  }
  const row = rows.find(r => r.slug === slug)
  if (!row || Number(row.enabled) === 0 || row.status !== 'connected') return null
  const scope = safeBotScope(card.objective)
  if (scope && !scope.mcpServers.has(row.slug)) return null
  return row
}
