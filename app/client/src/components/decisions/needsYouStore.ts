import { useEffect, useMemo, useSyncExternalStore } from 'react'
import {
  botLiveLine,
  botLiveState,
  type BotStatusEntry,
  type BotStatusResponse,
  type HumanBlockersBreakdown,
} from '@operationkit/shared'
import { api } from '../../lib/api'
import { subscribeServerMessages } from '../../hooks/useWebSocket'
import { NEEDS_YOU_CHANGED_EVENT } from './DecisionQA'
import { LOOPS_CHANGED_EVENT } from '../loops/loops-api'

/* ONE source for every "Needs you" number (obj 902546, extended in L-27 A5+C4(A)).

   - Both server reads live here: GET /decisions/queue/count (the nav badge +
     per-bot counts, now workspace-scoped and counting all true human blockers:
     open decisions + Needs access + blocking card asks + unstick_stage='person'
     loops, excluding Ready to close loops) and GET /agent-chat/bot-status
     (workspace-scoped live lines and card counts).
   - `markDecisionAnswered(id)` runs BEFORE the decide call goes out, so every
     badge that counted that decision drops in the same render while preserving
     any non-decision blockers. A failed call calls `unmarkDecisionAnswered(id)`
     and the count comes back.
   - Answered ids are subtracted from every response, so a poll that started
     before the answer cannot put the old number back.
   - Out-of-order replies: a reply older than the one already shown for a
     workspace key is dropped.
   - Snapshots are keyed by normalized workspace ('' = All workspaces, or a
     single workspace slug), so switching workspaces in the top/sidebar
     switcher updates Needs you, Feed, Board, BotSidebar, and ConversationHeader
     in lockstep. */

export const NEEDS_YOU_POLL_MS = 30_000
/** How long an answered id is kept even if the server never confirms it (a slow or failed read). */
export const ANSWERED_TTL_MS = 5 * 60_000

export function normalizeNeedsYouWorkspace(workspace?: string | null): string {
  const ws = workspace?.trim() ?? ''
  return ws && ws !== 'all' ? ws : ''
}

export interface NeedsYouHookOptions {
  workspace?: string | null
  pollMs?: number
}

function parseHookOptions(opts?: number | NeedsYouHookOptions): { workspace: string; pollMs: number } {
  if (typeof opts === 'number') return { workspace: '', pollMs: opts }
  return {
    workspace: normalizeNeedsYouWorkspace(opts?.workspace),
    pollMs: opts?.pollMs ?? NEEDS_YOU_POLL_MS,
  }
}

interface QueueSnapshot {
  count: number
  /** Absent on an older server. */
  ids: number[] | null
  /** obj 902547: which agent (chat slug) each listed decision is about; null = no listed agent. */
  botOf?: Record<string, string | null> | null
  /** obj 902547: the server's per-agent counts, used only when `botOf` is absent. */
  byBot?: Record<string, number> | null
  /** L-27 A5+C4(A): non-decision true human blockers included in `count` (0 on older servers). */
  blockersCount?: number
  /** L-27 A5+C4(A): non-decision true human blockers per chat bot slug. */
  blockersByBot?: Record<string, number> | null
  /** L-27 A5+C4(A): non-decision true human blockers not tied to a listed chat bot. */
  blockersOther?: number
  /** L-27 A5+C4(A): optional breakdown by blocker category. */
  breakdown?: HumanBlockersBreakdown | null
  /** Request sequence this reply belongs to. */
  seq: number
  /** When the request went out (ms). */
  startedAt: number
}

interface BotSnapshot {
  status: BotStatusResponse
  seq: number
  startedAt: number
}

interface Answered {
  /** When the person answered (ms). */
  at: number
  /** Request seq issued AFTER the answer was confirmed; a reply at or past it may forget the id. */
  confirmedSeq: number | null
}

export interface NeedsYouState {
  queue: QueueSnapshot | null
  bot: BotSnapshot | null
  queueByWs?: Record<string, QueueSnapshot>
  botByWs?: Record<string, BotSnapshot>
  answered: ReadonlyMap<number, Answered>
}

let state: NeedsYouState = { queue: null, bot: null, queueByWs: {}, botByWs: {}, answered: new Map() }
const subscribers = new Set<() => void>()
let seq = 0

function emit(next: NeedsYouState): void {
  state = next
  for (const fn of [...subscribers]) fn()
}

function subscribe(fn: () => void): () => void {
  subscribers.add(fn)
  return () => {
    subscribers.delete(fn)
  }
}

function getState(): NeedsYouState {
  return state
}

function queueSnapshotFor(s: NeedsYouState, workspace?: string | null): QueueSnapshot | null {
  const key = normalizeNeedsYouWorkspace(workspace)
  if (s.queueByWs && key in s.queueByWs) return s.queueByWs[key]
  return key === '' ? s.queue : null
}

function botSnapshotFor(s: NeedsYouState, workspace?: string | null): BotSnapshot | null {
  const key = normalizeNeedsYouWorkspace(workspace)
  if (s.botByWs && key in s.botByWs) return s.botByWs[key]
  return key === '' ? s.bot : null
}

/** Answered ids still hiding something, minus the expired ones. */
function liveAnswered(now = Date.now()): Map<number, Answered> {
  const out = new Map<number, Answered>()
  for (const [id, a] of state.answered) if (now - a.at < ANSWERED_TTL_MS) out.set(id, a)
  return out
}

/** Forget answered ids the server has caught up on (a read issued after the confirm no longer lists them). */
function settle(answered: Map<number, Answered>, replySeq: number, stillListed: (id: number) => boolean): Map<number, Answered> {
  for (const [id, a] of answered) {
    if (a.confirmedSeq != null && replySeq >= a.confirmedSeq && !stillListed(id)) answered.delete(id)
  }
  return answered
}

// ── derived numbers (pure; exported for tests) ──────────────────────────────

/**
 * The nav badge: open decisions the person can answer (minus ones just answered
 * here) plus non-decision true human blockers (Needs access, blocking card asks,
 * unstick_stage='person' loops) in the requested workspace scope.
 */
export function deriveQueueCount(s: NeedsYouState, workspace?: string | null): number | null {
  const q = queueSnapshotFor(s, workspace)
  if (!q) return null
  const blockers = q.blockersCount ?? 0
  if (q.ids) return q.ids.filter(id => !s.answered.has(id)).length + blockers
  // Older server (no ids): subtract answers made after that read went out.
  let n = q.count
  for (const a of s.answered.values()) if (a.at >= q.startedAt) n--
  return Math.max(0, n)
}

/** Non-decision true human blockers count in scope (0 on older servers). */
export function deriveBlockersCount(s: NeedsYouState, workspace?: string | null): number {
  return queueSnapshotFor(s, workspace)?.blockersCount ?? 0
}

export interface NeedsYouSplit {
  /** Total true human blockers (decisions + non-decision blockers) per chat bot slug. */
  byBot: Record<string, number>
  /** True human blockers about no listed agent (unowned, outside bots). */
  other: number
}

/**
 * obj 902547 + L-27 A5+C4(A): the badge's true human blockers split by agent.
 * Built from the SAME visible decision ids + non-decision blockers as
 * {@link deriveQueueCount}, so a decision answered here leaves its agent's
 * share at once and `sum(byBot) + other` is always the badge number.
 */
export function deriveQueueSplit(s: NeedsYouState, workspace?: string | null): NeedsYouSplit {
  const out: NeedsYouSplit = { byBot: {}, other: 0 }
  const q = queueSnapshotFor(s, workspace)
  if (!q) return out
  if (q.ids && q.botOf) {
    for (const id of q.ids) {
      if (s.answered.has(id)) continue
      const bot = q.botOf[String(id)] ?? null
      if (bot) out.byBot[bot] = (out.byBot[bot] ?? 0) + 1
      else out.other++
    }
    for (const [bot, n] of Object.entries(q.blockersByBot ?? {})) {
      if (n > 0) out.byBot[bot] = (out.byBot[bot] ?? 0) + n
    }
    out.other += q.blockersOther ?? 0
    return out
  }
  // No per-decision split (older server): the server's counts, any gap is "other".
  const total = deriveQueueCount(s, workspace) ?? 0
  let given = 0
  for (const [bot, n] of Object.entries(q.byBot ?? {})) {
    out.byBot[bot] = n
    given += n
  }
  out.other = Math.max(0, total - given)
  return out
}

/** obj 902783: open decision ids per chat bot slug, from the SAME visible ids as {@link deriveQueueSplit}. */
export function deriveQueueIdsByBot(s: NeedsYouState, workspace?: string | null): Record<string, number[]> {
  const out: Record<string, number[]> = {}
  const q = queueSnapshotFor(s, workspace)
  if (!q?.ids || !q.botOf) return out
  for (const id of q.ids) {
    if (s.answered.has(id)) continue
    const bot = q.botOf[String(id)] ?? null
    if (bot) (out[bot] ??= []).push(id)
  }
  return out
}

function cardsCleared(entry: BotStatusEntry, answered: ReadonlyMap<number, Answered>): string[] {
  const out: string[] = []
  for (const [card, ids] of Object.entries(entry.decision_cards ?? {})) {
    if (ids.length > 0 && ids.every(id => answered.has(id))) out.push(card)
  }
  return out
}

/** Bot status with every card whose only open decisions were just answered taken out of Needs you. */
export function deriveBotStatus(s: NeedsYouState, workspace?: string | null): BotStatusResponse | null {
  const snap = botSnapshotFor(s, workspace)
  if (!snap) return null
  const status = snap.status
  if (s.answered.size === 0) return status
  const gone = new Set<string>()
  const bots: Record<string, BotStatusEntry> = {}
  let changed = false
  for (const [slug, entry] of Object.entries(status.bots)) {
    const cleared = cardsCleared(entry, s.answered)
    if (!cleared.length) {
      bots[slug] = entry
      continue
    }
    changed = true
    for (const c of cleared) gone.add(c)
    const decisionCards = { ...(entry.decision_cards ?? {}) }
    for (const c of cleared) delete decisionCards[c]
    const counts = { ...entry.counts, needs_you: Math.max(0, entry.counts.needs_you - cleared.length) }
    const focusGone = entry.focus_id != null && cleared.includes(String(entry.focus_id))
    bots[slug] = {
      ...entry,
      counts,
      decision_cards: decisionCards,
      // The status dot and "Needs you on #…" line follow the count (same rule the server uses).
      state: entry.state === 'running' ? 'running' : botLiveState(counts),
      line: entry.state === 'waiting' ? botLiveLine(counts, focusGone || entry.focus_id == null ? null : { id: entry.focus_id }) : entry.line,
    }
  }
  if (!changed) return status
  return { ...status, bots, needs_you_total: Math.max(0, status.needs_you_total - gone.size) }
}

// ── reads ───────────────────────────────────────────────────────────────────

function queueCountPath(workspace: string): string {
  return workspace ? `/decisions/queue/count?workspace=${encodeURIComponent(workspace)}` : '/decisions/queue/count'
}

function botStatusPath(workspace: string): string {
  return workspace ? `/agent-chat/bot-status?workspace=${encodeURIComponent(workspace)}` : '/agent-chat/bot-status'
}

function parseNumberMap(raw: unknown): Record<string, number> | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const out: Record<string, number> = {}
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === 'number' && Number.isFinite(v)) out[k] = v
  }
  return out
}

export async function refreshNeedsYouQueue(workspace?: string | null): Promise<void> {
  const key = normalizeNeedsYouWorkspace(workspace)
  const mySeq = ++seq
  const startedAt = Date.now()
  try {
    const r = await api.get<{
      count?: unknown
      ids?: unknown
      bot_of?: unknown
      by_bot?: unknown
      blockers_count?: unknown
      blockers_by_bot?: unknown
      blockers_other?: unknown
      breakdown?: unknown
    }>(queueCountPath(key))
    // A non-queue reply (older server, empty stub) leaves the store unchanged, just like refreshBotStatus.
    if (!r || typeof r !== 'object' || typeof r.count !== 'number') return
    const prev = state.queueByWs?.[key] ?? (key === '' ? state.queue : null)
    // A newer reply already landed for this workspace: this one is stale.
    if (prev && prev.seq > mySeq) return
    const ids = Array.isArray(r.ids) ? r.ids.filter((x): x is number => typeof x === 'number') : null
    const count = r.count
    const listed = new Set(ids ?? [])
    const answered = ids ? settle(liveAnswered(), mySeq, id => listed.has(id)) : liveAnswered()
    const botOf = r.bot_of && typeof r.bot_of === 'object' ? (r.bot_of as Record<string, string | null>) : null
    const byBot = parseNumberMap(r.by_bot)
    const blockersCount = typeof r.blockers_count === 'number' && Number.isFinite(r.blockers_count) ? r.blockers_count : 0
    const blockersByBot = parseNumberMap(r.blockers_by_bot)
    const blockersOther = typeof r.blockers_other === 'number' && Number.isFinite(r.blockers_other) ? r.blockers_other : 0
    const breakdown = r.breakdown && typeof r.breakdown === 'object' ? (r.breakdown as HumanBlockersBreakdown) : null
    const snap: QueueSnapshot = {
      count,
      ids,
      botOf,
      byBot,
      blockersCount,
      blockersByBot,
      blockersOther,
      breakdown,
      seq: mySeq,
      startedAt,
    }
    emit({
      ...state,
      ...(key === '' ? { queue: snap } : {}),
      queueByWs: { ...(state.queueByWs ?? {}), [key]: snap },
      answered,
    })
  } catch {
    /* keep the last number; the next tick retries */
  }
}

/** A runtime check, so an older server (no route, or an odd answer) leaves the sidebar as it was. */
export function isBotStatusResponse(v: unknown): v is BotStatusResponse {
  const r = v as BotStatusResponse | null
  return !!r && typeof r === 'object' && !!r.bots && typeof r.bots === 'object' && typeof r.needs_you_total === 'number'
}

export async function refreshBotStatus(workspace?: string | null): Promise<void> {
  const key = normalizeNeedsYouWorkspace(workspace)
  const mySeq = ++seq
  const startedAt = Date.now()
  try {
    const r = await api.get<unknown>(botStatusPath(key))
    if (!isBotStatusResponse(r)) return
    const prev = state.botByWs?.[key] ?? (key === '' ? state.bot : null)
    if (prev && prev.seq > mySeq) return
    const snap: BotSnapshot = { status: r, seq: mySeq, startedAt }
    // Only the queue read forgets answered ids (it lists every open one); the bot
    // read lists decision-only cards alone, so it never proves an id is gone.
    emit({
      ...state,
      ...(key === '' ? { bot: snap } : {}),
      botByWs: { ...(state.botByWs ?? {}), [key]: snap },
      answered: liveAnswered(),
    })
  } catch {
    /* leave it as it is */
  }
}

/** Re-read active workspace scopes now (a decision changed here, in another tab, or on the server). */
export function refreshNeedsYou(): void {
  // Nothing on screen shows a count: nothing to re-read.
  if (liveUsers === 0) return
  if (queueWsUsers.size > 0) {
    for (const ws of queueWsUsers.keys()) void refreshNeedsYouQueue(ws)
  } else {
    void refreshNeedsYouQueue('')
  }
  for (const ws of botWsUsers.keys()) void refreshBotStatus(ws)
}

// ── the answer path ─────────────────────────────────────────────────────────

/** Drop `id` from every count at once (call BEFORE the decide request goes out). */
export function markDecisionAnswered(id: number): void {
  if (!Number.isInteger(id)) return
  const answered = liveAnswered()
  answered.set(id, { at: Date.now(), confirmedSeq: null })
  emit({ ...state, answered })
}

/**
 * The server accepted the answer (or said the decision was already cleared):
 * keep it out, re-read, and tell the other tabs.
 */
export function confirmDecisionAnswered(id: number, opts: { fromOtherTab?: boolean } = {}): void {
  const answered = liveAnswered()
  const a = answered.get(id) ?? { at: Date.now(), confirmedSeq: null }
  // Any read issued from here on may forget the id once it is gone server-side.
  answered.set(id, { ...a, confirmedSeq: seq + 1 })
  emit({ ...state, answered })
  refreshNeedsYou()
  // Only the tab that answered tells the others (never echo one back).
  if (!opts.fromOtherTab) postToOtherTabs(id)
}

/** The decide call failed: put the decision back in every count. */
export function unmarkDecisionAnswered(id: number): void {
  if (!state.answered.has(id)) return
  const answered = liveAnswered()
  answered.delete(id)
  emit({ ...state, answered })
}

// ── live: server ping + other tabs + poll ───────────────────────────────────

const CHANNEL = 'cc-needs-you'
let channel: BroadcastChannel | null = null

function postToOtherTabs(id: number): void {
  try {
    channel?.postMessage({ type: 'answered', id })
  } catch {
    /* no BroadcastChannel */
  }
}

let liveUsers = 0
const queueWsUsers = new Map<string, number>()
const botWsUsers = new Map<string, number>()
let stopLive: (() => void) | null = null

function bumpMap(m: Map<string, number>, key: string, delta: number): void {
  const next = (m.get(key) ?? 0) + delta
  if (next <= 0) m.delete(key)
  else m.set(key, next)
}

function startLive(pollMs: number): () => void {
  const t = setInterval(() => {
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
    refreshNeedsYou()
  }, pollMs)
  const onFocus = () => refreshNeedsYou()
  window.addEventListener('focus', onFocus)
  // Anything else in this tab that changed a decision or loop (loop review, stale ask, unstick).
  window.addEventListener(NEEDS_YOU_CHANGED_EVENT, onFocus)
  window.addEventListener(LOOPS_CHANGED_EVENT, onFocus)
  const onVisible = () => {
    if (document.visibilityState !== 'hidden') refreshNeedsYou()
  }
  document.addEventListener('visibilitychange', onVisible)
  const off = subscribeServerMessages(msg => {
    const type = (msg as { type?: string }).type
    if (type === 'decisions_changed') refreshNeedsYou()
    // A bot posted to a chat (a "needs you" post is one of those): the bot lines move.
    else if (type === 'agent_chat_unread' && botWsUsers.size > 0) {
      for (const ws of botWsUsers.keys()) void refreshBotStatus(ws)
    }
  })
  try {
    if (typeof BroadcastChannel !== 'undefined') {
      channel = new BroadcastChannel(CHANNEL)
      channel.onmessage = (e: MessageEvent) => {
        const d = e.data as { type?: string; id?: unknown } | null
        if (d?.type === 'answered' && typeof d.id === 'number') {
          markDecisionAnswered(d.id)
          confirmDecisionAnswered(d.id, { fromOtherTab: true })
        }
      }
    }
  } catch {
    channel = null
  }
  return () => {
    clearInterval(t)
    window.removeEventListener('focus', onFocus)
    window.removeEventListener(NEEDS_YOU_CHANGED_EVENT, onFocus)
    window.removeEventListener(LOOPS_CHANGED_EVENT, onFocus)
    document.removeEventListener('visibilitychange', onVisible)
    off()
    try {
      channel?.close()
    } catch {
      /* ignore */
    }
    channel = null
  }
}

function useLive(pollMs: number, wantsBot: boolean, workspace: string): void {
  useEffect(() => {
    liveUsers++
    if (wantsBot) bumpMap(botWsUsers, workspace, 1)
    else bumpMap(queueWsUsers, workspace, 1)
    if (!stopLive) stopLive = startLive(pollMs)
    if (wantsBot) void refreshBotStatus(workspace)
    else void refreshNeedsYouQueue(workspace)
    return () => {
      liveUsers--
      if (wantsBot) bumpMap(botWsUsers, workspace, -1)
      else bumpMap(queueWsUsers, workspace, -1)
      if (liveUsers === 0 && stopLive) {
        stopLive()
        stopLive = null
      }
    }
  }, [pollMs, wantsBot, workspace])
}

// ── hooks ───────────────────────────────────────────────────────────────────

/** The top-nav Needs you number (true human blockers in workspace scope), or null before the first read. */
export function useNeedsYouCount(opts?: number | NeedsYouHookOptions): {
  count: number | null
  blockersCount: number
  refresh: () => Promise<void>
} {
  const { workspace, pollMs } = parseHookOptions(opts)
  useLive(pollMs, false, workspace)
  const s = useSyncExternalStore(subscribe, getState, getState)
  const count = useMemo(() => deriveQueueCount(s, workspace), [s, workspace])
  const blockersCount = useMemo(() => deriveBlockersCount(s, workspace), [s, workspace])
  const refresh = useMemo(() => () => refreshNeedsYouQueue(workspace), [workspace])
  return { count, blockersCount, refresh }
}

/**
 * obj 902547 + L-27 A5+C4(A): the ONE Needs-you number with its per-agent
 * split in the active workspace scope — the nav badge's count, and the same
 * true human blockers by agent for BotSidebar & ConversationHeader.
 */
export function useNeedsYouCounts(opts?: number | NeedsYouHookOptions): {
  count: number | null
  blockersCount: number
  byBot: Record<string, number>
  idsByBot: Record<string, number[]>
  other: number
  refresh: () => Promise<void>
} {
  const { workspace, pollMs } = parseHookOptions(opts)
  useLive(pollMs, false, workspace)
  const s = useSyncExternalStore(subscribe, getState, getState)
  const count = useMemo(() => deriveQueueCount(s, workspace), [s, workspace])
  const blockersCount = useMemo(() => deriveBlockersCount(s, workspace), [s, workspace])
  const split = useMemo(() => deriveQueueSplit(s, workspace), [s, workspace])
  const idsByBot = useMemo(() => deriveQueueIdsByBot(s, workspace), [s, workspace])
  const refresh = useMemo(() => () => refreshNeedsYouQueue(workspace), [workspace])
  return { count, blockersCount, byBot: split.byBot, idsByBot, other: split.other, refresh }
}

/**
 * obj 902670: the decisions answered in this tab that a read may still list.
 * A surface holding its own list of decision ids (the Feed's "not on an open
 * loop" line) drops these at once, the same way the badge does.
 */
export function useAnsweredDecisionIds(): ReadonlySet<number> {
  const s = useSyncExternalStore(subscribe, getState, getState)
  return useMemo(() => new Set(s.answered.keys()), [s.answered])
}

/** Every bot's live line + Needs you counts (workspace-scoped), with just-answered decisions taken out. */
export function useBotStatusStore(opts?: number | NeedsYouHookOptions): { status: BotStatusResponse | null; refresh: () => Promise<void> } {
  const { workspace, pollMs } = parseHookOptions(opts)
  useLive(pollMs, true, workspace)
  const s = useSyncExternalStore(subscribe, getState, getState)
  // Memoised on the store snapshot, so a consumer's effect deps stay stable between changes.
  const status = useMemo(() => deriveBotStatus(s, workspace), [s, workspace])
  const refresh = useMemo(() => () => refreshBotStatus(workspace), [workspace])
  return { status, refresh }
}

/** Tests only: forget everything (module state outlives a render). */
export function resetNeedsYouStoreForTests(): void {
  state = { queue: null, bot: null, queueByWs: {}, botByWs: {}, answered: new Map() }
  seq = 0
  if (stopLive) stopLive()
  stopLive = null
  liveUsers = 0
  queueWsUsers.clear()
  botWsUsers.clear()
}

// Module state outlives a test; the shared test setup calls every hook in this
// list after each test (registered here, not imported there, so a test's
// vi.mock of lib/api still applies to this module).
;((globalThis as { __ccTestResets?: Array<() => void> }).__ccTestResets ??= []).push(resetNeedsYouStoreForTests)

/** Tests only. */
export function needsYouStateForTests(): NeedsYouState {
  return state
}
