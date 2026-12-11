// The main conversation's timeline (obj 900947, obj 902441). Messages are
// never rewritten or deleted here; runs of them are only FOLDED into one quiet
// row that expands in place. Pure, so the folding rules are tested without
// rendering.
//
//  - High Agency updates (obj 900947): the server flags old ones with
//    `meta.activity_feed` when the chat is read; each run of them folds into
//    "3 High Agency updates — now in Activity".
//  - Card wakes (obj 902441): a card wake's answer is also posted in the main
//    chat (`meta.kind = 'card_wake_reply'`, or `card_wake_failed` for a wake
//    that failed for good). Two or more in a row fold into "<bot> handled N
//    card wakes". The wakes themselves stay in the bot's Card wakes thread.
//  - Reply threads (obj 902646): a "Reply in thread" thread that holds a reply
//    gets ONE row in the conversation, placed where its NEWEST reply falls in
//    time, so a new reply shows at the bottom of the chat however far up the
//    parent message is. The row points at the thread; the thread's messages are
//    never part of this list.
//  - Side threads (obj 902441): no longer tabs. Each one is shown inline in the
//    conversation, under the last message that was there when it was opened.
import type { ChatMessage, ChatThread, ReplyThreadActivity } from './types'

export type ChatItem =
  | { kind: 'message'; m: ChatMessage }
  | { kind: 'feed'; key: string; messages: ChatMessage[] }
  | { kind: 'wakes'; key: string; messages: ChatMessage[] }
  | { kind: 'threads'; key: string; threads: ChatThread[] }
  | { kind: 'thread-activity'; key: string; activity: ReplyThreadActivity }

export function isFeedMessage(m: Pick<ChatMessage, 'role' | 'meta'>): boolean {
  return m.role === 'assistant' && m.meta?.activity_feed === true
}

/** The kinds of main-chat rows a card wake writes (card-wakes.ts). */
export const CARD_WAKE_KINDS: ReadonlySet<string> = new Set(['card_wake_reply', 'card_wake_failed'])

export function isCardWakeMessage(m: Pick<ChatMessage, 'role' | 'meta'>): boolean {
  return (m.role === 'assistant' || m.role === 'error') && CARD_WAKE_KINDS.has(m.meta?.kind ?? '')
}

/** This many card-wake rows in a row fold into one; a lone one shows as it is. */
export const MIN_FOLDED_WAKES = 2

/** Fold consecutive flagged messages into one collapsed item; everything else passes through. */
export function foldFeedMessages(messages: ChatMessage[]): ChatItem[] {
  const out: ChatItem[] = []
  for (const m of messages) {
    if (isFeedMessage(m)) {
      const last = out[out.length - 1]
      if (last?.kind === 'feed') last.messages.push(m)
      else out.push({ kind: 'feed', key: `feed-${m.id}`, messages: [m] })
    } else {
      out.push({ kind: 'message', m })
    }
  }
  return out
}

/** Fold each run of {@link MIN_FOLDED_WAKES}+ card-wake rows into one `wakes` item. */
export function foldCardWakes(items: ChatItem[]): ChatItem[] {
  const out: ChatItem[] = []
  let run: ChatMessage[] = []
  const flush = () => {
    if (run.length >= MIN_FOLDED_WAKES) out.push({ kind: 'wakes', key: `wakes-${run[0].id}`, messages: run })
    else for (const m of run) out.push({ kind: 'message', m })
    run = []
  }
  for (const item of items) {
    if (item.kind === 'message' && isCardWakeMessage(item.m)) {
      run.push(item.m)
      continue
    }
    flush()
    out.push(item)
  }
  flush()
  return out
}

/** A server timestamp (SQLite 'YYYY-MM-DD HH:MM:SS' UTC or ISO) as epoch ms; NaN if unreadable. */
function at(iso: string | null | undefined): number {
  if (!iso) return Number.NaN
  return new Date(iso.includes('T') ? iso : `${iso.replace(' ', 'T')}Z`).getTime()
}

/**
 * Place each side thread under the last message that was in the conversation
 * when it was opened (its `created_at`). A thread older than every message on
 * screen sits at the top; one with no readable time goes at the end. Threads
 * that share a spot are shown together, oldest first.
 */
export function placeSideThreads(items: ChatItem[], threads: readonly ChatThread[]): ChatItem[] {
  if (threads.length === 0) return items
  const firstTime = (it: ChatItem): number =>
    it.kind === 'message'
      ? at(it.m.created_at)
      : it.kind === 'threads'
        ? Number.NaN
        : it.kind === 'thread-activity'
          ? at(it.activity.last_reply.created_at)
          : at(it.messages[0]?.created_at)
  // slot -1 = before everything; slot i = after items[i].
  const slots = new Map<number, ChatThread[]>()
  const sorted = [...threads].sort((a, b) => (at(a.created_at) || 0) - (at(b.created_at) || 0) || a.id - b.id)
  for (const t of sorted) {
    const when = at(t.created_at)
    let slot = items.length - 1
    if (!Number.isNaN(when)) {
      slot = -1
      for (let i = 0; i < items.length; i++) {
        const start = firstTime(items[i])
        if (!Number.isNaN(start) && start > when) break
        slot = i
      }
    }
    const list = slots.get(slot) ?? []
    list.push(t)
    slots.set(slot, list)
  }
  const out: ChatItem[] = []
  const push = (slot: number) => {
    const list = slots.get(slot)
    if (list) out.push({ kind: 'threads', key: `threads-${list.map(t => t.id).join('-')}`, threads: list })
  }
  push(-1)
  items.forEach((it, i) => {
    out.push(it)
    push(i)
  })
  return out
}

/**
 * obj 902646: one row per reply thread, placed by its newest reply. Message ids
 * are one sequence over every lane, so the row goes after the last item that
 * starts before that reply: a reply newer than everything in the conversation
 * lands at the bottom. A newer reply in the same thread arrives as the same
 * thread with a later `last_reply`, so the row MOVES; there is never a second
 * one (a duplicate thread id keeps only its newest entry). A thread whose last
 * reply is older than everything on screen is left to the "N replies" line
 * under its parent, which is off screen too.
 */
export function placeThreadActivity(items: ChatItem[], activity: readonly ReplyThreadActivity[]): ChatItem[] {
  if (activity.length === 0) return items
  const firstId = (it: ChatItem): number =>
    it.kind === 'message' ? it.m.id : it.kind === 'feed' || it.kind === 'wakes' ? it.messages[0]?.id ?? Number.NaN : Number.NaN
  const newest = new Map<number, ReplyThreadActivity>()
  for (const a of activity) {
    const seen = newest.get(a.thread_id)
    if (!seen || a.last_reply.id > seen.last_reply.id) newest.set(a.thread_id, a)
  }
  const slots = new Map<number, ReplyThreadActivity[]>()
  for (const a of [...newest.values()].sort((x, y) => x.last_reply.id - y.last_reply.id)) {
    let slot = -1
    for (let i = 0; i < items.length; i++) {
      const id = firstId(items[i])
      if (!Number.isNaN(id) && id < a.last_reply.id) slot = i
    }
    if (slot === -1) continue
    const list = slots.get(slot) ?? []
    list.push(a)
    slots.set(slot, list)
  }
  const out: ChatItem[] = []
  items.forEach((it, i) => {
    out.push(it)
    for (const a of slots.get(i) ?? []) out.push({ kind: 'thread-activity', key: `thread-activity-${a.thread_id}`, activity: a })
  })
  return out
}

/** The main conversation's timeline: High Agency folds, card-wake folds, reply-thread activity, then side threads in place. */
export function buildTimeline(
  messages: ChatMessage[],
  sideThreads: readonly ChatThread[] = [],
  threadActivity: readonly ReplyThreadActivity[] = [],
): ChatItem[] {
  return placeSideThreads(placeThreadActivity(foldCardWakes(foldFeedMessages(messages)), threadActivity), sideThreads)
}
