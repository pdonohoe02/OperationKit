/**
 * Decision tools for the remote MCP server (obj 902336, connector card 2 of 4).
 *
 * A decision is the PERSON's signature: a worker or bot asks, the person picks.
 * These tools let a personal assistant (a Grok Bot, any MCP client) read the
 * person's pending asks and — only when the person explicitly trusted the key
 * with the `board:decide` scope — relay the person's answer.
 *
 * Same rule as every other tool (see agent-mcp.ts header): each tool is a thin
 * adapter over ONE existing REST route, re-issued over loopback with the
 * caller's own key, so the route + agentKeyGuard are the only permission check.
 * `DECISION_TOOL_ROUTES` names those routes as data, so
 * `agent-mcp-decisions.test.ts` can assert each one is registered, on the agent
 * surface with the tool's scope, in the OpenAPI spec, and the only call the
 * tool makes.
 *
 * This file imports only TYPES from agent-mcp.ts (it is spread into MCP_TOOLS
 * there); `ToolError` is loaded lazily at call time so there is no import cycle
 * at module evaluation.
 */
import { clipUnknown } from '@operationkit/shared'
import type { McpTool, RestCall } from './agent-mcp.js'
import { publicCardUrl, resolvePublicBaseUrl } from '../lib/public-url.js'

type Args = Record<string, unknown>
type Method = 'GET' | 'POST'

export const DECISION_TOOL_ROUTES = {
  list_decisions: { method: 'GET', path: '/api/decisions/queue' },
  get_decision: { method: 'GET', path: '/api/decisions/:id' },
  answer_decision: { method: 'POST', path: '/api/decisions/:id/decide' },
} as const satisfies Record<string, { method: Method; path: string }>
export type DecisionToolName = keyof typeof DECISION_TOOL_ROUTES

async function toolError(status: number, message: string): Promise<Error> {
  const { ToolError } = await import('./agent-mcp.js')
  return new ToolError(status, message)
}

async function decisionIdArg(a: Args): Promise<number> {
  const raw = a.id
  const m = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(/^\s*#?(\d{1,12})\s*$/.exec(raw)?.[1]) : NaN
  if (!Number.isSafeInteger(m) || m <= 0) throw await toolError(400, 'id must be a decision id (a positive integer, from list_decisions)')
  return m
}

function decisionRest(rest: RestCall, tool: DecisionToolName, id?: number, query = '', body?: unknown): Promise<any> {
  const r = DECISION_TOOL_ROUTES[tool]
  return rest(r.method, `${r.path.replace(':id', String(id ?? ''))}${query}`, body)
}

function qs(params: Record<string, string | number | undefined>): string {
  const sp = new URLSearchParams()
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== '') sp.set(k, String(v))
  const s = sp.toString()
  return s ? `?${s}` : ''
}

/** Minutes since a SQLite `datetime('now')` (UTC, no zone) or ISO timestamp. */
export function ageMinutes(at: unknown, now = Date.now()): number | null {
  if (typeof at !== 'string' || !at) return null
  const iso = /[zZ]|[+-]\d\d:?\d\d$/.test(at) ? at : `${at.replace(' ', 'T')}Z`
  const t = Date.parse(iso)
  return Number.isFinite(t) ? Math.max(0, Math.round((now - t) / 60_000)) : null
}

const clipMcp = (s: unknown, max: number): unknown =>
  clipUnknown(s, max, { fitWithinMax: false, suffix: n => `… [+${n} chars]` })

/** Options with pros, cons and what happens next — the person's real choices. */
function options(briefing: Record<string, unknown> | undefined): Record<string, unknown>[] {
  const opts = Array.isArray(briefing?.options) ? (briefing!.options as Record<string, unknown>[]) : []
  return opts.map(o => ({ key: o.key, label: o.label, pros: o.pros ?? [], cons: o.cons ?? [], next: o.next ?? null }))
}

function cardRef(card: Record<string, unknown> | null | undefined): Record<string, unknown> | null {
  if (!card || card.id == null) return null
  return { id: card.id, title: card.title, status: card.status, workspace: card.workspace, bot: card.bot ?? null, url: publicCardUrl(Number(card.id)) }
}

function loopRef(loop: Record<string, unknown> | null | undefined): Record<string, unknown> | null {
  if (!loop || loop.id == null) return null
  return { id: loop.id, ref: `L-${loop.id}`, title: loop.title, state: loop.state, workspace: loop.workspace, owner_bot: loop.owner_bot, url: `${resolvePublicBaseUrl()}/loops/${loop.id}` }
}

/** One decision as the model should read it. */
export function slimDecision(d: Record<string, unknown>, extra: { card?: Record<string, unknown> | null; loop?: Record<string, unknown> | null; urgency?: unknown } = {}): Record<string, unknown> {
  const b = (d.briefing ?? {}) as Record<string, unknown>
  const card = extra.card !== undefined ? extra.card : d.objective_id != null ? { id: d.objective_id, url: publicCardUrl(Number(d.objective_id)) } : null
  const loop = extra.loop !== undefined ? extra.loop : d.loop_id != null ? { id: d.loop_id, ref: `L-${d.loop_id}`, url: `${resolvePublicBaseUrl()}/loops/${d.loop_id}` } : null
  const out: Record<string, unknown> = {
    id: d.id,
    state: d.state,
    question: b.question ?? null,
    context: clipMcp(b.context, 1500),
    options: options(b),
    recommended: b.recommended || null,
    recommended_why: clipMcp(b.recommended_why, 500) ?? null,
    workspace: d.workspace,
    raised_by: d.agent_slug ?? null,
    card,
    loop,
    age_min: ageMinutes(d.created_at),
    created_at: d.created_at,
  }
  if (extra.urgency !== undefined) out.urgency = extra.urgency
  if (d.incomplete) out.incomplete = true
  return out
}

const DECISION_ID_SCHEMA = { type: ['integer', 'string'], description: 'Decision id (from list_decisions or get_attention items[].decision_id)' }

export const DECISION_TOOLS: McpTool[] = [
  {
    name: 'list_decisions',
    access: 'read',
    scope: 'board:read',
    description: 'The person\'s pending decisions ("Needs you"): every open ask a worker or bot raised that the person behind this key may answer, most urgent first (work stopped first), then oldest. Each row: decision id, the one question, context, options with pros / cons / what happens next, the recommendation and why, the card or loop it belongs to with its URL, and age_min. Decisions belong to the PERSON: show them the question and options in their own words and let them choose. Never guess an answer or pick the recommendation for them.',
    inputSchema: {
      type: 'object',
      properties: {
        workspace: { type: 'string', description: 'Workspace slug to narrow to (see list_workspaces). A key with a workspace list only ever sees those.' },
      },
    },
    run: async (a, rest) => {
      const workspace = typeof a.workspace === 'string' ? a.workspace.trim() : undefined
      const r = await decisionRest(rest, 'list_decisions', undefined, qs({ workspace }))
      const items = Array.isArray(r?.items) ? (r.items as Record<string, unknown>[]) : []
      return {
        count: items.length,
        decisions: items.map(i => slimDecision((i.decision ?? {}) as Record<string, unknown>, {
          card: cardRef(i.card as Record<string, unknown> | null),
          loop: loopRef(i.loop as Record<string, unknown> | null),
          urgency: i.urgency,
        })),
        note: 'To answer: ask the person, then answer_decision with their choice and a note_for_audit quoting what they said. It needs a key the person granted board:decide.',
      }
    },
  },
  {
    name: 'get_decision',
    access: 'read',
    scope: 'board:read',
    description: 'One decision in full: question, context, options (pros, cons, next), recommendation, its state (open / decided / withdrawn), who answered and what they chose, the outcome (sent to the card, queued, delivered to the bot, …) and the Q&A thread. Read it before relaying an answer.',
    inputSchema: { type: 'object', required: ['id'], properties: { id: DECISION_ID_SCHEMA } },
    run: async (a, rest) => {
      const id = await decisionIdArg(a)
      const r = await decisionRest(rest, 'get_decision', id)
      const d = (r?.decision ?? {}) as Record<string, unknown>
      const thread = Array.isArray(d.thread) ? (d.thread as Record<string, unknown>[]) : []
      return {
        ...slimDecision(d),
        chosen: d.chosen ?? null,
        decided_by: d.decided_by ?? null,
        decided_at: d.decided_at ?? null,
        answer: clipMcp(d.decision_note, 2000) ?? null,
        outcome: d.outcome ?? null,
        outcome_text: d.outcome_text ?? null,
        withdrawn_reason: d.withdrawn_reason ?? null,
        thread: thread.slice(-20).map(m => ({ role: m.role, author: m.author ?? null, body: clipMcp(m.body, 800), at: m.created_at ?? null })),
      }
    },
  },
  {
    name: 'answer_decision',
    access: 'write',
    scope: 'board:decide',
    description: 'Relay the PERSON\'s answer to one of their decisions. Decisions belong to the person: call this only after they told you their choice in this conversation, never to guess, never to take the recommendation on their behalf. Needs a named agent key the person granted board:decide (Settings → You → Agent keys); without it the answer is refused with missing_scope board:decide. choice = an option key (A, B, …), "deny" (no to all), or "own" with their words in answer. note_for_audit is REQUIRED (1-500 characters): quote what the person said that authorises this answer. The answer is recorded as "<person> via key <label>" with your note on the card or loop timeline and in the audit log. When the key\'s person is the owner (an install admin), the card\'s worker receives it under a server stamp as the owner\'s answer to THIS decision only, which a plain send_message can never do: to relay the owner\'s answer to an open decision, always use this tool, not send_message. dry_run: true runs every check and changes nothing. A key can never reopen a finished card.',
    inputSchema: {
      type: 'object',
      required: ['id', 'choice', 'note_for_audit'],
      properties: {
        id: DECISION_ID_SCHEMA,
        choice: { type: 'string', description: 'An option key (A, B, C, D), "deny", or "own" (then answer is required)' },
        answer: { type: 'string', maxLength: 4000, description: 'The person\'s own words: required with choice "own", optional note otherwise' },
        note_for_audit: { type: 'string', minLength: 1, maxLength: 500, description: 'REQUIRED. Quote what the person said that authorises this answer, e.g. \'Operator, 14:02: "go with B, ship it today"\'' },
        source_ref: { type: 'string', maxLength: 300, description: 'Optional: where the person said it, e.g. \'Example Twenty Developer Grok chat, 2:59pm ET\'. Audit only; grants nothing.' },
        owner_bot: { type: 'string', maxLength: 64, description: 'Optional: your exact bot name, recorded as the bot that relayed the answer (default: the key label). Audit only.' },
        dry_run: { type: 'boolean', description: 'Run every check and change nothing (answers allowed: true, or the refusal)' },
      },
    },
    run: async (a, rest) => {
      const id = await decisionIdArg(a)
      const body: Record<string, unknown> = { choice: a.choice, note_for_audit: a.note_for_audit }
      if (typeof a.source_ref === 'string' && a.source_ref.trim()) body.source_ref = a.source_ref
      if (typeof a.owner_bot === 'string' && a.owner_bot.trim()) body.owner_bot = a.owner_bot
      if (typeof a.answer === 'string' && a.answer.trim()) body.answer = a.answer
      if (a.dry_run === true) body.dry_run = true
      const r = await decisionRest(rest, 'answer_decision', id, '', body)
      if (r?.dry_run) {
        return { dry_run: true, allowed: r.allowed === true, would_record: r.would_record, confirmation: `Allowed: decision #${id} would be answered "${(r.would_record as Record<string, unknown> | undefined)?.choice}" as ${(r.would_record as Record<string, unknown> | undefined)?.by}. Nothing was changed.` }
      }
      const d = (r?.decision ?? {}) as Record<string, unknown>
      return {
        confirmation: `Answered decision #${id}: ${r?.outcome_text ?? d.chosen}`,
        id,
        chosen: d.chosen ?? null,
        answered_by: r?.answered_by ?? d.decided_by ?? null,
        outcome: r?.outcome ?? null,
        card: d.objective_id != null ? { id: d.objective_id, url: publicCardUrl(Number(d.objective_id)) } : null,
        loop: d.loop_id != null ? { id: d.loop_id, ref: `L-${d.loop_id}`, url: `${resolvePublicBaseUrl()}/loops/${d.loop_id}` } : null,
      }
    },
  },
]
