/**
 * Shared types, constants, schema helpers and effective-tool resolution for the
 * chat-agent tool family (`services/agent-chat/tools.ts` and siblings).
 */
import type { ChatAgent } from './agent-defs.js'
import type { Connectors } from './connectors.js'
import type { WebToolDeps } from './web-tools.js'
import type { ChatLane } from './threads.js'
import type { DeployStatus } from '../deploy-waiting.js'
import type { FullAccessHost } from './full-access-tools.js'
import type { CardWakeScope } from './card-wake-tools.js'
import type { IncomingImage } from './attachments.js'
import { publicCardUrl } from '../../lib/public-url.js'
import { ALL_TOOLS_GRANT, EXPLICIT_ONLY_TOOLS, KNOWN_TOOL_NAMES, listsAllTools } from './tool-names.js'
import { APP_ROUTES_DEFAULT_BOTS, APP_ROUTES_TOOL } from './app-routes-tool.js'

export interface ToolSpec {
  type: 'function'
  function: { name: string; description: string; parameters: Record<string, unknown> }
}

export interface ToolContext {
  userId: number
  username: string
  /**
   * The chat's workspace: where create_objective / file_answer write and whose
   * secrets and MCP servers the bot may use. Always one the bot is granted
   * (obj 900797); '' when the person and the bot share no workspace, and then
   * every workspace-bound tool refuses.
   */
  workspace: string
  agent: ChatAgent
  kbRoot: string
  connectors: Connectors
  now?: () => Date
  /** web_search / web_fetch plumbing (obj 900671): tests inject fetches; the engine passes the turn's abort signal. */
  web?: WebToolDeps
  /** The chat lane this turn runs in (obj 900859): where a bot message's reply is posted back. */
  lane?: ChatLane
  /**
   * Set when this turn is a bot-to-bot WAKE (bot-wake.ts): the conversation that
   * woke the bot and how deep the chain already is. Narrows the bot-message tools
   * to that conversation's ONE workspace.
   */
  botWake?: { conversationId: number; depth: number }
  /** obj 900972: how a Full access tool starts or messages a card. Tests pass a stub; the host default uses the internal routes. */
  fullAccessHost?: FullAccessHost
  /** obj 901389: reads the "merged, waiting for deploy" picture for `release_status`; tests pass a stub. */
  deployStatusReader?: () => DeployStatus
  /**
   * obj 901328: set when this turn is a needs_agent CARD WAKE (card-wakes.ts).
   * With `toolScope: 'chat'` (obj 901394, the default) the turn has the own-card
   * tools plus this bot's normal chat tools, with the permissions of a normal chat
   * turn for this person and no more. Otherwise it has ONLY the own-card tools
   * (card-wake-tools.ts) and runChatTool refuses every other tool name.
   */
  cardWake?: CardWakeScope
  /**
   * obj 901393: the ids of the person's messages THIS turn delivers (the typed
   * message plus any queued ones). Set by runTurn only — a wake turn has none.
   * The chat deploy tool requires the owner's ask to be one of these, so a
   * say-so never carries over to a later turn.
   */
  turnMessageIds?: number[]
  /**
   * obj 901392: set when this turn was started by one of the bot's own
   * follow-ups (followup-wake.ts) rather than a typed message. It changes NO
   * permission: the turn is an ordinary chat turn. It only carries the chain
   * length, so schedule_followup can stop a runaway chain. `personSpoke` =
   * a queued message from the person was delivered in this same turn.
   */
  followup?: { id: number; hop: number; personSpoke: boolean }
  /**
   * obj 901424: this turn's message came from the person's signed-in browser
   * (cookie session), not an API key / bearer token / queued drain. Required by
   * the operator tools (dev-ops-tools.ts).
   */
  browserSession?: boolean
  /**
   * obj 901870: this turn delivers a DICTATED message (`meta.input = 'voice'`).
   * runChatTool refuses the hard-stop tools (lib/voice-input.ts) for it.
   */
  voiceTurn?: boolean
}

/** What the chat UI shows for a tool call (drafts get buttons, cards get a status chip). */
export interface ToolOutcome {
  /** Fed back to the model. */
  result: unknown
  /** One plain-language line for the person. */
  summary: string
  draft_id?: number
  objective_id?: number
  /** A bot-to-bot conversation this call started or used (obj 900859) — the chat shows an "Open thread" link. */
  bot_conversation_id?: number
  /** obj 901059: a decision this call raised — the chat renders its briefing, Q&A thread and Approve/Deny. */
  decision_id?: number
  /** obj 901392: a follow-up this call scheduled or cancelled — the chat renders its live state and a Cancel control. */
  followup_id?: number
  /** obj 901764: a breakdown this call proposed — the chat renders it, editable, with Approve and start. */
  outcome_proposal_id?: number
  /** obj 902671: an existing breakdown this call revised in place — the chat updates that card, it never adds a second one. */
  outcome_proposal_revised_id?: number
  /** obj 902599: a branding preview this call made (or applied) — the chat renders it with swatches, logos and Apply. */
  branding_proposal_id?: string
  /** obj 902617: a request_secret form this call opened — the chat renders the masked form. */
  secret_request_id?: number
  /** obj 901028: an image this tool call attaches to the reply — rendered inline, same as a pasted screenshot. */
  images?: IncomingImage[]
}

export class ToolUseError extends Error {}

export const LIST_DEFAULT = 25
export const LIST_MAX = 100
/** The real card status columns list_objectives can filter to. */
export const BOARD_STATUSES = ['planning', 'queue', 'working', 'ai_review', 'review', 'done', 'cancelled'] as const
/** Not a status: list_objectives' `status: "blocked"` filter = an open card with a blocker raised. */
export const BLOCKED_FILTER = 'blocked'
/** Every value list_objectives' `status` accepts. */
export const LIST_STATUS_FILTERS = [...BOARD_STATUSES, BLOCKED_FILTER] as const
/** The live pipeline: everything but the two terminal columns. */
export const OPEN_STATUSES = ['planning', 'queue', 'working', 'ai_review', 'review']

/** One read_file page. A longer file is read page by page (text-page.ts). */
export const MAX_READ_CHARS = 20_000

export function obj(props: Record<string, unknown>, required: string[] = []): Record<string, unknown> {
  return { type: 'object', properties: props, required, additionalProperties: false }
}

export function fn(name: string, description: string, parameters: Record<string, unknown>): ToolSpec {
  return { type: 'function', function: { name, description, parameters } }
}

export function reqStr(args: Record<string, unknown>, key: string, required = false): string {
  const v = args[key]
  if (typeof v === 'string' && v.trim()) return v
  if (required) throw new ToolUseError(`"${key}" is required.`)
  return ''
}

export function cardUrl(id: number): string {
  return publicCardUrl(id)
}

/** What a workspace-bound tool says when the bot and the person share no workspace. */
export function noWorkspaceMessage(ctx: Pick<ToolContext, 'agent'>): string {
  return `${ctx.agent.name} has no workspace it may work in with you. An admin grants workspaces to this bot on its settings panel (Workspace access).`
}

/**
 * Read-only board tools an agent gets because it already lists a board read
 * (obj 900623). board_briefing reads under exactly the same visibility rule as
 * list_objectives, so an agent file written before it existed (the trial Chief
 * of Staff lists get_objective/list_objectives) gets it without an edit.
 * Write tools are never implied.
 */
const IMPLIED_TOOLS: Record<string, string[]> = {
  list_objectives: ['board_briefing'],
  get_objective: ['board_briefing'],
  // obj 901059 / 901392 / 901764 / 902221: a bot that can file cards can also
  // raise decisions, schedule follow-ups, propose outcomes and track loops.
  create_objective: ['raise_decision', 'followups', 'propose_outcome', 'loops'],
  // obj 901767: a bot that reads the knowledge base can report a defect it finds.
  search: ['flag_knowledge'],
  read_file: ['flag_knowledge'],
}

/**
 * Every agent-file tool name this agent may use: what its file (or its bot-page
 * settings) lists, plus implied reads. `all` / `*` (obj 900671) = every tool
 * this release knows, so an "all tools" bot gains new tools without an edit.
 */
export function effectiveTools(agent: Pick<ChatAgent, 'tools'> & { slug?: string }): string[] {
  // obj 900749: "all" never includes an explicit-only tool (secret use) — it must be named too.
  if (listsAllTools(agent.tools)) return [...ALL_TOOLS_GRANT, ...agent.tools.filter(t => EXPLICIT_ONLY_TOOLS.has(t))]
  const out = new Set(agent.tools.filter(t => KNOWN_TOOL_NAMES.has(t)))
  for (const t of agent.tools) for (const extra of IMPLIED_TOOLS[t] ?? []) out.add(extra)
  // obj 901493: the setup bot always has the app map, whatever its file or bot page lists.
  if (agent.slug && APP_ROUTES_DEFAULT_BOTS.includes(agent.slug)) out.add(APP_ROUTES_TOOL)
  return [...out]
}

/** Does this agent have one agent-file tool (e.g. 'mcp', 'web_search')? */
export function agentHasTool(agent: Pick<ChatAgent, 'tools'> & { slug?: string }, tool: string): boolean {
  return effectiveTools(agent).includes(tool)
}
