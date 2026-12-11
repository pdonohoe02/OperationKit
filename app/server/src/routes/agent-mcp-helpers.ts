/**
 * Shared types, argument parsers, schemas and REST helpers for the MCP route
 * family (`routes/agent-mcp*.ts`).
 */
import { endReasonView } from '../services/session-end-reason.js'
import { clipUnknown } from '@operationkit/shared'
import type { AgentScope } from '@operationkit/shared'
import { publicCardUrl, resolvePublicBaseUrl } from '../lib/public-url.js'
import { frameMemoryResult } from '../services/memory-log/search.js'

/** Inline-content caps so a single tool call stays within a sane token budget. */
export const MAX_TEXT_CHARS = 20_000
export const MAX_BINARY_INLINE_BYTES = 300_000

/** The broker routes the two secret-use tools wrap (obj 900749). Agent surface, scope secrets:use. */
export const SECRETS_BROKER_ROUTES = { list: '/api/secrets-broker/list', http: '/api/secrets-broker/http' } as const

export class ToolError extends Error {
  constructor(public status: number, message: string, public missingScope?: string | null, public body?: any) { super(message) }
}

export type Args = Record<string, unknown>
export type Method = 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE'
export type RestCall = (
  method: Method,
  path: string,
  body?: unknown,
  extraHeaders?: Record<string, string>,
  opts?: { raw?: boolean },
) => Promise<any>

export interface McpTool {
  name: string
  access: 'read' | 'write'
  /**
   * The scope the tool's PRIMARY route needs. Used only to hide tools a named
   * key could never use from tools/list — the guard on the forwarded REST call
   * stays the authority (update_status → done still needs board:done there).
   * null = identity only (always listed).
   */
  scope: AgentScope | null
  /** Alias of another (canonical) tool, kept so older connectors keep working. */
  aliasOf?: string
  description: string
  inputSchema: Record<string, unknown>
  run: (args: Args, rest: RestCall) => Promise<unknown>
}

export const clipMcp = (s: unknown, max: number): unknown =>
  clipUnknown(s, max, { fitWithinMax: false, suffix: n => `… [+${n} chars]` })

export function pick<T extends Record<string, unknown>>(row: T, keys: readonly string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const k of keys) if (row[k] !== undefined) out[k] = row[k]
  return out
}

/**
 * Fields that survive `compact()` even when null (obj 900309).
 *
 * `compact` drops null/empty values to keep a tool result small, which is right for
 * optional prose but WRONG for a field a bot must verify it set. With owner_bot
 * dropped on null, "I set the owner and the server accepted it" and "this build has
 * no owner_bot at all" produced byte-identical results — so a bot could neither
 * confirm a successful claim nor detect an unowned card, and the only way to tell
 * was to ask a human to read the board. The owner is a routing decision; it is
 * echoed explicitly, always, including as an explicit `null` meaning "unowned".
 */
// obj 900372: last_activity_at is echoed as an explicit null too — "never active" must
// be distinguishable from "this build does not report activity".
const ALWAYS_ECHO = new Set(['owner_bot', 'last_activity_at'])

export function compact(row: Record<string, unknown>, max = 4000): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(row)) {
    if ((v === null || v === undefined || v === '') && !ALWAYS_ECHO.has(k)) continue
    if (ALWAYS_ECHO.has(k) && (v === null || v === undefined || v === '')) {
      out[k] = null
      continue
    }
    out[k] = typeof v === 'string' ? clipMcp(v, max) : v
  }
  return out
}

export function idArg(args: Args): number {
  const id = Number(args.id)
  if (!Number.isInteger(id) || id <= 0) throw new ToolError(400, 'id must be a positive integer')
  return id
}

export function strArg(args: Args, key: string, required = false): string | undefined {
  const v = args[key]
  if (v === undefined || v === null || v === '') {
    if (required) throw new ToolError(400, `${key} is required`)
    return undefined
  }
  if (typeof v !== 'string') throw new ToolError(400, `${key} must be a string`)
  return v
}

export function intArg(args: Args, key: string, required = false): number | undefined {
  const v = args[key]
  if (v === undefined || v === null || v === '') {
    if (required) throw new ToolError(400, `${key} is required`)
    return undefined
  }
  const n = Number(v)
  if (!Number.isInteger(n) || n <= 0) throw new ToolError(400, `${key} must be a positive integer`)
  return n
}

export function objArg(args: Args, key: string, required = false): Record<string, unknown> | undefined {
  const v = args[key]
  if (v === undefined || v === null) {
    if (required) throw new ToolError(400, `${key} is required`)
    return undefined
  }
  if (typeof v !== 'object' || Array.isArray(v)) throw new ToolError(400, `${key} must be a JSON object`)
  return v as Record<string, unknown>
}

export function limitArg(args: Args, def: number, max: number, key = 'limit'): number {
  const n = Number(args[key])
  return Number.isInteger(n) && n > 0 ? Math.min(n, max) : def
}

export function qs(params: Record<string, string | number | undefined>): string {
  const sp = new URLSearchParams()
  for (const [k, v] of Object.entries(params)) if (v !== undefined) sp.set(k, String(v))
  const s = sp.toString()
  return s ? `?${s}` : ''
}

/** Public board URL for a card — the install's real host (lib/public-url.ts). */
export function cardUrl(id: number): string {
  return publicCardUrl(id)
}

/** Base URL of the web app (Jobs → Workflows deep link). */
export function appUrl(p: string): string {
  return `${resolvePublicBaseUrl()}${p}`
}

/** The short, quotable receipt every write tool returns. */
export function receipt(confirmation: string, card: Record<string, unknown>, extra: Record<string, unknown> = {}): Record<string, unknown> {
  const id = Number(card.id)
  return compact({
    confirmation,
    id,
    url: cardUrl(id),
    ...pick(card, ['title', 'status', 'workspace']),
    ...extra,
  }, 600)
}

// obj 900372: last_activity_at + stalled ride on every slim row so a bot sees a silent
// working card in ONE list_objectives read (no per-card get_progress fan-out).
export const CARD_ROW = ['id', 'title', 'status', 'type', 'workspace', 'project', 'agent_context', 'parent_id', 'has_blockers', 'ai_review_verdict', 'pr_url', 'owner_bot', 'updated_at', 'last_activity_at', 'stalled', 'stall_reason'] as const
export const slimCard = (r: Record<string, unknown>) => compact(pick(r, CARD_ROW), 300)

export const STATUSES = ['planning', 'queue', 'working', 'ai_review', 'review', 'done', 'cancelled'] as const
export const ID_SCHEMA = { type: 'integer', description: 'Objective (card) id' }
/**
 * obj 900270: optional owning Grok bot. Explicit only — never taken from the key.
 * obj 900293: the wording is the contract every install's bots learn from
 * tools/list, so it says exactly what to put there and what null means.
 */
export const OWNER_BOT_DESCRIPTION =
  'Optional. Set to your own exact Grok bot name (e.g. "Grok: Research") when the card is yours, or to the exact name of the bot you are filing for. ' +
  'null (or omitted on create) = unowned: unowned needs fall back to the General. ' +
  'All bots share one connection, so this is never inferred from your key — set it explicitly. ' +
  'When the card needs an agent, the one shared needs_agent webhook wakes the General with this value and CoS forwards the wake to that bot. ' +
  'On update: omit = unchanged, null or "" = clear. Trimmed, max 64 chars, letters/digits/single spaces and _ . : @ - only.'
export const OWNER_BOT_SCHEMA = {
  type: ['string', 'null'],
  maxLength: 64,
  description: OWNER_BOT_DESCRIPTION,
}
export const WS_FILTER = { type: 'string', description: 'Workspace slug to narrow to (see list_workspaces)' }

export function isTextMime(mime: string | undefined): boolean {
  if (!mime) return false
  if (mime.startsWith('text/')) return true
  return ['application/json', 'application/xml', 'application/yaml', 'application/x-yaml'].includes(mime)
}

export const getCard = async (a: Args, rest: RestCall) => {
  const row = await rest('GET', `/api/objectives/${idArg(a)}`)
  // obj 902605: why the last run stopped early, as one field (null when it did not).
  return { ...compact(row), url: cardUrl(Number(row.id)), end_reason: endReasonView(row ?? {}) }
}

export const searchCards = async (a: Args, rest: RestCall) => {
  const r = await rest('GET', `/api/objectives/search${qs({ q: strArg(a, 'q', true), workspace: strArg(a, 'workspace'), limit: limitArg(a, 10, 100) })}`)
  return { results: (r.results ?? []).map((x: Record<string, unknown>) => compact(x, 400)) }
}

export const SEARCH_CARDS_SCHEMA = {
  type: 'object',
  required: ['q'],
  properties: {
    q: { type: 'string' },
    workspace: { type: 'string' },
    limit: { type: 'integer', minimum: 1, maximum: 100, description: 'Default 10' },
  },
}

/** PATCH status, with ONE retry on a 5xx (the transient spawn failure bots used to hand-retry). */
export async function patchStatus(
  rest: RestCall,
  id: number,
  status: string,
  extra: { override_reason?: string } = {},
): Promise<{ row: Record<string, unknown>; retried: boolean }> {
  // obj 901230: override_reason rides on the same PATCH body the REST route reads
  // (obj 900952). It is sent only when given, so every other move is unchanged.
  const body = { status, ...(extra.override_reason !== undefined ? { override_reason: extra.override_reason } : {}) }
  try {
    return { row: await rest('PATCH', `/api/objectives/${id}/status`, body), retried: false }
  } catch (err) {
    if (!(err instanceof ToolError) || err.status < 500) throw err
    // The first attempt may have landed before it errored — never double-start.
    const now = await rest('GET', `/api/objectives/${id}`)
    if (now?.status === status) return { row: now, retried: false }
    return { row: await rest('PATCH', `/api/objectives/${id}/status`, body), retried: true }
  }
}

/** A memory result for the model: one untrusted frame (boundary 20) plus the workspace it came from. */
export function memoryFramed(r: unknown, label: string): Record<string, unknown> {
  const workspace = r && typeof r === 'object' && typeof (r as { workspace?: unknown }).workspace === 'string' ? (r as { workspace: string }).workspace : ''
  return { workspace, untrusted: true, result: frameMemoryResult(workspace, label, r, { reader: 'mcp' }) }
}
