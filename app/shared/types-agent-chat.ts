/**
 * Shared wire types for /api/agent-chat (obj 719987).
 *
 * Extracted from client components/agent-chat/types.ts and server agent-chat
 * services/routes (F26) so client and server share a single wire contract.
 * Re-exported from `@operationkit/shared` (types.ts).
 */
import type { ToolCatalogEntry } from './bot-tools.js'
import type { BotFullAccessSummary } from './full-access.js'
import type { ModelRow, ObjectiveStatus } from './types-core.js'

export const CHAT_PROVIDERS = ['claude', 'anthropic', 'openai', 'xai', 'gemini', 'openai-compatible', 'demo'] as const
export type ChatProviderId = (typeof CHAT_PROVIDERS)[number]
export type ProviderId = ChatProviderId

/** Named colours → the agent-* design tokens on the client. */
export const AGENT_COLOURS = ['blue', 'pink', 'green', 'amber', 'grey'] as const
export type AgentColour = (typeof AGENT_COLOURS)[number]

export type AgentSource = 'file' | 'demo' | 'builtin'

export interface AgentLoadProblem {
  slug: string
  file: string
  errors: string[]
  status?: 'needs_fixing'
  /**
   * Set when this is a broken INSTALL file whose slug also ships with the app
   * (obj 900954). The shipped bot is held back rather than quietly taking the
   * broken file's place, so the bot is missing until the file is fixed.
   */
  withheld?: 'builtin' | 'demo'
}

/**
 * A bot's workspace access (obj 900797). 'unrestricted' = a bot that predates
 * access lists and nobody has restricted yet (today's behaviour). 'restricted'
 * = exactly `workspaces`; an empty list means no workspace at all.
 */
export type BotAccessMode = 'restricted' | 'unrestricted'

export interface BotWorkspaceGrant {
  workspace: string
  granted_by: string | null
  granted_at: string
}

export interface BotWorkspaceAccessInfo {
  slug: string
  mode: BotAccessMode
  /** False = no decision yet: a bot added after access lists shipped (no workspace). */
  configured: boolean
  workspaces: string[]
  grants: BotWorkspaceGrant[]
  updated_by: string | null
  updated_at: string | null
}
export type BotWorkspaceAccess = BotWorkspaceAccessInfo

export interface BotWorkspaceAccessResponse {
  access: BotWorkspaceAccessInfo
  /** Admin only: every workspace on the install. */
  workspace_options?: { slug: string; name: string }[]
  /** After a revoke: High Agency was woken in that workspace and is now off. */
  high_agency_switched_off?: boolean
  /** After a revoke (obj 900972): the workspaces where Full access ended with it. */
  full_access_switched_off?: string[]
}

export type AboutFieldSource = 'file' | 'generated'

/**
 * A bot's About (obj 900747). Text the bot's file sets wins per field; the rest
 * is generated from its instructions, tools and reach and refreshed whenever the
 * bot is created or changed.
 */
export interface BotAbout {
  description: string
  how_to_use: string
  example_prompts: string[]
  sources: { description: AboutFieldSource; how_to_use: AboutFieldSource; example_prompts: AboutFieldSource }
  /** Which generator wrote the generated fields; null when the file supplied all three. */
  generated_by: 'model' | 'rules' | null
  /** When the model text was written (null for rules text, which is computed on read). */
  generated_at: string | null
  /** A fresh model-written About is on its way. */
  pending: boolean
}

/** What the agent file itself says, before any admin bot-page override (obj 900671). */
export interface BotFileDefaults {
  provider: ProviderId | null
  model: string | null
  tools: string[]
}

/** An admin's bot-page overrides (obj 900671). null fields = the agent file's value. */
export interface BotConfigInfo {
  /** obj 900798: an admin's display name; null = the file's name. Older servers omit it. */
  name?: string | null
  provider: ProviderId | null
  model: string | null
  tools: string[] | null
  all_tools: boolean
  updated_by: string | null
  updated_at: string | null
}

/** Body of PUT /agent-chat/agents/:slug/config (obj 900671). */
export interface BotConfigPatch {
  /** obj 900798: rename for everyone (admin); null / "" = back to the file's name. */
  name?: string | null
  provider?: ProviderId | null
  model?: string | null
  tools?: string[] | null
  all_tools?: boolean
}

export interface ChatAgentInfo {
  slug: string
  name: string
  /** The agent file's own name; differs from `name` once an admin renamed the bot (obj 900798). Older servers omit it. */
  file_name?: string
  description: string
  avatar: string
  colour: AgentColour
  knowledge_folders: string[]
  tools: string[]
  model: string | null
  provider: ProviderId | null
  version: string | null
  author: string | null
  /** "How to use" text for the info panel (obj 900672). Older servers omit it. */
  how_to_use?: string
  /** Example prompts for the info panel and an empty conversation (obj 900672). */
  example_prompts?: string[]
  source: AgentSource
  answered_by: { id: ProviderId; model: string | null }
  /** obj 900671 — optional so an older server's answer still renders. */
  all_tools?: boolean
  effective_tools?: string[]
  file_defaults?: BotFileDefaults
  config?: BotConfigInfo | null
  /** obj 900747 — the About the "i" panel shows, resolved server-side. Older servers omit it. */
  about?: BotAbout
  /** GET /agents/:slug only: the bot's instructions (system prompt), shown read-only. */
  system_prompt?: string
  /** GET /agents/:slug only: the same instructions with secret-shaped values masked, for display. */
  instructions?: string
  /** obj 900748 — High Agency summary for the list (level since obj 900794). Older servers omit it. */
  high_agency?: { enabled: boolean; level?: number }
  /**
   * obj 900797 — where this global bot may work. `workspaces` lists only the
   * ones the viewer belongs to; `count` is the full number. Older servers omit it.
   */
  workspace_access?: { mode: BotAccessMode; workspaces: string[]; count: number }
  /**
   * obj 900972 — the workspaces where this bot has Full access right now (only
   * the ones the viewer belongs to), for the sidebar and bot-page badge. Older servers omit it.
   */
  full_access?: BotFullAccessSummary
}

export interface AgentsResponse {
  agents: ChatAgentInfo[]
  demo: boolean
  providers: Record<ProviderId, boolean>
  default_provider: string | null
  /**
   * Admins only: bot files that failed to load, so the bot is not in `agents`.
   * `withheld` (obj 900954) = the app ships a bot with this slug and it was held
   * back instead of replacing the broken file.
   */
  problems?: AgentLoadProblem[]
  /** obj 900671 */
  tool_catalog?: ToolCatalogEntry[]
  /** obj 900863: the install's enabled model registry (the same rows as GET /api/models), so every bot's
   *  model picker offers the full list in the same format as Settings → Models. */
  models?: ModelRow[]
  model_suggestions?: Partial<Record<ProviderId, string[]>>
  default_models?: Partial<Record<ProviderId, string>>
  web?: { available: boolean; backends: string[] }
}

/** A bot's High Agency setting, as GET/PUT /agent-chat/agents/:slug/high-agency return it (obj 900748). */
export interface HighAgencyInfo<TLevel extends number = number> {
  slug: string
  enabled: boolean
  /** obj 900794: 1 = one wake at night … 10 = every hour. */
  level: TLevel
  runs_per_day: number
  workspace: string | null
  allow_cards: boolean
  allow_workflows: boolean
  run_as_user_id: number | null
  routine_id: number | null
  updated_by: string | null
  updated_at: string | null
  /** "HH:MM" wake times for the saved setting, in `timezone`. */
  wake_times: string[]
  /** The install timezone wakes are scheduled in (IANA, e.g. America/New_York). */
  timezone: string
  /** Server-time cron of the managed routine. */
  cron: string
  /** The model a wake card runs on; null = the board default. */
  wake_model: string | null
  next_wake_at: string | null
  routine: {
    id: number
    enabled: boolean
    last_run_at: string | null
    auto_paused_at: string | null
    auto_pause_reason: string | null
  } | null
  last_wake: { objective_id: number; status: string; created_at: string } | null
}

export interface HighAgencyResponse {
  high_agency: HighAgencyInfo
  levels: number[]
  max_new_projects_per_wake: number
  /** Admin only: where wake cards may land. */
  workspace_options?: string[]
  /** POST …/wake only: what the wake did. */
  result?: { ok: boolean; reason?: string; objective_id?: number }
}

/** Body of PUT /agent-chat/agents/:slug/high-agency. */
export interface HighAgencyPatch {
  enabled?: boolean
  level?: number
  workspace?: string | null
  allow_cards?: boolean
  allow_workflows?: boolean
  /** true = resume a paused wake schedule. A plain save never resumes (obj 900961). */
  resume?: boolean
}

/** Image types every vision model accepts and the browser renders inline (obj 900157). */
export const ALLOWED_IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'] as const
export type AllowedImageType = (typeof ALLOWED_IMAGE_TYPES)[number]
export const ACCEPTED_IMAGE_TYPES: readonly string[] = ALLOWED_IMAGE_TYPES
export const MAX_IMAGES_PER_MESSAGE = 4
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024

/** Document types accepted in agent chat alongside images (obj 902815 / L-27 C5 Option A). */
export const ALLOWED_DOCUMENT_TYPES = ['application/pdf', 'text/csv', 'text/plain', 'text/markdown'] as const
export type AllowedDocumentType = (typeof ALLOWED_DOCUMENT_TYPES)[number]
export const ALLOWED_DOCUMENT_EXTENSIONS = ['.pdf', '.csv', '.txt', '.md'] as const
export const ALLOWED_ATTACHMENT_TYPES = [...ALLOWED_IMAGE_TYPES, ...ALLOWED_DOCUMENT_TYPES] as const
export type AllowedAttachmentType = (typeof ALLOWED_ATTACHMENT_TYPES)[number]
export const ACCEPTED_ATTACHMENT_TYPES: readonly string[] = ALLOWED_ATTACHMENT_TYPES
export const MAX_ATTACHMENTS_PER_MESSAGE = MAX_IMAGES_PER_MESSAGE
export const MAX_DOCUMENT_BYTES = MAX_IMAGE_BYTES
/** File-picker `accept` attribute covering supported images and document extensions. */
export const ATTACHMENT_FILE_ACCEPT = [...ALLOWED_IMAGE_TYPES, ...ALLOWED_DOCUMENT_EXTENSIONS].join(',')

export function isImageMediaType(mediaType: string): boolean {
  return (ALLOWED_IMAGE_TYPES as readonly string[]).includes(mediaType.toLowerCase())
}

export function isDocumentMediaType(mediaType: string): boolean {
  return (ALLOWED_DOCUMENT_TYPES as readonly string[]).includes(mediaType.toLowerCase())
}

export function documentBadgeLabel(mediaType: string, name?: string): string {
  const mt = mediaType.toLowerCase()
  if (mt === 'application/pdf') return 'PDF'
  if (mt === 'text/csv') return 'CSV'
  if (mt === 'text/markdown') return 'MD'
  if (mt === 'text/plain') {
    const lower = (name ?? '').toLowerCase()
    if (lower.endsWith('.md') || lower.endsWith('.markdown')) return 'MD'
    if (lower.endsWith('.csv')) return 'CSV'
    return 'TXT'
  }
  const lower = (name ?? '').toLowerCase()
  if (lower.endsWith('.pdf')) return 'PDF'
  if (lower.endsWith('.csv')) return 'CSV'
  if (lower.endsWith('.md') || lower.endsWith('.markdown')) return 'MD'
  if (lower.endsWith('.txt')) return 'TXT'
  return 'FILE'
}

/** An image or document attached to a chat message (obj 900157 / obj 902815). */
export interface ChatImage {
  id: number
  name: string
  media_type: string
  size: number
  /** Owner-only server route that serves the bytes. */
  url: string
  /** obj 901028: accessibility text set by whoever attached the image (a bot tool call, or the person). */
  alt_text?: string | null
}
export type StoredImage = ChatImage
export type ChatAttachment = ChatImage
export type StoredAttachment = ChatImage

export interface ChatMessageMeta {
  draft_id?: number
  objective_id?: number
  provider_label?: string
  ok?: boolean
  /** A bot-to-bot thread this row started, used or relays (obj 900859). */
  bot_conversation_id?: number
  bot_message_id?: number
  /** 'bot_reply' / 'bot_message_failed' = a line the server relayed from a bot thread; 'stopped' = the person pressed Stop (obj 900949). */
  kind?: string
  /** obj 900947: a 'bot_needs_you' post — why the bot needs the person, and the card. */
  reason?: string
  title?: string
  spent_usd?: number
  ceiling_usd?: number
  action?: string | null
  /** obj 901059: the decision this row is about (a needs-you post or a raise_decision tool line). */
  decision_id?: number
  /** obj 901764: the breakdown a propose_outcome call proposed (or an approval line points at). */
  outcome_proposal_id?: number
  /** obj 902671: a tool line that REVISED an existing breakdown in place (the card with that id reloads; no second card). */
  outcome_proposal_revised_id?: number
  /** obj 902671: a user message the person addressed to a pending proposed breakdown. */
  proposal_reply_id?: number
  /** obj 902599: a branding preview a branding_from_website / branding_apply call made — the chat renders it with Apply. */
  branding_proposal_id?: string
  /** obj 902617: a request_secret form (the bot's ask, or one the server offered after redacting a paste). */
  secret_request_id?: number
  question?: string
  /** obj 901084: set at read time when the ask is over (card ended / decision cleared) — the post collapses to one line. */
  resolved?: { text: string; reason: string }
  /** obj 900947: an older High Agency update the UI folds away ("now in Activity"). */
  activity_feed?: boolean
  bot_job?: number
  /** obj 900949: sent while the bot was working; it has not been delivered to the bot yet. */
  queued?: boolean
  /** obj 901488: a queued message that was waiting when the person pressed Stop; it runs only once they confirm. */
  held?: boolean
  /** obj 901488 (kind 'step_limit'): the turn ran out of steps; this answer is its summary. `steps` = the limit. */
  steps?: number
  /** obj 901491 (kind 'turn_limit'): which budget ended the long reply. */
  limit?: 'steps' | 'time'
  /** obj 901488 (kind 'continue'): the step-limit answer this Continue press resumes. */
  continue_from?: number
  /** obj 902825 (a user row): what another connected provider read in this message's images, for a provider that cannot look at images. The quiet notice row is kind 'images_read'. */
  image_read?: { by: string; text: string }
  /** obj 900977: the id this client gave the message when it sent it; the server stores it and never stores the same id twice in a lane. */
  client_msg_id?: string
  /** obj 901392: the follow-up this row scheduled or cancelled, or (kind 'followup_fired') was started by. */
  followup_id?: number
}

export interface ChatMessage {
  id: number
  role: 'user' | 'assistant' | 'tool' | 'error'
  content: string
  provider: string | null
  model: string | null
  tool_name: string | null
  meta: ChatMessageMeta | null
  images?: ChatImage[]
  created_at: string
}

export interface EmailDraftPayload {
  to: string
  subject: string
  body: string
  in_reply_to?: string | null
  /** The matching draft in the account's own Drafts folder (Gmail draft id), when there is one. */
  remote_id?: string | null
}
export type EmailDraft = EmailDraftPayload

export interface EventDraftPayload {
  title: string
  start: string
  end: string
  with: string[]
  note?: string | null
}
export type EventDraft = EventDraftPayload

export interface ChatDraft {
  id: number
  kind: 'email' | 'event'
  connector: string
  payload: EmailDraftPayload | EventDraftPayload
  status: 'draft' | 'sent' | 'added' | 'discarded'
}

export interface ChatCard {
  id: number
  title: string
  status: ObjectiveStatus
  summary: string | null
  pr_url: string | null
  updated_at: string
  url: string
}

export type FollowupStatus = 'pending' | 'running' | 'fired' | 'failed' | 'cancelled' | 'dropped'

/**
 * obj 901392: a one-off follow-up the bot set for itself in this chat ("check
 * back in 10 minutes"). Times are ISO 8601. The person can cancel it while it
 * is still `pending`.
 */
export interface ChatFollowup {
  id: number
  status: FollowupStatus
  note: string
  card_id: number | null
  when_card_changes: boolean
  due_at: string
  hop: number
  thread_id: number | null
  /** 'due' | 'card_changed' once it fired. */
  fire_reason: string | null
  /** Why it was dropped or failed; 'person' / 'bot' for a cancelled one. */
  end_reason: string | null
  created_at: string
  fired_at: string | null
  finished_at: string | null
}
export type FollowupInfo = ChatFollowup

/** obj 901373: "N replies" under a message that has a thread. */
export interface ReplyThreadSummary {
  thread_id: number
  reply_count: number
  last_reply_at: string | null
  /** obj 902646: bot replies in this thread the person has not opened or answered. Absent on an older server. */
  unread_count?: number
}

/**
 * obj 902646: one reply thread as a "recent activity" row of the MAIN chat. It
 * is a pointer to the thread (who replied last, a short quote of each side),
 * never the thread's messages: those stay in the thread's own lane.
 */
export interface ReplyThreadActivity {
  thread_id: number
  parent_message_id: number
  parent_role: 'user' | 'assistant'
  /** One plain line of the parent message. */
  parent_preview: string
  reply_count: number
  unread_count: number
  /** The newest reply. Message ids are one sequence over every lane, so `id` orders it against the main chat's messages. */
  last_reply: { id: number; role: 'user' | 'assistant'; preview: string; created_at: string }
}

/** obj 900949: what the composer needs to know about one lane. */
export interface LaneTurn {
  running: boolean
  queued: number
  /** obj 901488: how many of the queued messages are held after a Stop, waiting for the person to confirm. Absent on an older server. */
  held?: number
}

/** Server-guaranteed lane turn state (always includes `held`). */
export interface LaneTurnState extends LaneTurn {
  held: number
}

/** obj 901491: one long reply, as the server records it while it runs. */
export interface LaneTurnJob {
  id: number
  /** true once the request that started it was answered "working on it". */
  background: boolean
  steps: number
  tool_calls: number
  max_steps: number
  max_minutes: number
  started_at: string
}

/**
 * One side thread — a concurrent task lane beside the main conversation
 * (obj 900370). `null` as a lane id means the MAIN conversation, which has no
 * row of its own and can never be closed.
 */
export interface ChatThread {
  id: number
  title: string
  pinned: boolean
  archived: boolean
  last_active_at: string | null
  created_at: string
  updated_at: string
  message_count: number
  /** obj 901373: set on a reply thread — the message it hangs off. Never set on a thread in the lane strip. */
  parent_message_id?: number | null
}

/** Server-guaranteed thread row (always includes `parent_message_id`). */
export interface ChatThreadRow extends ChatThread {
  parent_message_id: number | null
}

export interface ThreadsResponse {
  threads: ChatThread[]
  /** 0 means no ceiling. */
  max_open: number
}

/** obj 901373: POST /agents/:slug/messages/:id/thread — the thread on one message, created on first use. */
export interface ReplyThreadOpenResponse {
  thread: ChatThread
  parent: ChatMessage
  drafts?: ChatDraft[]
  cards?: ChatCard[]
}

export interface ThreadResponse {
  messages: ChatMessage[]
  drafts: ChatDraft[]
  cards: ChatCard[]
  /** obj 901392: live state of each follow-up a line in view points at. Absent on an older server. */
  followups?: ChatFollowup[]
  /**
   * obj 900949: the lane's turn state — is the bot working, and how many of the
   * person's messages wait for it. Absent on an older server (treated as idle).
   */
  turn?: LaneTurn
  /** obj 900949: set on a POST answered 202 — the message was queued, not run. */
  queued?: boolean
  /**
   * obj 900977 / 901488: set on a POST for a message the server already had
   * (same id, or the same text again with nothing in between). Nothing new was
   * stored or run; `duplicate_state` says where the first one stands.
   */
  duplicate?: boolean
  duplicate_state?: 'queued' | 'running' | 'answered'
  /** obj 901488: how it was matched. 'text' = the same words as a new send: the page asks before sending again. */
  duplicate_by?: 'id' | 'text' | 'continue'
  /**
   * obj 901491: the job of the reply running in this lane (how far it is, the
   * budget it runs under), or null when the lane is idle. Absent on an older server.
   */
  turn_job?: LaneTurnJob | null
  /** obj 901491: set on a POST answered 202 — the reply is still working and carries on in the background. */
  background?: boolean
  /**
   * obj 901373: the reply threads on this lane's messages, keyed by the parent
   * message's id — only threads that hold at least one reply. Absent on an older server.
   */
  reply_threads?: Record<string, ReplyThreadSummary>
  /**
   * obj 902646: the main conversation only. Its reply threads that hold a reply,
   * oldest activity first, for the "recent activity" rows. Absent on a side
   * thread, a reply thread and an older server.
   */
  thread_activity?: ReplyThreadActivity[]
  /**
   * obj 902772: set on a POST with `auto_thread: true` when the question
   * automatically opened its own reply thread and the bot's reply runs inside it.
   */
  auto_thread?: { thread_id: number; parent_message_id: number }
}

// ── The Bots sidebar (obj 900798) — mirrors services/agent-chat/sidebar.ts ──

export interface SidebarSection {
  id: number
  name: string
  position: number
  collapsed: boolean
}

export interface SidebarLastMessage {
  id: number
  role: 'user' | 'assistant'
  preview: string
  created_at: string
  /** Set when the newest message is in a side thread rather than the main conversation. */
  thread_id: number | null
  thread_title: string | null
}

/** One person's view of one bot. */
export interface SidebarBot {
  pinned: boolean
  pin_position: number
  section_id: number | null
  hidden: boolean
  /** The person pressed "Mark as unread". */
  marked_unread: boolean
  /** Unanswered, unopened assistant replies across the main conversation and open side threads. */
  unread_count: number
  /**
   * obj 902646: how many of `unread_count` sit in reply threads. Those clear when
   * the THREAD is opened (or on "Mark as read"), not when the bot is opened.
   * Absent on an older server.
   */
  thread_unread_count?: number
  unread: boolean
  last_message: SidebarLastMessage | null
}

export interface SidebarState {
  sections: SidebarSection[]
  bots: Record<string, SidebarBot>
  max_pins: number
  max_sections: number
}

// ── bot-to-bot threads (obj 900859) — GET /agent-chat/bot-conversations[/:id] ──

export type BotMessageKind = 'message' | 'reply' | 'tool' | 'error' | 'notice'
export type BotMessageStatus = 'pending' | 'delivering' | 'delivered' | 'failed' | 'none'

export interface BotConversationEntry {
  id: number
  kind: BotMessageKind
  from_slug: string
  to_slug: string | null
  body: string
  tool_name: string | null
  depth: number
  in_reply_to: number | null
  /** The person the sending bot was working for. */
  sent_for: string | null
  status: BotMessageStatus
  attempts: number
  next_attempt_at: string | null
  last_error: string | null
  provider: string | null
  model: string | null
  ok?: boolean
  created_at: string
  delivered_at: string | null
}

export interface BotConversation {
  id: number
  workspace: string
  initiator_slug: string
  recipient_slug: string
  subject: string
  started_by_user_id?: number | null
  message_count: number
  last_message_at: string | null
  created_at: string
  updated_at: string
  /** List rows only. */
  last_preview?: string | null
  last_kind?: BotMessageKind | null
  pending?: number
  failed?: number
}

export interface BotConversationsResponse {
  conversations: BotConversation[]
}

export interface BotConversationResponse {
  conversation: BotConversation
  messages: BotConversationEntry[]
}
