import { getTurnLimits, installTurnDefaults, longTurnsEnabled, recentTurnJobs, setTurnLimits, TURN_MINUTES_RANGE, TURN_STEPS_RANGE, TurnLimitsError } from '../services/agent-chat/long-turns.js'
import { Router, type Response } from 'express'
import { isBrowserAdmin, isBrowserPerson, requireAuth, type AuthRequest } from '../middleware/auth.js'
import {
  ChatBusyError,
  ChatUnavailableError,
  CLIENT_MSG_ID_RE,
  clearChat,
  findAgent,
  installDefaultProvider,
  isDemoOn,
  listAgents,
  listMessages,
  drainLaneQueue,
  ChatContinueError,
  releaseHeldMessages,
  removeQueuedMessage,
  getMessage,
  laneTurnState,
  laneTurnJob,
  stopTurn,
  submitMessage,
  addMessage,
  workspaceFor,
  seedDemoKnowledge,
  setSetting,
  type ChatMessageRow,
} from '../services/agent-chat/engine.js'
import { CHAT_PROVIDERS, type ChatAgent } from '../services/agent-chat/agent-defs.js'
import { availableProviders, chooseProviderId, DEFAULT_MODELS, defaultGeminiModel, resolveModel } from '../services/agent-chat/providers.js'
import { effectiveTools, visibleCardStatuses } from '../services/agent-chat/tools.js'
import { TOOL_CATALOG } from '../services/agent-chat/tool-names.js'
import { webSearchStatus } from '../services/agent-chat/web-tools.js'
import { BotConfigError, clearBotConfig, hasAllTools, setBotConfig } from '../services/agent-chat/bot-config.js'
import {
  BotSecretAccessError,
  grantAllWorkspaceSecrets,
  saveBotSecretAccess,
  secretAccessPanel,
  testBotSecretAccess,
  workspaceSecretAccessOverview,
} from '../services/agent-chat/bot-secret-access.js'
import { listEnabledModels } from '../services/model-registry.js'
import { aboutForAgents, ensureAboutFresh, getStoredAbout, queueAboutRefresh, resolveAbout, type BotAbout } from '../services/agent-chat/bot-about.js'
import { redactForStorage } from '../services/secret-redaction.js'
import {
  allHighAgency,
  HIGH_AGENCY_LEVELS,
  HighAgencyError,
  highAgencyView,
  MAX_NEW_PROJECTS_PER_WAKE,
  reconcileHighAgencyAccess,
  resyncHighAgencyFor,
  setHighAgency,
  wakeNow,
  workspaceOptions,
} from '../services/agent-chat/high-agency.js'
import {
  getDraft,
  listDrafts,
  resolveDelivery,
  setDraftStatus,
  type DraftRow,
  type EmailDraft,
  type EventDraft,
} from '../services/agent-chat/connectors.js'
import { getDb } from '../db/index.js'
import {
  allBotWorkspaceAccess,
  BotWorkspaceError,
  getBotWorkspaceAccess,
  grantBotWorkspace,
  revokeBotWorkspace,
  setBotWorkspaces,
  type BotWorkspaceAccess,
} from '../services/agent-chat/bot-workspaces.js'
import { listWorkspaces } from '../services/workspaces.js'
import fullAccessRouter, { fullAccessSummaries } from './agent-chat-full-access.js'
import highAgencyKeysRouter from './agent-chat-high-agency-keys.js'
import { dropFullAccessForRevokedWorkspaces } from '../services/agent-chat/bot-full-access.js'
import { getUserWorkspaces } from '../middleware/workspace.js'
import { logActivity } from '../services/activity-log.js'
import {
  getAttachment,
  ImageRejected,
  isImageMediaType,
  parseIncomingAttachments,
  type IncomingAttachment,
} from '../services/agent-chat/attachments.js'
import { getSandboxScreenshot } from '../services/agent-chat/sandbox-screenshots.js'
import {
  createThread,
  deleteThread,
  listThreads,
  maxThreadsPerBot,
  openReplyThread,
  replyThreadsForLane,
  replyThreadActivityForLane,
  markReplyThreadRead,
  resolveLane,
  ThreadRejected,
  updateThread,
  type ChatLane,
} from '../services/agent-chat/threads.js'
import { BotDeleteRefused, deleteBotFolder } from '../services/agent-chat/bot-delete.js'
import sidebarRouter from './agent-chat-sidebar.js'
import delegationsRouter from './agent-chat-delegations.js'
import botMessagesRouter from './agent-chat-bot-messages.js'
import botWorkRouter from './agent-chat-bot-work.js'
import outcomeIntakeRouter from './agent-chat-outcome-intake.js'
import { proposalForLane, saveReplyDraft } from '../services/outcome-intake.js'
import chatSecretRequestsRouter from './agent-chat-secret-requests.js'
import { createChatSecretRequest, pendingNamesInLane, redactChatPaste } from '../services/agent-chat/chat-secret-requests.js'
import { cancelFollowup, followupInfo, followupLog, followupsByIds, followupsEnabled, type FollowupInfo } from '../services/agent-chat/followups.js'
import { markFeedMessage } from '../services/agent-chat/bot-attention.js'
import { resolveNeedsYouMessages } from '../services/decision-queue.js'
import { isHighAgencyActivityCard } from '../services/agent-chat/high-agency-cards.js'
import {
  CARD_WAKES_THREAD_TITLE, cardWakeDebounceSeconds, cardWakeMaxPerHour, cardWakePostsToChat, cardWakesGloballyEnabled, cardWakeToolScope, cardWakeWindowMinutes,
  getCardWakeSwitch, setCardWakeSwitch,
} from '../services/agent-chat/card-wake-routing.js'
import { getDevOpsSwitch, setDevOpsSwitch } from '../services/dev-ops/switch.js'
import { listRepoGrants, setRepoGrant } from '../services/dev-ops/repo-grant.js'
import { REPO_RIGHTS_SECRET_NAME } from '../services/dev-ops/repo-merge.js'
import { listDevOpsAudit, writeDevOpsAudit } from '../services/dev-ops/audit.js'
import { recordSettingChange } from '../lib/setting-changes.js'
import { readSetting } from '../lib/settings.js'
import { voiceHardStop, voiceHardStopRefusal } from '../lib/voice-input.js'
import { VOICE_HARD_STOP_CODE, VOICE_INPUT } from '@operationkit/shared'

/**
 * Built-in agent chat (obj 719987) — /api/agent-chat
 *
 *   GET    /agents                     agents on this install (+ load problems for admins)
 *   GET    /agents/:slug               one agent's definition (also read by the MCP connector)
 *   GET    /agents/:slug/messages      the caller's ongoing chat with that agent
 *   POST   /agents/:slug/messages      send a message, run the turn, return the new rows
 *   DELETE /agents/:slug/messages      clear the caller's chat with that agent
 *   GET    /agents/:slug/threads       the caller's side threads with that agent
 *   POST   /agents/:slug/threads       open a new side thread (a concurrent task lane)
 *   PATCH  /agents/:slug/threads/:id   rename / pin / archive (= close) a side thread
 *   DELETE /agents/:slug/threads/:id   delete a side thread and its messages
 *   GET    /agents/:slug/followups     the caller's follow-ups with this bot: waiting + the log (obj 901392)
 *   DELETE /agents/:slug/followups/:id the person's Cancel on a waiting follow-up
 *   GET    /attachments/:id            one image the caller attached (owner only)
 *   PUT    /drafts/:id                 edit a draft before sending
 *   POST   /drafts/:id/send            the person's Send / Add to calendar click
 *   POST   /drafts/:id/discard
 *   /outcome-proposals/*, /outcome-rules  outcome-first intake (obj 901764, routes/agent-chat-outcome-intake.ts)
 *   /secret-requests/*          request_secret masked forms: save / cancel / delete (obj 902617, routes/agent-chat-secret-requests.ts)
 *   PUT    /settings                   admin: demo on/off, install default provider
 *   PUT    /agents/:slug/config        admin: this bot's default model / provider / tools / all tools (obj 900671)
 *   DELETE /agents/:slug/config        admin: reset the bot to exactly what its agent file says
 *   GET    /agents/:slug/high-agency   this bot's High Agency setting, wake times and last wake (obj 900748)
 *   PUT    /agents/:slug/high-agency   admin: High Agency on/off, level 1-10 (obj 900794), workspace, permissions
 *   POST   /agents/:slug/high-agency/wake  admin: one wake now (works while off, to try it)
 *   GET    /high-agency                bots with High Agency configured, one row each (obj 902337,
 *                                      routes/agent-chat-high-agency-keys.ts, which also holds the
 *                                      agent-key branch of GET/PUT /agents/:slug/high-agency)
 *   GET    /agents/:slug/card-wakes    needs_agent card wakes: on/off (default on) + recent wakes (obj 901328)
 *   PUT    /agents/:slug/card-wakes    admin: {enabled} — turn this bot's card wakes off / back on
 *   GET    /agents/:slug/secret-access       admin: this bot's secret grants in one workspace + suggested hosts (obj 901484)
 *   PUT    /agents/:slug/secret-access       admin, browser only: {workspace, grants:[{name, hosts, methods?}], all_secrets?:{enabled, mode}, hosts?:[{name, hosts}]} — the whole panel in one save
 *   POST   /agents/:slug/secret-access/test  admin: per secret, usable yes/no and why; calls no vendor
 *   GET    /agents/:slug/workspaces    the bot's workspace access list (obj 900797)
 *   PUT    /agents/:slug/workspaces    admin: set the whole list (restricts the bot)
 *   POST   /agents/:slug/workspaces    admin: grant one workspace
 *   DELETE /agents/:slug/workspaces/:workspace  admin: revoke one workspace
 *   DELETE /agents/:slug               admin: delete a bot — its agent folder moves to .deleted/ (obj 900798)
 *   GET    /bot-conversations          bot-to-bot threads the caller may see (obj 900859,
 *                                      routes/agent-chat-bot-messages.ts)
 *   GET    /bot-conversations/:id      one bot-to-bot thread, every entry on it
 *   /sidebar/*                         the caller's own Bots sidebar: pins, sections, unread (obj 900798,
 *                                      routes/agent-chat-sidebar.ts)
 *
 * WORKSPACE ACCESS (obj 900797). Bots stay global — one definition for the
 * install. Each bot carries a list of the workspaces it may read, write and be
 * woken in (services/agent-chat/bot-workspaces.ts); the chat tools, High Agency
 * and High Agency's filed cards enforce it. Grant/revoke is a signed-in admin's
 * click only — never an API key, so a bot cannot widen its own reach.
 *
 * RENAME (obj 900798). PUT /agents/:slug/config also takes `name`: an admin's
 * display name for the bot, for everyone (slug, URL and file unchanged; null
 * or "" = the file's name). Every agent carries `file_name` beside `name`.
 *
 * ABOUT (obj 900747). Every agent carries `about`: the description, how-to and
 * example prompts the "i" panel shows, with the file's own text winning and
 * generated text filling the rest (services/agent-chat/bot-about.ts). A list
 * read queues a background refresh for any bot whose cached About no longer
 * matches it, and a settings change queues one straight away. GET /agents/:slug
 * also carries `instructions`: the system prompt the panel shows READ-ONLY,
 * with high-confidence secret shapes masked. Nothing here edits a prompt.
 *
 * Every chat is strictly per person: a caller only ever reads or writes their
 * own messages and drafts. Sending a draft needs a signed-in browser session —
 * an API key (a bot, another agent) can never press Send.
 *
 * SIDE THREADS (obj 900370). The three /messages routes take an optional
 * `thread_id` — query string on GET/DELETE, body field on POST. Omitting it
 * means the MAIN conversation, which is why every existing caller is unaffected.
 * `resolveLane` is the single gate: a `thread_id` that is not the caller's own,
 * or belongs to a different bot, 404s rather than quietly falling back to the
 * main conversation (a silent fallback would write a side-thread message into
 * the main history, which is exactly the leak this feature must not have).
 */
const router: Router = Router()
router.use(requireAuth)
router.use('/sidebar', sidebarRouter)
// obj 900839: "Approve on my behalf" grants — owner-only writes, see the file.
router.use(delegationsRouter)
// obj 900859: bot-to-bot threads, read-only for people — see the file.
router.use(botMessagesRouter)
// obj 900972: per-workspace Full access — admin-browser-only writes, see the file.
router.use(fullAccessRouter)
// obj 900947: per-bot Work tab, High Agency Activity feed, sidebar live line — read-only.
router.use(botWorkRouter)
// obj 901764: outcome-first intake — proposed breakdowns the person approves, and standing outcome rules.
router.use(outcomeIntakeRouter)
// obj 902617: request_secret forms — the person's own browser saves straight to the secrets store.
router.use(chatSecretRequestsRouter)
// obj 902337: High Agency for named agent keys (connector read/set); every other caller falls through unchanged.
router.use(highAgencyKeysRouter)

/** What the bot list shows about a bot's workspace access; workspace names only where the caller may see them. */
interface WorkspaceAccessSummary { mode: 'restricted' | 'unrestricted'; workspaces: string[]; count: number }

function workspaceAccessSummary(req: AuthRequest, a: Pick<BotWorkspaceAccess, 'mode' | 'workspaces'>): WorkspaceAccessSummary {
  const visible = callerWorkspaceFilter(req)
  const workspaces = visible ? a.workspaces.filter(w => visible.has(w)) : a.workspaces
  // A member gets the count of what they can see only, so no hint of other workspaces.
  return { mode: a.mode, workspaces, count: workspaces.length }
}

/** null = the caller sees every workspace (admin); else the slugs they belong to. */
function callerWorkspaceFilter(req: AuthRequest): Set<string> | null {
  if (req.user?.role === 'admin') return null
  return new Set(getUserWorkspaces(req.user!.id).map(w => w.workspace))
}

function publicAgent(a: ChatAgent, withPrompt = false, about?: BotAbout, access?: WorkspaceAccessSummary) {
  return {
    slug: a.slug,
    name: a.name,
    // obj 900798: the file's own name, which differs from `name` once an admin renames the bot.
    file_name: a.file_name ?? a.name,
    description: a.description,
    avatar: a.avatar,
    colour: a.colour,
    knowledge_folders: a.knowledge_folders,
    tools: a.tools,
    model: a.model,
    provider: a.provider,
    version: a.version,
    author: a.author,
    how_to_use: a.how_to_use,
    example_prompts: a.example_prompts,
    source: a.source,
    // obj 900671: what the bot can actually call, and where each setting comes from.
    all_tools: hasAllTools(a),
    effective_tools: effectiveTools(a),
    file_defaults: a.file_defaults ?? { provider: a.provider, model: a.model, tools: a.tools },
    config: a.config
      ? { name: a.config.name, provider: a.config.provider, model: a.config.model, tools: a.config.tools, all_tools: a.config.all_tools, updated_by: a.config.updated_by, updated_at: a.config.updated_at }
      : null,
    // obj 900747: the resolved About (file text first, generated text for the rest).
    about: about ?? resolveAbout(a, getStoredAbout(a.slug)),
    // obj 900797: where this bot may work (set on the list route; see workspaceAccessSummary).
    ...(access ? { workspace_access: access } : {}),
    ...(withPrompt
      ? { system_prompt: a.system_prompt, schedules: a.schedules, instructions: redactForStorage(a.system_prompt).text }
      : {}),
  }
}

/** One agent for a response, after queueing an About refresh if its definition changed. */
function agentResponse(a: ChatAgent, opts: { force?: boolean; reason?: string } = {}) {
  try {
    queueAboutRefresh(a, opts)
  } catch (err) {
    console.warn('[agent-chat] About refresh not queued:', err instanceof Error ? err.message : err)
  }
  return { ...publicAgent(a, true), answered_by: providerFor(a) }
}

function providerFor(a: ChatAgent) {
  const id = chooseProviderId(a, installDefaultProvider())
  return { id, model: resolveModel(id, a) || null }
}

/**
 * Model ids the bot page offers per provider (obj 900671). Suggestions only:
 * the field is free text, because a provider ships models faster than this
 * list. Claude ids come from the install's own model registry (Settings →
 * Models), so a model switched off there is not suggested here.
 */
function modelSuggestions(): Record<string, string[]> {
  let registry: { id: string; engine: string }[] = []
  try { registry = listEnabledModels() } catch { /* no registry table → defaults only */ }
  const uniq = (xs: string[]) => [...new Set(xs.filter(Boolean))]
  const claude = uniq([...registry.filter(m => m.engine === 'claude').map(m => m.id), DEFAULT_MODELS.claude])
  const gemini = uniq([...registry.filter(m => m.engine === 'antigravity').map(m => m.id), defaultGeminiModel()])
  return {
    claude,
    anthropic: claude,
    openai: uniq([DEFAULT_MODELS.openai]),
    xai: uniq([...registry.filter(m => m.engine === 'grok').map(m => m.id), DEFAULT_MODELS.xai]),
    gemini,
    'openai-compatible': [],
    demo: [DEFAULT_MODELS.demo],
  }
}

/** The enabled registry rows (Settings → Models); none before the table exists. */
function enabledModelsOrEmpty() {
  try { return listEnabledModels() } catch { return [] }
}

/** Only a signed-in admin may change what a bot runs on — never an API key (a bot must not grant itself tools). */
function adminSessionOr403(req: AuthRequest, res: Response): boolean {
  if (req.user?.role !== 'admin' || req.authVia !== 'session') {
    res.status(403).json({ error: 'Only an admin signed in to the app in the browser can change a bot\'s settings (model, tools, workspace access, High Agency).' })
    return false
  }
  return true
}

/**
 * obj 900947: High Agency activity moved to the bot's Activity feed. Messages
 * already in a chat are NEVER rewritten or deleted; at read time a message about
 * High Agency activity (not a needs-you post) is flagged `activity_feed` so the
 * UI collapses it. The stored row is untouched.
 */
function markActivityMessages(messages: ChatMessageRow[]): ChatMessageRow[] {
  const db = getDb()
  const memo = new Map<number, boolean>()
  const isHa = (id: number) => {
    if (!memo.has(id)) memo.set(id, isHighAgencyActivityCard(db, id))
    return memo.get(id)!
  }
  const marked = messages.map(m => {
    if (m.role !== 'assistant') return m
    const meta = (m.meta ?? null) as Record<string, unknown> | null
    if (!markFeedMessage(meta, m.content ?? '', isHa)) return m
    return { ...m, meta: { ...(meta ?? {}), activity_feed: true } } as ChatMessageRow
  })
  // obj 901084: a needs-you post whose card ended (or whose decision was cleared)
  // is marked resolved, so it renders as one line with no dead buttons; a decision
  // post with no decision id is linked to the card's open one.
  try {
    return resolveNeedsYouMessages(db, marked as (ChatMessageRow & { meta?: Record<string, unknown> | null })[]) as ChatMessageRow[]
  } catch (err) {
    console.warn('[agent-chat] needs-you resolution failed:', err instanceof Error ? err.message : String(err))
    return marked
  }
}

/** Drafts + card statuses referenced by these messages, so the UI can render them. */
function attachments(userId: number, slug: string, messages: ChatMessageRow[]) {
  const draftIds = new Set(messages.map(m => m.meta?.draft_id).filter((x): x is number => typeof x === 'number'))
  const cardIds = [...new Set(messages.map(m => m.meta?.objective_id).filter((x): x is number => typeof x === 'number'))]
  const drafts = listDrafts(userId, slug).filter(d => draftIds.has(d.id))
  const cards = visibleCardStatuses(userId, cardIds, slug)
  // obj 901392: the live state of each follow-up a line in view refers to (the "scheduled for HH:MM" line + Cancel).
  const followupIds = messages.map(m => m.meta?.followup_id).filter((x): x is number => typeof x === 'number')
  let followups: FollowupInfo[] = []
  try { followups = followupsByIds(userId, slug, followupIds) } catch { /* table absent */ }
  return { drafts, cards, followups }
}

function agentOr404(req: AuthRequest, res: Response): ChatAgent | null {
  const a = findAgent(String(req.params.slug))
  if (!a) res.status(404).json({ error: `No agent "${req.params.slug}" on this install` })
  return a
}

/** A ThreadRejected carries its own status; anything else is a real 500. */
function threadError(res: Response, err: unknown): void {
  if (err instanceof ThreadRejected) {
    res.status(err.status).json({ error: err.message })
    return
  }
  console.error('[agent-chat] side thread failed:', err instanceof Error ? err.message : err)
  res.status(500).json({ error: 'That did not work. Try again.' })
}

/**
 * Which conversation this request means. Returns null AFTER answering, so a
 * caller can `if (!lane) return` the same way it does for agentOr404.
 */
function laneOr404(req: AuthRequest, res: Response, slug: string, raw: unknown): ChatLane | null {
  try {
    return resolveLane(req.user!.id, slug, raw)
  } catch (err) {
    threadError(res, err)
    return null
  }
}

router.get('/agents', (req: AuthRequest, res) => {
  const { agents, problems } = listAgents()
  // obj 900747: a bot edited outside the app (its file by hand, a built-in by a
  // release) gets its About refreshed the first time the list notices.
  ensureAboutFresh(agents)
  const about = aboutForAgents(agents)
  // obj 900748: whether each bot has High Agency on, for a badge in the list.
  let ha: ReturnType<typeof allHighAgency> = new Map()
  try { ha = allHighAgency() } catch { /* no table yet → every bot is off */ }
  // obj 900797: each bot's workspace access (no row = a bot added later: restricted, none).
  let access: ReturnType<typeof allBotWorkspaceAccess> = new Map()
  try { access = allBotWorkspaceAccess() } catch { /* no table yet → every bot reads as restricted, none */ }
  // obj 900972: where each bot has Full access right now, for the sidebar and bot-page badge.
  const fullAccess = fullAccessSummaries(req)
  res.json({
    agents: agents.map(a => {
      const h = ha.get(a.slug)
      const acc = access.get(a.slug) ?? { mode: 'restricted' as const, workspaces: [] }
      return { ...publicAgent(a, false, about.get(a.slug), workspaceAccessSummary(req, acc)), answered_by: providerFor(a), high_agency: { enabled: !!h?.enabled, level: h?.level ?? 1 }, full_access: fullAccess.get(a.slug) ?? { workspaces: [] } }
    }),
    demo: isDemoOn(),
    providers: availableProviders(),
    default_provider: installDefaultProvider(),
    // obj 900671: the bot page's tool picker, model field and web-search status.
    tool_catalog: TOOL_CATALOG,
    // obj 900863: the full enabled model registry — the SAME rows GET /api/models returns for the
    // card modal and Settings → Models — so every bot's model dropdown offers one list, one format.
    models: enabledModelsOrEmpty(),
    model_suggestions: modelSuggestions(),
    default_models: { ...DEFAULT_MODELS, gemini: defaultGeminiModel() },
    web: webSearchStatus(),
    // obj 900954: a bot whose file failed to load is not in `agents`; admins get it here
    // as "needs fixing". `withheld` says a shipped bot of the same slug was held back
    // rather than loaded in the broken file's place.
    ...(req.user?.role === 'admin' ? { problems: problems.map(p => ({ ...p, status: 'needs_fixing' as const })) } : {}),
  })
})

router.put('/agents/:slug/config', (req: AuthRequest, res) => {
  if (!adminSessionOr403(req, res)) return
  const a = agentOr404(req, res)
  if (!a) return
  try {
    setBotConfig(a.slug, (req.body ?? {}) as Record<string, unknown>, req.user!.username)
  } catch (err) {
    if (err instanceof BotConfigError) {
      res.status(err.status).json({ error: err.message })
      return
    }
    throw err
  }
  const updated = findAgent(a.slug)!
  syncWakeAfterBotChange(updated)
  res.json({ agent: agentResponse(updated, { force: true, reason: 'bot settings changed' }) })
})

router.delete('/agents/:slug/config', (req: AuthRequest, res) => {
  if (!adminSessionOr403(req, res)) return
  const a = agentOr404(req, res)
  if (!a) return
  clearBotConfig(a.slug)
  const updated = findAgent(a.slug)!
  syncWakeAfterBotChange(updated)
  res.json({ agent: agentResponse(updated, { force: true, reason: 'bot settings reset' }) })
})

/**
 * Delete a bot for everyone (obj 900798). Admin in a signed-in browser only —
 * the same gate as changing its model or tools. The agent folder is MOVED to
 * .deleted/ inside the agents dir (restorable by hand), its High Agency wakes
 * are switched off, and every person's sidebar row for it is dropped. People's
 * chat history with it is kept. Built-in and demo bots are refused with a 409
 * that says what to do instead.
 */
router.delete('/agents/:slug', (req: AuthRequest, res) => {
  if (req.user?.role !== 'admin' || req.authVia !== 'session') {
    res.status(403).json({ error: 'Only an admin signed in to the app in the browser can delete a bot.' })
    return
  }
  const a = agentOr404(req, res)
  if (!a) return
  try {
    const result = deleteBotFolder(a)
    console.log(`[agent-chat] bot "${a.slug}" deleted by ${req.user!.username}; folder moved to ${result.moved_to}`)
    // A same-slug built-in hidden behind the file comes back into view.
    res.json({ ok: true, ...result, still_listed: !!findAgent(a.slug) })
  } catch (err) {
    if (err instanceof BotDeleteRefused) {
      res.status(err.status).json({ error: err.message })
      return
    }
    console.error('[agent-chat] bot delete failed:', err instanceof Error ? err.message : err)
    res.status(500).json({ error: 'The bot could not be deleted. Nothing was changed.' })
  }
})

// ── High Agency (obj 900748, levels 1-10 since obj 900794): per-bot scheduled wakes ──

/** obj 900794: a wake runs on the bot's model, so a model/provider change re-renders the wake routine (run state kept). */
function syncWakeAfterBotChange(agent: ChatAgent): void {
  try { resyncHighAgencyFor(agent) } catch (err) {
    console.warn('[agent-chat] high agency resync after bot change failed:', err instanceof Error ? err.message : err)
  }
}

function highAgencyPayload(req: AuthRequest, slug: string) {
  const isAdmin = req.user?.role === 'admin'
  return {
    high_agency: highAgencyView(slug, new Date(), findAgent(slug)),
    levels: HIGH_AGENCY_LEVELS,
    max_new_projects_per_wake: MAX_NEW_PROJECTS_PER_WAKE,
    ...(isAdmin ? { workspace_options: workspaceOptions(req.user!.id, slug) } : {}),
  }
}

function highAgencyError(res: Response, err: unknown): boolean {
  if (err instanceof HighAgencyError) {
    res.status(err.status).json({
      error: err.message,
      // obj 900914: lets the panel offer the missing grant inline.
      ...(err.code ? { code: err.code } : {}),
      ...(err.grantOptions ? { grant_options: err.grantOptions } : {}),
    })
    return true
  }
  return false
}

router.get('/agents/:slug/high-agency', (req: AuthRequest, res) => {
  const a = agentOr404(req, res)
  if (!a) return
  res.json(highAgencyPayload(req, a.slug))
})

router.put('/agents/:slug/high-agency', (req: AuthRequest, res) => {
  if (!adminSessionOr403(req, res)) return
  const a = agentOr404(req, res)
  if (!a) return
  try {
    setHighAgency(a, (req.body ?? {}) as Record<string, unknown>, { id: req.user!.id, username: req.user!.username })
  } catch (err) {
    if (highAgencyError(res, err)) return
    throw err
  }
  res.json(highAgencyPayload(req, a.slug))
})

router.post('/agents/:slug/high-agency/wake', async (req: AuthRequest, res) => {
  if (!adminSessionOr403(req, res)) return
  const a = agentOr404(req, res)
  if (!a) return
  try {
    const result = await wakeNow(a, { id: req.user!.id, username: req.user!.username })
    res.status(result.ok ? 200 : 409).json({ result, ...highAgencyPayload(req, a.slug) })
  } catch (err) {
    if (highAgencyError(res, err)) return
    console.error('[agent-chat] high agency wake failed:', err instanceof Error ? err.message : err)
    res.status(500).json({ error: 'The wake failed. Try again.' })
  }
})

// ── needs_agent card wakes (obj 901328): per-bot switch, default ON ──

function cardWakesPayload(req: AuthRequest, slug: string) {
  const sw = getCardWakeSwitch(slug)
  const mine = req.user?.role === 'admin' ? null : callerWorkspaceFilter(req)
  let recent: Array<Record<string, unknown>> = []
  try {
    recent = (getDb()
      .prepare(
        `SELECT id, objective_id, workspace, need_kind, status, skip_reason, last_error, thread_id, created_at, finished_at
           FROM bot_card_wakes WHERE lower(slug) = lower(?) ORDER BY id DESC LIMIT 50`,
      )
      .all(slug) as Array<Record<string, unknown>>)
      .filter(r => !mine || mine.has(String(r.workspace)))
      .slice(0, 20)
  } catch { recent = [] }
  // obj 901394: the install-wide limits, read-only here (they are settings rows).
  const limits = {
    debounce_seconds: cardWakeDebounceSeconds(),
    max_per_hour: cardWakeMaxPerHour(),
    window_minutes: cardWakeWindowMinutes(),
    tools: cardWakeToolScope(),
    posts_to_chat: cardWakePostsToChat(),
  }
  return { card_wakes: { ...sw, install_enabled: cardWakesGloballyEnabled(), thread_title: CARD_WAKES_THREAD_TITLE, limits }, recent }
}

router.get('/agents/:slug/card-wakes', (req: AuthRequest, res) => {
  const a = agentOr404(req, res)
  if (!a) return
  res.json(cardWakesPayload(req, a.slug))
})

router.put('/agents/:slug/card-wakes', (req: AuthRequest, res) => {
  if (!adminSessionOr403(req, res)) return
  const a = agentOr404(req, res)
  if (!a) return
  const enabled = (req.body as { enabled?: unknown } | undefined)?.enabled
  if (typeof enabled !== 'boolean') {
    res.status(400).json({ error: 'enabled must be true or false' })
    return
  }
  setCardWakeSwitch(a.slug, enabled, req.user!.id)
  try {
    logActivity({
      project: 'operationkit',
      event_type: 'decision',
      title: `${a.name}: card wakes turned ${enabled ? 'on' : 'off'} by ${req.user!.username}`,
      metadata: { kind: 'bot_card_wakes_switched', slug: a.slug, enabled },
    })
  } catch { /* the feed never decides the change */ }
  res.json(cardWakesPayload(req, a.slug))
})

// ── Secret access (obj 901484): one screen to give THIS bot named secrets ──
//
// Admin only, all three: the list holds every secret NAME in the workspace.
// Saving is the signed-in browser only (never an API key, agent key or bearer
// token), the same gate as the bot's model and tools. No value is ever read
// into a response, and Test access calls no vendor.

function secretAccessError(res: Response, err: unknown): void {
  if (err instanceof BotSecretAccessError) {
    res.status(err.status).json({ error: err.message })
    return
  }
  if (err instanceof BotConfigError) {
    res.status(err.status).json({ error: err.message })
    return
  }
  throw err
}

router.get('/agents/:slug/secret-access', (req: AuthRequest, res) => {
  if (req.user?.role !== 'admin') {
    res.status(403).json({ error: 'Only an admin can see which secrets a bot may use.' })
    return
  }
  const a = agentOr404(req, res)
  if (!a) return
  res.setHeader('Cache-Control', 'private, no-store')
  try {
    res.json({ secret_access: secretAccessPanel(a, req.query.workspace) })
  } catch (err) {
    secretAccessError(res, err)
  }
})

router.put('/agents/:slug/secret-access', (req: AuthRequest, res) => {
  if (!adminSessionOr403(req, res)) return
  if (!req.cookies?.token || req.headers.authorization) {
    res.status(403).json({ error: 'Secret access is changed from the signed-in web app, not with an API key.' })
    return
  }
  const a = agentOr404(req, res)
  if (!a) return
  const body = (req.body ?? {}) as { workspace?: unknown; grants?: unknown; all_secrets?: unknown; hosts?: unknown }
  try {
    const saved = saveBotSecretAccess(a, body.workspace, body.grants, { id: req.user!.id, username: req.user!.username }, { all_secrets: body.all_secrets, hosts: body.hosts })
    const updated = findAgent(a.slug)!
    if (saved.tool_switched_on) syncWakeAfterBotChange(updated)
    try {
      logActivity({
        project: 'operationkit',
        event_type: 'decision',
        title: `${a.name}: secret access in ${String(body.workspace)} changed by ${req.user!.username}`,
        metadata: { kind: 'bot_secret_access_changed', slug: a.slug, workspace: body.workspace, ...saved },
      })
    } catch { /* the feed never decides the change */ }
    res.setHeader('Cache-Control', 'private, no-store')
    res.json({ saved, secret_access: secretAccessPanel(updated, body.workspace), agent: agentResponse(updated, saved.tool_switched_on ? { force: true, reason: 'bot settings changed' } : {}) })
  } catch (err) {
    secretAccessError(res, err)
  }
})

router.post('/agents/:slug/secret-access/test', (req: AuthRequest, res) => {
  if (req.user?.role !== 'admin') {
    res.status(403).json({ error: 'Only an admin can test which secrets a bot may use.' })
    return
  }
  const a = agentOr404(req, res)
  if (!a) return
  res.setHeader('Cache-Control', 'private, no-store')
  try {
    res.json({ test: testBotSecretAccess(a, (req.body as { workspace?: unknown } | undefined)?.workspace ?? req.query.workspace) })
  } catch (err) {
    secretAccessError(res, err)
  }
})

// obj 902736: workspace-wide admin view and one-click "grant all workspace secrets"
// for one bot or every bot in a workspace. Browser-cookie admin only on write.
router.get('/workspaces/:workspace/secret-access', (req: AuthRequest, res) => {
  if (req.user?.role !== 'admin') {
    res.status(403).json({ error: 'Only an admin can see workspace bot secret access.' })
    return
  }
  res.setHeader('Cache-Control', 'private, no-store')
  try {
    res.json({ workspace_secret_access: workspaceSecretAccessOverview(req.params.workspace, listAgents().agents) })
  } catch (err) {
    secretAccessError(res, err)
  }
})

router.post('/workspaces/:workspace/secret-access/grant-all', (req: AuthRequest, res) => {
  if (!adminSessionOr403(req, res)) return
  if (!req.cookies?.token || req.headers.authorization) {
    res.status(403).json({ error: 'Secret access is changed from the signed-in web app, not with an API key.' })
    return
  }
  const body = (req.body ?? {}) as { mode?: unknown; slugs?: unknown; hosts?: unknown }
  try {
    const result = grantAllWorkspaceSecrets(
      req.params.workspace,
      listAgents().agents,
      { id: req.user!.id, username: req.user!.username },
      { mode: body.mode, slugs: body.slugs, hosts: body.hosts, source: 'ui' },
    )
    try {
      logActivity({
        project: 'operationkit',
        event_type: 'decision',
        title: `Workspace ${result.workspace}: all-secrets access granted (${result.mode}) to ${result.granted.length} bot(s) by ${req.user!.username}`,
        metadata: { kind: 'workspace_bot_secret_access_grant_all', ...result },
      })
    } catch { /* the feed never decides the change */ }
    res.setHeader('Cache-Control', 'private, no-store')
    res.json({
      result,
      workspace_secret_access: workspaceSecretAccessOverview(result.workspace, listAgents().agents),
    })
  } catch (err) {
    secretAccessError(res, err)
  }
})

// ── Long replies (obj 901491): the per-bot budget of a chat turn that runs as a background job ──

function turnLimitsPayload(req: AuthRequest, slug: string) {
  const own = getTurnLimits(slug)
  const defaults = installTurnDefaults()
  const enabled = longTurnsEnabled()
  return {
    turn_limits: {
      slug,
      install_enabled: enabled,
      max_steps: own.max_steps,
      max_minutes: own.max_minutes,
      updated_at: own.updated_at,
      effective: { max_steps: own.max_steps ?? defaults.max_steps, max_minutes: own.max_minutes ?? defaults.max_minutes },
      defaults,
      ranges: { steps: TURN_STEPS_RANGE, minutes: TURN_MINUTES_RANGE },
    },
    // The record of recent turns (no message text) is for admins only.
    recent: req.user?.role === 'admin' ? recentTurnJobs(slug, 10) : [],
  }
}

router.get('/agents/:slug/turn-limits', (req: AuthRequest, res) => {
  const a = agentOr404(req, res)
  if (!a) return
  res.json(turnLimitsPayload(req, a.slug))
})

router.put('/agents/:slug/turn-limits', (req: AuthRequest, res) => {
  if (!adminSessionOr403(req, res)) return
  const a = agentOr404(req, res)
  if (!a) return
  const body = (req.body ?? {}) as { max_steps?: unknown; max_minutes?: unknown }
  try {
    setTurnLimits(a.slug, { max_steps: body.max_steps, max_minutes: body.max_minutes }, req.user!.id)
  } catch (err) {
    if (err instanceof TurnLimitsError) {
      res.status(err.status).json({ error: err.message })
      return
    }
    throw err
  }
  const now = getTurnLimits(a.slug)
  try {
    logActivity({
      project: 'operationkit',
      event_type: 'decision',
      title: `${a.name}: long-reply limits set to ${now.max_steps ?? 'default'} steps / ${now.max_minutes ?? 'default'} minutes by ${req.user!.username}`,
      metadata: { kind: 'bot_turn_limits_changed', slug: a.slug, max_steps: now.max_steps, max_minutes: now.max_minutes },
    })
  } catch { /* the feed never decides the change */ }
  res.json(turnLimitsPayload(req, a.slug))
})

// ── Operator tools (obj 901424): Operation Kit Dev's merge / deploy / close / Cloudflare switch ──

function devOpsPayload(req: AuthRequest, slug: string) {
  const sw = getDevOpsSwitch(slug)
  let recent: unknown[] = []
  if (sw.eligible && req.user?.role === 'admin') {
    try { recent = listDevOpsAudit(20) } catch { recent = [] }
  }
  return { dev_ops: sw, recent }
}

// ── GitHub repo rights (obj 901492): per-repo grant for merge-by-number and CI refresh. OFF by default. ──

function repoRightsPayload(slug: string) {
  const sw = getDevOpsSwitch(slug)
  let credentialStored = false
  try {
    credentialStored = !!(getDb().prepare('SELECT 1 FROM secrets WHERE key = ? LIMIT 1').get(REPO_RIGHTS_SECRET_NAME))
  } catch { credentialStored = false }
  return {
    repo_rights: {
      slug,
      eligible: sw.eligible,
      operator_tools_on: sw.enabled,
      repos: sw.eligible ? listRepoGrants(slug) : [],
      // The NAME of the optional dedicated credential, and whether one is stored. Never a value.
      credential_name: REPO_RIGHTS_SECRET_NAME,
      credential_stored: credentialStored,
    },
  }
}

router.get('/agents/:slug/repo-rights', (req: AuthRequest, res) => {
  const a = agentOr404(req, res)
  if (!a) return
  res.json(repoRightsPayload(a.slug))
})

router.put('/agents/:slug/repo-rights', (req: AuthRequest, res) => {
  if (!adminSessionOr403(req, res)) return
  // Stricter than the other bot settings: the browser cookie itself must be there.
  // An admin's Bearer JWT (a script holding a token) may not hand the bot a repo.
  if (!isBrowserPerson(req)) {
    res.status(403).json({ error: 'Only an admin signed in to the app in the browser can change GitHub repo rights.', code: 'admin_only' })
    return
  }
  const a = agentOr404(req, res)
  if (!a) return
  const body = (req.body ?? {}) as { repo?: unknown; enabled?: unknown }
  if (typeof body.enabled !== 'boolean') {
    res.status(400).json({ error: 'enabled must be true or false' })
    return
  }
  const r = setRepoGrant(a.slug, body.repo, body.enabled, { id: req.user!.id, username: req.user!.username })
  const refused = r.change === 'bot_not_eligible' || r.change === 'bad_repo'
  writeDevOpsAudit({
    bot_slug: a.slug, user_id: req.user!.id, username: req.user!.username, action: 'repo_grant',
    target: r.repo ?? (typeof body.repo === 'string' ? body.repo.slice(0, 200) : null),
    outcome: refused ? 'refused' : 'done', code: r.change,
  })
  if (r.change === 'bot_not_eligible') {
    res.status(400).json({ error: 'Only the built-in Dev bot can be given GitHub repo rights.', code: r.change })
    return
  }
  if (r.change === 'bad_repo') {
    res.status(400).json({ error: 'Name one GitHub repo as owner/name (for example acme/website).', code: r.change })
    return
  }
  if (r.change !== 'unchanged') {
    try {
      logActivity({
        project: 'operationkit',
        event_type: 'decision',
        title: `${a.name}: GitHub repo rights ${r.change === 'granted' ? 'switched on' : 'switched off'} for ${r.repo} by ${req.user!.username}`,
        metadata: { kind: 'dev_ops_repo_grant', slug: a.slug, repo: r.repo, enabled: body.enabled },
      })
    } catch { /* the feed never decides the change */ }
  }
  res.json(repoRightsPayload(a.slug))
})

router.get('/agents/:slug/dev-ops', (req: AuthRequest, res) => {
  const a = agentOr404(req, res)
  if (!a) return
  res.json(devOpsPayload(req, a.slug))
})

router.put('/agents/:slug/dev-ops', (req: AuthRequest, res) => {
  if (!adminSessionOr403(req, res)) return
  const a = agentOr404(req, res)
  if (!a) return
  const enabled = (req.body as { enabled?: unknown } | undefined)?.enabled
  if (typeof enabled !== 'boolean') {
    res.status(400).json({ error: 'enabled must be true or false' })
    return
  }
  const set = setDevOpsSwitch(a.slug, enabled, req.user!.id)
  writeDevOpsAudit({
    bot_slug: a.slug, user_id: req.user!.id, username: req.user!.username, action: 'switch',
    outcome: set ? 'done' : 'refused', code: set ? (enabled ? 'on' : 'off') : 'bot_not_eligible',
  })
  if (!set) {
    res.status(400).json({ error: 'Only the built-in Dev bot has operator tools.', code: 'bot_not_eligible' })
    return
  }
  try {
    logActivity({
      project: 'operationkit',
      event_type: 'decision',
      title: `${a.name}: operator tools turned ${enabled ? 'on' : 'off'} by ${req.user!.username}`,
      metadata: { kind: 'dev_ops_switched', slug: a.slug, enabled },
    })
  } catch { /* the feed never decides the change */ }
  res.json(devOpsPayload(req, a.slug))
})

// ── Workspace access (obj 900797): which workspaces a global bot may work in ──

function workspaceAccessPayload(req: AuthRequest, slug: string) {
  const a = getBotWorkspaceAccess(slug)
  const isAdmin = req.user?.role === 'admin'
  if (isAdmin) {
    let options: { slug: string; name: string }[] = []
    try { options = listWorkspaces().map(w => ({ slug: w.slug, name: w.name })) } catch { options = [] }
    return { access: a, workspace_options: options }
  }
  // A member sees the bot's access only for workspaces they belong to (no other workspace names).
  const mine = callerWorkspaceFilter(req)!
  return {
    access: { ...a, workspaces: a.workspaces.filter(w => mine.has(w)), grants: a.grants.filter(g => mine.has(g.workspace)) },
  }
}

function workspaceAccessError(res: Response, err: unknown): boolean {
  if (err instanceof BotWorkspaceError) {
    res.status(err.status).json({ error: err.message })
    return true
  }
  return false
}

function logAccessChange(req: AuthRequest, a: ChatAgent, action: 'granted' | 'revoked' | 'set', workspaces: string[], detail?: string): void {
  try {
    logActivity({
      project: 'operationkit',
      workspace: workspaces.length === 1 ? workspaces[0] : undefined,
      event_type: 'decision',
      title: action === 'set'
        ? `Workspace access for ${a.name} set to: ${workspaces.join(', ') || 'none'}`
        : `${a.name} ${action} workspace ${workspaces.join(', ')}`,
      detail: detail ?? null,
      metadata: { kind: `bot_workspace_${action}`, slug: a.slug, workspaces, actor: req.user!.username },
    })
  } catch { /* the activity feed is best-effort */ }
}

router.get('/agents/:slug/workspaces', (req: AuthRequest, res) => {
  const a = agentOr404(req, res)
  if (!a) return
  res.json(workspaceAccessPayload(req, a.slug))
})

router.put('/agents/:slug/workspaces', (req: AuthRequest, res) => {
  if (!adminSessionOr403(req, res)) return
  const a = agentOr404(req, res)
  if (!a) return
  try {
    const r = setBotWorkspaces(a.slug, (req.body ?? {}).workspaces, req.user!.username)
    const haOff = reconcileHighAgencyAccess(a.slug, req.user!.username)
    // obj 900972: Full access ends with the workspace it was granted in.
    const faOff = dropFullAccessForRevokedWorkspaces(a.slug, req.user!.username)
    logAccessChange(req, a, 'set', r.access.workspaces, haOff ? 'High Agency switched off: its wake workspace is no longer granted' : undefined)
    res.json({ ...workspaceAccessPayload(req, a.slug), high_agency_switched_off: haOff, full_access_switched_off: faOff })
  } catch (err) {
    if (workspaceAccessError(res, err)) return
    throw err
  }
})

router.post('/agents/:slug/workspaces', (req: AuthRequest, res) => {
  if (!adminSessionOr403(req, res)) return
  const a = agentOr404(req, res)
  if (!a) return
  try {
    const r = grantBotWorkspace(a.slug, (req.body ?? {}).workspace, req.user!.username)
    // Restricting an unrestricted bot can take its High Agency workspace away.
    const haOff = r.restrictedNow ? reconcileHighAgencyAccess(a.slug, req.user!.username) : false
    if (r.changed) logAccessChange(req, a, 'granted', [String(req.body.workspace)], r.restrictedNow ? 'The bot is now restricted to its granted workspaces' : undefined)
    res.status(r.changed ? 201 : 200).json({ ...workspaceAccessPayload(req, a.slug), high_agency_switched_off: haOff })
  } catch (err) {
    if (workspaceAccessError(res, err)) return
    throw err
  }
})

router.delete('/agents/:slug/workspaces/:workspace', (req: AuthRequest, res) => {
  if (!adminSessionOr403(req, res)) return
  const a = agentOr404(req, res)
  if (!a) return
  try {
    const ws = String(req.params.workspace)
    const r = revokeBotWorkspace(a.slug, ws, req.user!.username)
    const haOff = reconcileHighAgencyAccess(a.slug, req.user!.username)
    const faOff = dropFullAccessForRevokedWorkspaces(a.slug, req.user!.username)
    if (r.changed) logAccessChange(req, a, 'revoked', [ws], haOff ? 'High Agency switched off: it woke in this workspace' : undefined)
    res.json({ ...workspaceAccessPayload(req, a.slug), high_agency_switched_off: haOff, full_access_switched_off: faOff })
  } catch (err) {
    if (workspaceAccessError(res, err)) return
    throw err
  }
})

router.get('/agents/:slug', (req: AuthRequest, res) => {
  const a = agentOr404(req, res)
  if (!a) return
  res.json({ agent: agentResponse(a) })
})

router.get('/agents/:slug/messages', (req: AuthRequest, res) => {
  if (req.authVia === 'agent_api_key') {
    res.status(403).json({ error: 'Chat history is private to the person' })
    return
  }
  const a = agentOr404(req, res)
  if (!a) return
  const lane = laneOr404(req, res, a.slug, req.query.thread_id)
  if (!lane) return
  const after = Number(req.query.after) || 0
  // obj 900949: a queue left behind (a restart mid-turn) is picked up the next
  // time the person looks at the lane, so a queued message never waits forever.
  drainLaneQueue({ userId: req.user!.id, username: req.user!.username, agent: a, lane })
  const messages = markActivityMessages(listMessages(req.user!.id, a.slug, { afterId: after, lane }))
  res.json({
    messages,
    ...attachments(req.user!.id, a.slug, messages),
    turn: laneTurnState(req.user!.id, a.slug, lane),
    turn_job: laneTurnJob(req.user!.id, a.slug, lane),
    // obj 901373: "N replies" under every message of this lane that has a thread.
    reply_threads: replyThreadsForLane(req.user!.id, a.slug, lane),
    ...threadActivity(req.user!.id, a.slug, lane),
  })
})

/**
 * obj 902646: the main conversation also lists its reply threads as recent
 * activity (a pointer per thread, never the thread's messages). Main only: a
 * named side thread and a reply thread are answered exactly as before.
 */
function threadActivity(userId: number, slug: string, lane: ChatLane): { thread_activity?: ReturnType<typeof replyThreadActivityForLane> } {
  return lane.kind === 'main' ? { thread_activity: replyThreadActivityForLane(userId, slug, lane) } : {}
}

/**
 * obj 902646: opening a reply thread reads it. The thread's unread mark in the
 * main chat clears and its replies leave the bot's unread badge. Reply threads
 * only: a named side thread is read with the bot, as before (404 here).
 */
router.post('/agents/:slug/threads/:id/read', (req: AuthRequest, res) => {
  if (req.authVia === 'agent_api_key') {
    res.status(403).json({ error: 'Chat history is private to the person' })
    return
  }
  const a = agentOr404(req, res)
  if (!a) return
  if (!markReplyThreadRead(req.user!.id, a.slug, Number(req.params.id))) {
    res.status(404).json({ error: 'Thread not found' })
    return
  }
  res.json({ ok: true })
})

/**
 * Reply in thread (obj 901373): the thread on ONE message of this person's chat
 * with this bot, created on first use. The thread is a lane like any side
 * thread — read it with GET /messages?thread_id=<id> and post into it with
 * POST /messages { thread_id } — it is just never listed in the lane strip.
 */
router.post('/agents/:slug/messages/:id/thread', (req: AuthRequest, res) => {
  if (req.authVia === 'agent_api_key') {
    res.status(403).json({ error: 'Chat history is private to the person' })
    return
  }
  const a = agentOr404(req, res)
  if (!a) return
  try {
    const r = openReplyThread(req.user!.id, a.slug, Number(req.params.id))
    const parent = getMessage(req.user!.id, a.slug, r.parent.id)
    res.status(r.created ? 201 : 200).json({ thread: r.thread, parent, ...attachments(req.user!.id, a.slug, parent ? [parent] : []) })
  } catch (err) {
    threadError(res, err)
  }
})

// ── follow-ups the bot set for itself (obj 901392) ──

/** The caller's own follow-ups with this bot: what still waits, and the log of what fired / was cancelled / dropped. */
router.get('/agents/:slug/followups', (req: AuthRequest, res) => {
  if (req.authVia === 'agent_api_key') {
    res.status(403).json({ error: 'Follow-ups belong to a person\'s chat with the bot.' })
    return
  }
  const a = agentOr404(req, res)
  if (!a) return
  res.json({ followups: followupLog(req.user!.id, a.slug, Number(req.query.limit) || 30), enabled: followupsEnabled() })
})

/** The person's Cancel on a waiting follow-up. Only their own, only while it still waits. */
router.delete('/agents/:slug/followups/:id', (req: AuthRequest, res) => {
  if (req.authVia === 'agent_api_key') {
    res.status(403).json({ error: 'Follow-ups are cancelled by the person in the Bots page.' })
    return
  }
  const a = agentOr404(req, res)
  if (!a) return
  const id = Number(req.params.id)
  const row = Number.isInteger(id) && id > 0 ? cancelFollowup({ userId: req.user!.id, slug: a.slug, id, by: 'person' }) : null
  if (!row) {
    // Someone else's, already fired, or never existed: one answer for all three.
    res.status(404).json({ error: 'No waiting follow-up with that id' })
    return
  }
  res.json({ followup: followupInfo(row) })
})

/**
 * Stop the turn running in this lane (obj 900949). Messages already queued are
 * kept and delivered next; `drop_queued: true` discards them as well, and the
 * client only sends it after the person confirmed.
 */
router.post('/agents/:slug/stop', (req: AuthRequest, res) => {
  if (req.authVia === 'agent_api_key') {
    res.status(403).json({ error: 'Use the MCP tools to work with agents from another AI client' })
    return
  }
  const a = agentOr404(req, res)
  if (!a) return
  const lane = laneOr404(req, res, a.slug, req.body?.thread_id)
  if (!lane) return
  const r = stopTurn(req.user!.id, a.slug, lane, { dropQueued: req.body?.drop_queued === true })
  res.json({ stopped: r.stopped, dropped: r.dropped, turn: { running: r.running, queued: r.queued, held: r.held } })
})

/**
 * obj 901488: the person confirmed the messages that were held when they
 * pressed Stop. They are delivered now, in the order they were sent.
 */
router.post('/agents/:slug/queued/release', (req: AuthRequest, res) => {
  if (req.authVia === 'agent_api_key') {
    res.status(403).json({ error: 'Use the MCP tools to work with agents from another AI client' })
    return
  }
  const a = agentOr404(req, res)
  if (!a) return
  const lane = laneOr404(req, res, a.slug, req.body?.thread_id)
  if (!lane) return
  const released = releaseHeldMessages(req.user!.id, a.slug, lane)
  drainLaneQueue({ userId: req.user!.id, username: req.user!.username, agent: a, lane })
  res.json({ released, turn: laneTurnState(req.user!.id, a.slug, lane) })
})

/**
 * obj 901488: remove ONE queued message before the bot sees it. 409 when the
 * bot already picked it up (or it was never queued): nothing is deleted then.
 */
router.delete('/agents/:slug/queued/:id', (req: AuthRequest, res) => {
  if (req.authVia === 'agent_api_key') {
    res.status(403).json({ error: 'Chat history is private to the person' })
    return
  }
  const a = agentOr404(req, res)
  if (!a) return
  const r = removeQueuedMessage(req.user!.id, a.slug, Number(req.params.id))
  if (!r.removed || !r.lane) {
    res.status(409).json({ error: 'That message is no longer waiting. The bot already picked it up.', code: 'not_queued' })
    return
  }
  res.json({ ok: true, removed: Number(req.params.id), turn: laneTurnState(req.user!.id, a.slug, r.lane) })
})

// ── side threads / concurrent task lanes (obj 900370) ──

router.get('/agents/:slug/threads', (req: AuthRequest, res) => {
  if (req.authVia === 'agent_api_key') {
    res.status(403).json({ error: 'Chat history is private to the person' })
    return
  }
  const a = agentOr404(req, res)
  if (!a) return
  const threads = listThreads(req.user!.id, a.slug, { includeArchived: req.query.archived === '1' })
  res.json({ threads, max_open: maxThreadsPerBot() })
})

router.post('/agents/:slug/threads', (req: AuthRequest, res) => {
  if (req.authVia === 'agent_api_key') {
    res.status(403).json({ error: 'Chat history is private to the person' })
    return
  }
  const a = agentOr404(req, res)
  if (!a) return
  try {
    res.status(201).json({ thread: createThread(req.user!.id, a.slug, (req.body ?? {}).title) })
  } catch (err) {
    threadError(res, err)
  }
})

router.patch('/agents/:slug/threads/:id', (req: AuthRequest, res) => {
  if (req.authVia === 'agent_api_key') {
    res.status(403).json({ error: 'Chat history is private to the person' })
    return
  }
  const a = agentOr404(req, res)
  if (!a) return
  const b = (req.body ?? {}) as Record<string, unknown>
  try {
    res.json({ thread: updateThread(req.user!.id, a.slug, Number(req.params.id), { title: b.title, pinned: b.pinned, archived: b.archived }) })
  } catch (err) {
    threadError(res, err)
  }
})

/**
 * Delete a side thread outright. The lane's messages and images go with it; the
 * main conversation is not read or written by this path at all.
 */
router.delete('/agents/:slug/threads/:id', (req: AuthRequest, res) => {
  if (req.authVia === 'agent_api_key') {
    res.status(403).json({ error: 'Chat history is private to the person' })
    return
  }
  const a = agentOr404(req, res)
  if (!a) return
  const lane = laneOr404(req, res, a.slug, req.params.id)
  if (!lane) return
  const removed = clearChat(req.user!.id, a.slug, lane)
  deleteThread(req.user!.id, a.slug, Number(req.params.id))
  res.json({ ok: true, removed })
})

/**
 * obj 902617: after a paste was redacted, put a masked form in the lane for each
 * value so the person can save it securely. Names only; never fatal.
 */
function offerSecretForms(userId: number, slug: string, lane: ChatLane, names: string[]): void {
  const ws = workspaceFor(userId, slug)
  for (const name of names.slice(0, 3)) {
    try {
      const row = createChatSecretRequest({
        userId, slug, lane, workspace: ws, origin: 'pasted',
        raw: { name, label: 'Save the key you pasted', description: 'Something in your message looked like a key, so it was removed before the agent saw it. Paste it here to save it securely instead.' },
      })
      if ('error' in row) continue
      addMessage(userId, slug, { role: 'tool', content: `Something in this message looked like a key, so it was removed before the agent saw it ([REDACTED:${name}]). A secure form to save it as ${row.name} is below; nobody should paste it into the chat again.`, provider: null, model: null, tool_name: 'request_secret', meta: { ok: true, kind: 'secret_paste_offer', secret_request_id: row.id } }, [], lane)
    } catch (err) {
      console.warn('[agent-chat] could not offer a secret form:', err instanceof Error ? err.message : 'unknown')
    }
  }
}

router.post('/agents/:slug/messages', async (req: AuthRequest, res) => {
  if (req.authVia === 'agent_api_key') {
    res.status(403).json({ error: 'Use the MCP tools to work with agents from another AI client' })
    return
  }
  const a = agentOr404(req, res)
  if (!a) return
  const lane = laneOr404(req, res, a.slug, req.body?.thread_id)
  if (!lane) return
  const typed = typeof req.body?.text === 'string' ? req.body.text.trim() : ''
  // obj 902617: a key pasted as a message is cut out HERE, before it is stored,
  // queued, logged or shown to the model; the person is offered a masked form
  // to save it properly instead. The value itself is dropped.
  const pasted = typed ? redactChatPaste(typed, pendingNamesInLane(req.user!.id, a.slug, lane)) : { text: typed, names: [] as string[] }
  const text = pasted.text
  let images: IncomingAttachment[]
  try {
    const rawAttachments =
      req.body?.images !== undefined && req.body?.attachments !== undefined
        ? (Array.isArray(req.body.images) && Array.isArray(req.body.attachments)
            ? [...req.body.images, ...req.body.attachments]
            : req.body.images)
        : (req.body?.images ?? req.body?.attachments)
    images = parseIncomingAttachments(rawAttachments)
  } catch (err) {
    res.status(400).json({ error: err instanceof ImageRejected ? err.message : 'That attachment could not be read.' })
    return
  }
  // obj 901488: Continue on a step-limit answer. The server writes the text.
  const rawContinue = req.body?.continue_from
  if (rawContinue !== undefined && rawContinue !== null && !(Number.isInteger(rawContinue) && rawContinue > 0)) {
    res.status(400).json({ error: 'continue_from must be a message id' })
    return
  }
  const continueFrom = typeof rawContinue === 'number' ? rawContinue : undefined
  // A pasted screenshot on its own is a perfectly good message, so text is only
  // required when nothing is attached.
  if (!continueFrom && !text && images.length === 0) {
    res.status(400).json({ error: 'text is required' })
    return
  }
  if (text.length > 8000) {
    res.status(400).json({ error: 'Message is too long (8,000 characters max)' })
    return
  }
  // obj 900977: the client's idempotency key. Optional (older clients, scripts);
  // a malformed one is refused rather than stored.
  const rawId = req.body?.client_msg_id
  if (rawId !== undefined && rawId !== null && (typeof rawId !== 'string' || !CLIENT_MSG_ID_RE.test(rawId))) {
    res.status(400).json({ error: 'client_msg_id must be 8-64 letters, digits, "-" or "_"' })
    return
  }
  const clientMsgId = typeof rawId === 'string' ? rawId : undefined
  // obj 901870: a dictated message. Voice is an input method, never an
  // approval: one that names a hard stop (money, credentials, Cloudflare DNS /
  // Access, a deploy) is refused here and nothing is stored or run.
  const rawInput = req.body?.input
  if (rawInput !== undefined && rawInput !== null && rawInput !== 'typed' && rawInput !== VOICE_INPUT) {
    res.status(400).json({ error: 'input must be "voice" or "typed"' })
    return
  }
  const voice = rawInput === VOICE_INPUT
  const voiceStop = voice && !continueFrom ? voiceHardStop(text) : null
  if (voiceStop) {
    res.status(409).json({ error: voiceHardStopRefusal(voiceStop), code: VOICE_HARD_STOP_CODE, hard_stop: voiceStop.key })
    return
  }
  // obj 902671: a reply the person addressed to a pending proposed breakdown.
  // It is an ordinary message in the same chat; the server only checks that the
  // proposal is this lane's own and still pending, keeps the person's hand edits
  // as its current content, and tags the message so the bot is shown that
  // content. It files nothing and is never an approval.
  let proposalReplyId: number | undefined
  const rawReply = req.body?.proposal_reply
  if (rawReply !== undefined && rawReply !== null) {
    const reply = (typeof rawReply === 'object' ? rawReply : {}) as { id?: unknown; proposal?: unknown }
    if (!isBrowserPerson(req)) {
      res.status(403).json({ error: 'Only the person, signed in to the app, can reply to a proposed breakdown' })
      return
    }
    if (continueFrom || !text) {
      res.status(400).json({ error: 'A reply to proposed work needs your words: say what to change' })
      return
    }
    const check = proposalForLane(getDb() as never, Number(reply.id), { userId: req.user!.id, agentSlug: a.slug, threadId: lane.kind === 'thread' ? lane.id : null })
    if (!check.ok) {
      res.status(check.code === 'not_found' ? 404 : 409).json({ error: check.error, code: `proposal_${check.code}` })
      return
    }
    saveReplyDraft(getDb() as never, check.row.id, reply.proposal)
    proposalReplyId = check.row.id
  }
  // obj 901329: a response that closes before we answer (tab closed, page
  // reloaded, network blip, the client's own 240s UI timeout, a proxy hanging
  // up) is NOT the person pressing Stop. The turn is never bound to this
  // request: it runs to the end and stores its answer, which the person sees
  // when they come back. Only POST /agents/:slug/stop cancels a turn.
  let disconnectedAt: number | null = null
  const startedAt = Date.now()
  const where = `user=${req.user!.id} bot=${a.slug} lane=${lane.kind === 'main' ? 'main' : `thread:${lane.id}`}`
  res.on('close', () => {
    if (res.writableEnded) return
    disconnectedAt = Date.now()
    console.warn(`[agent-chat] disconnect: response closed mid-turn after ${disconnectedAt - startedAt}ms (${where}) — not a Stop; the turn keeps running`)
  })
  try {
    // obj 900949: a lane that is busy QUEUES the message (202) instead of
    // refusing it; the turn that follows the running one delivers it, in order.
    // obj 901393: the server's own stamp of "the owner typed this in the browser",
    // from how THIS request authenticated — never from the body.
    const ownerBrowser = isBrowserAdmin(req)
    // obj 902772: a new top-level question from the bot chat composer opens its
    // own reply thread automatically; the bot's reply posts inside that thread.
    const autoThread = req.body?.auto_thread === true && lane.kind === 'main' && !continueFrom && !proposalReplyId
    if (pasted.names.length && !autoThread) offerSecretForms(req.user!.id, a.slug, lane, pasted.names)
    const r = await submitMessage({
      userId: req.user!.id,
      username: req.user!.username,
      agent: a,
      text,
      images,
      lane,
      clientMsgId,
      continueFrom,
      sendAgain: req.body?.send_again === true,
      ownerBrowser,
      voice,
      proposalReplyId,
      autoThread,
      onAutoThreadCreated: autoThread && pasted.names.length ? threadLane => offerSecretForms(req.user!.id, a.slug, threadLane, pasted.names) : undefined,
      responseGone: () => disconnectedAt !== null,
      browserSession: isBrowserPerson(req),
    })
    if (disconnectedAt !== null) {
      console.log(`[agent-chat] disconnect: turn finished ${Date.now() - disconnectedAt}ms after the response closed (${where}); ${r.messages.length} row(s) stored for the person to see on return`)
      return
    }
    // obj 901491: 202 + `background` = the turn is still working and carries on
    // server-side; this request does not wait for it (so no proxy ever times it
    // out). Its tool lines and its answer land in the lane as they happen.
    res.status(r.queued || r.background ? 202 : 200).json({
      messages: r.messages,
      ...attachments(req.user!.id, a.slug, r.messages),
      queued: r.queued,
      ...(r.background ? { background: true } : {}),
      ...(r.autoThread ? { auto_thread: r.autoThread } : {}),
      // obj 900977 / 901488: true when this message was already accepted (same
      // id, same Continue press, or the same text again with nothing between) —
      // nothing new was added or run. `duplicate_state` says where it stands.
      ...(r.duplicate ? { duplicate: true, duplicate_state: r.duplicateState, duplicate_by: r.duplicateBy } : {}),
      turn: laneTurnState(req.user!.id, a.slug, lane),
      turn_job: laneTurnJob(req.user!.id, a.slug, lane),
      reply_threads: replyThreadsForLane(req.user!.id, a.slug, lane),
      ...threadActivity(req.user!.id, a.slug, lane),
    })
  } catch (err) {
    if (disconnectedAt !== null) {
      console.warn(`[agent-chat] disconnect: turn ended with an error after the response closed (${where}):`, err instanceof Error ? err.message : err)
      return
    }
    if (err instanceof ChatBusyError) {
      res.status(409).json({ error: err.message })
      return
    }
    if (err instanceof ChatContinueError) {
      res.status(err.status).json({ error: err.message, code: 'nothing_to_continue' })
      return
    }
    if (err instanceof ChatUnavailableError) {
      // No seat could answer (obj 900624): a real error status the UI shows as
      // "message not sent", not a 200 with an error row in the transcript.
      res.setHeader('Retry-After', '30')
      res.status(err.status).json({ error: err.message, code: 'ai_unavailable', reason: err.reason, messages: err.messages })
      return
    }
    console.error('[agent-chat] turn failed:', err instanceof Error ? err.message : err)
    res.status(500).json({ error: 'The chat failed. Try again.' })
  }
})

router.delete('/agents/:slug/messages', (req: AuthRequest, res) => {
  if (req.authVia === 'agent_api_key') {
    res.status(403).json({ error: 'Chat history is private to the person' })
    return
  }
  const slug = String(req.params.slug)
  const lane = laneOr404(req, res, slug, req.query.thread_id)
  if (!lane) return
  const removed = clearChat(req.user!.id, slug, lane)
  res.json({ ok: true, removed })
})

/**
 * One attached image (obj 900157). Strictly the person who attached it: the
 * same per-person rule the messages follow. Served with nosniff + a locked-down
 * CSP and never as an attachment download, so a stored byte string can't be
 * talked into executing in the app's origin.
 */
router.get('/attachments/:id', (req: AuthRequest, res) => {
  const id = Number(req.params.id)
  const a = Number.isInteger(id) ? getAttachment(id) : null
  if (!a || a.user_id !== req.user!.id) {
    res.status(404).json({ error: 'Attachment not found' })
    return
  }
  const safeName = a.name.replace(/["\r\n]/g, '')
  const forceDownload = req.query.download === '1' || req.query.download === 'true'
  const disposition = forceDownload || !isImageMediaType(a.media_type) ? 'attachment' : 'inline'
  res.set({
    'Content-Type': a.media_type,
    'Content-Length': String(a.bytes.length),
    'Content-Disposition': `${disposition}; filename="${safeName}"`,
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; sandbox",
    'Cache-Control': 'private, max-age=3600',
  })
  res.end(a.bytes)
})

/**
 * One card_browser screenshot (obj 901027 security review). Same per-person
 * ownership rule as /attachments/:id: only the person who was chatting with
 * the bot when the shot was taken may fetch it — never the raw base64 inline
 * in a tool result.
 */
router.get('/sandbox-screenshots/:id', (req: AuthRequest, res) => {
  const id = Number(req.params.id)
  const s = Number.isInteger(id) ? getSandboxScreenshot(id) : null
  if (!s || s.user_id !== req.user!.id) {
    res.status(404).json({ error: 'Screenshot not found' })
    return
  }
  res.set({
    'Content-Type': s.media_type,
    'Content-Length': String(s.bytes.length),
    'Content-Disposition': 'inline; filename="screenshot.png"',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; sandbox",
    'Cache-Control': 'private, max-age=3600',
  })
  res.end(s.bytes)
})

// ── drafts: only the owning person, only from a signed-in browser ──

function ownDraft(req: AuthRequest, res: Response): DraftRow | null {
  const d = getDraft(Number(req.params.id))
  if (!d || d.user_id !== req.user!.id) {
    res.status(404).json({ error: 'Draft not found' })
    return null
  }
  return d
}

router.put('/drafts/:id', (req: AuthRequest, res) => {
  const d = ownDraft(req, res)
  if (!d) return
  if (d.status !== 'draft') {
    res.status(409).json({ error: `This draft is already ${d.status}` })
    return
  }
  const b = (req.body ?? {}) as Record<string, unknown>
  const pick = (k: string, cur: string) => (typeof b[k] === 'string' ? (b[k] as string) : cur)
  let payload: EmailDraft | EventDraft
  if (d.kind === 'email') {
    const p = d.payload as EmailDraft
    payload = { ...p, to: pick('to', p.to), subject: pick('subject', p.subject), body: pick('body', p.body) }
  } else {
    const p = d.payload as EventDraft
    payload = { ...p, title: pick('title', p.title), start: pick('start', p.start), end: pick('end', p.end) }
    if (Number.isNaN(Date.parse(payload.start)) || Number.isNaN(Date.parse(payload.end))) {
      res.status(400).json({ error: 'start/end must be valid dates' })
      return
    }
  }
  getDb().prepare("UPDATE agent_chat_drafts SET payload = ?, updated_at = datetime('now') WHERE id = ?").run(JSON.stringify(payload), d.id)
  res.json({ draft: getDraft(d.id) })
})

// A click in flight per draft: a double-click must not send twice.
const draftsInFlight = new Set<number>()

/**
 * The person's Send / "Add to calendar" click (obj 901331): the ONLY path that
 * delivers a draft. Signed-in browser of the draft's own person only; agent
 * keys and tools can never reach it. A Google draft is sent from the clicking
 * person's own account, and only if it is still the account it was made for.
 */
router.post('/drafts/:id/send', async (req: AuthRequest, res) => {
  if (!isBrowserPerson(req)) {
    res.status(403).json({ error: 'Only the person, signed in to the app, can send a draft' })
    return
  }
  const d = ownDraft(req, res)
  if (!d) return
  if (d.status !== 'draft') {
    res.status(409).json({ error: `This draft is already ${d.status}` })
    return
  }
  if (draftsInFlight.has(d.id)) {
    res.status(409).json({ error: 'This draft is already being sent' })
    return
  }
  const delivery = resolveDelivery(req.user!.id, d.connector)
  if (!delivery) {
    res.status(409).json({ error: d.kind === 'email' ? 'The email account this draft was made for is not connected any more' : 'The calendar this draft was made for is not connected any more' })
    return
  }
  draftsInFlight.add(d.id)
  try {
    if (d.kind === 'email') {
      await delivery.sendEmail(d.payload as EmailDraft)
      setDraftStatus(d.id, 'sent')
    } else {
      await delivery.addEvent(d.payload as EventDraft)
      setDraftStatus(d.id, 'added')
    }
  } catch (err) {
    res.status(502).json({ error: err instanceof Error ? err.message : String(err) })
    return
  } finally {
    draftsInFlight.delete(d.id)
  }
  res.json({ draft: getDraft(d.id) })
})

router.post('/drafts/:id/discard', async (req: AuthRequest, res) => {
  const d = ownDraft(req, res)
  if (!d) return
  if (d.status !== 'draft') {
    res.status(409).json({ error: `This draft is already ${d.status}` })
    return
  }
  // Also remove the copy in the Gmail Drafts folder. Best effort: the chat draft
  // is discarded either way, and a leftover Gmail draft never sends by itself.
  if (d.kind === 'email' && (d.payload as EmailDraft).remote_id && isBrowserPerson(req)) {
    try { await resolveDelivery(req.user!.id, d.connector)?.discardEmail(d.payload as EmailDraft) } catch { /* left in Gmail Drafts */ }
  }
  setDraftStatus(d.id, 'discarded')
  res.json({ draft: getDraft(d.id) })
})

// ── install settings (admin) ──

router.put('/settings', (req: AuthRequest, res) => {
  if (req.user?.role !== 'admin') {
    res.status(403).json({ error: 'Admins only' })
    return
  }
  const b = (req.body ?? {}) as { demo?: unknown; default_provider?: unknown }
  if (b.demo !== undefined) {
    const on = b.demo === true
    const before = readSetting(getDb(), 'agent_chat_demo')
    setSetting('agent_chat_demo', on ? '1' : '0')
    recordSettingChange(getDb(), {
      key: 'agent_chat_demo', oldValue: before, newValue: on ? '1' : '0',
      actor: `user:${req.user.id}`, actorUserId: req.user.id, via: 'PUT /api/agent-chat/settings',
    })
    if (on) {
      try {
        seedDemoKnowledge()
      } catch (err) {
        res.status(500).json({ error: `Could not copy the demo notes into the knowledge base: ${err instanceof Error ? err.message : err}` })
        return
      }
    }
  }
  if (b.default_provider !== undefined) {
    const p = typeof b.default_provider === 'string' ? b.default_provider : ''
    if (p && !(CHAT_PROVIDERS as readonly string[]).includes(p)) {
      res.status(400).json({ error: `default_provider must be one of ${CHAT_PROVIDERS.join(', ')} (or empty for automatic)` })
      return
    }
    const before = readSetting(getDb(), 'agent_chat_default_provider')
    setSetting('agent_chat_default_provider', p)
    recordSettingChange(getDb(), {
      key: 'agent_chat_default_provider', oldValue: before, newValue: p,
      actor: `user:${req.user.id}`, actorUserId: req.user.id, via: 'PUT /api/agent-chat/settings',
    })
  }
  res.json({ demo: isDemoOn(), default_provider: installDefaultProvider() })
})

export default router
