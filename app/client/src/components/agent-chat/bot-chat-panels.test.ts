import { describe, it, expect } from 'vitest'
import { needsYouNow } from '@operationkit/shared'
import {
  CARD_WAKES_THREAD_PARAM,
  botViewFromParams,
  findCardWakesThread,
  legacyBotChatParams,
  needsYouChipLabel,
  threadFromParams,
  workChipLabel,
} from './bot-chat-panels'
import { rowLoopCounts } from './BotSidebar'
import { buildTimeline, foldCardWakes, foldFeedMessages, isCardWakeMessage, placeSideThreads, placeThreadActivity } from './chat-feed-model'
import type { ChatMessage, ChatThread, ReplyThreadActivity } from './types'

/* obj 902441 — the bot chat's panels and timeline, as pure rules. The page
   renders what these return; the rendered proof is AgentChatPage.layout.test.tsx. */

const p = (q: string) => new URLSearchParams(q)
const rewrite = (q: string) => legacyBotChatParams(p(q))?.toString() ?? null

describe('legacy bot-page links land in the new panels', () => {
  it('maps the old tab names to ?view= / ?thread=', () => {
    expect(rewrite('tab=loops')).toBe('view=loops')
    expect(rewrite('tab=runs')).toBe('view=work')
    expect(rewrite('tab=work')).toBe('view=work')
    expect(rewrite('tab=activity')).toBe('view=activity')
    expect(rewrite('tab=setup')).toBe('view=setup')
    expect(rewrite('tab=settings')).toBe('view=setup')
    expect(rewrite('tab=chat')).toBe('')
    expect(rewrite('tab=Card-Wakes')).toBe('thread=card-wakes')
    expect(rewrite('tab=card_wakes')).toBe('thread=card-wakes')
    expect(rewrite('card_wakes=1')).toBe('thread=card-wakes')
    expect(rewrite('view=card-wakes')).toBe('thread=card-wakes')
  })

  it('maps side-thread links (a lane id) to ?thread=<id>', () => {
    expect(rewrite('tab=42')).toBe('thread=42')
    expect(rewrite('thread_id=42')).toBe('thread=42')
    expect(rewrite('lane=42')).toBe('thread=42')
    // A junk id is dropped, never guessed.
    expect(rewrite('thread_id=abc')).toBe('')
    expect(rewrite('tab=nonsense')).toBe('')
  })

  it('maps the old view names, keeps every other param, and leaves canonical links alone', () => {
    expect(rewrite('view=runs')).toBe('view=work')
    expect(rewrite('view=chat')).toBe('')
    expect(rewrite('tab=loops&prompt=hi&bot_thread=3')).toBe('prompt=hi&bot_thread=3&view=loops')
    expect(rewrite('view=loops')).toBeNull()
    expect(rewrite('view=work')).toBeNull()
    expect(rewrite('thread=7')).toBeNull()
    expect(rewrite('thread=card-wakes')).toBeNull()
    expect(rewrite('')).toBeNull()
    // An explicit ?view= wins over a stale ?tab=.
    expect(rewrite('view=activity&tab=runs')).toBe('view=activity')
  })

  it('reads the canonical params', () => {
    expect(botViewFromParams(p('view=loops'))).toBe('loops')
    expect(botViewFromParams(p('view=setup'))).toBe('setup')
    expect(botViewFromParams(p('view=bogus'))).toBe('chat')
    expect(botViewFromParams(p(''))).toBe('chat')
    expect(threadFromParams(p('thread=7'))).toBe(7)
    expect(threadFromParams(p('thread=card-wakes'))).toBe(CARD_WAKES_THREAD_PARAM)
    expect(threadFromParams(p('thread=-3'))).toBeNull()
    expect(threadFromParams(p(''))).toBeNull()
  })
})

describe('header chips', () => {
  it('the Work chip names loops (while on) and runs from the live counts', () => {
    expect(workChipLabel(4, 6)).toBe('4 loops · 6 runs')
    expect(workChipLabel(1, 1)).toBe('1 loop · 1 run')
    expect(workChipLabel(undefined, 6)).toBe('6 runs')
    expect(workChipLabel(0, 0)).toBe('0 loops · 0 runs')
    expect(workChipLabel(undefined, undefined)).toBe('Work')
  })

  it('Needs you is the cards that need the person for more than a review sign-off', () => {
    // Operator's screen (2026-12-06): "1 needs you" beside "4 need you". The 3 extra were review sign-offs.
    expect(needsYouNow({ needs_you: 4, review_only: 3 })).toBe(1)
    expect(needsYouNow({ needs_you: 4 })).toBe(4) // an older server: unchanged
    expect(needsYouNow(undefined)).toBe(0)
    expect(needsYouChipLabel(1)).toBe('1 needs you')
    expect(needsYouChipLabel(3)).toBe('3 need you')
  })

  it('the bot row in the list shows the SAME Needs-you number as the chat header', () => {
    const live = { slug: 'alpha', state: 'waiting' as const, line: '', focus_id: null, counts: { running: 2, review: 3, queued: 1, done: 0, needs_you: 4, review_only: 3 } }
    expect(rowLoopCounts({ active: 4, needs_you: 2, review: 1, closed: 0 }, live)).toEqual({ active: 4, needs_you: 1, review: 1, closed: 0 })
    expect(rowLoopCounts(undefined, live)).toEqual({ active: 0, needs_you: 1, review: 0, closed: 0 })
    // No live counts (an older server): the loop counts as before.
    expect(rowLoopCounts({ active: 4, needs_you: 2, review: 1, closed: 0 }, undefined)).toEqual({ active: 4, needs_you: 2, review: 1, closed: 0 })
  })
})

const msg = (id: number, over: Partial<ChatMessage> = {}): ChatMessage => ({
  id, role: 'assistant', content: `m${id}`, provider: null, model: null, tool_name: null, meta: null,
  created_at: `2026-12-06 10:${String(id).padStart(2, '0')}:00`, ...over,
})
const wake = (id: number, failed = false) =>
  msg(id, failed ? { role: 'error', meta: { kind: 'card_wake_failed', ok: false } } : { meta: { kind: 'card_wake_reply' } })
const side = (id: number, title: string, created_at: string, extra: Partial<ChatThread> = {}): ChatThread => ({
  id, title, pinned: false, archived: false, last_active_at: null, created_at, updated_at: created_at, message_count: 2, ...extra,
})
const shape = (items: ReturnType<typeof buildTimeline>) =>
  items.map(i =>
    i.kind === 'message'
      ? `m${i.m.id}`
      : i.kind === 'threads'
        ? `threads:${i.threads.map(t => t.id).join(',')}`
        : i.kind === 'thread-activity'
          ? `activity:${i.activity.thread_id}`
          : `${i.kind}:${i.messages.map(m => m.id).join(',')}`,
  )

describe('card wakes fold into one quiet row', () => {
  it('recognises the two main-chat card-wake kinds only', () => {
    expect(isCardWakeMessage(wake(1))).toBe(true)
    expect(isCardWakeMessage(wake(2, true))).toBe(true)
    expect(isCardWakeMessage(msg(3))).toBe(false)
    expect(isCardWakeMessage(msg(4, { role: 'user', meta: { kind: 'card_wake_reply' } }))).toBe(false)
  })

  it('folds each run of two or more; a lone wake stays a normal message; nothing is dropped', () => {
    const items = foldCardWakes(foldFeedMessages([msg(1), wake(2), wake(3), wake(4, true), msg(5), wake(6), msg(7), wake(8), wake(9)]))
    expect(shape(items)).toEqual(['m1', 'wakes:2,3,4', 'm5', 'm6', 'm7', 'wakes:8,9'])
    const ids = items.flatMap(i => (i.kind === 'message' ? [i.m.id] : i.kind === 'threads' || i.kind === 'thread-activity' ? [] : i.messages.map(m => m.id)))
    expect(ids).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9])
  })
})

describe('side threads sit inline, under the message that was last when they were opened', () => {
  it('anchors each thread after the last earlier message, older ones at the top', () => {
    const messages = [msg(1), msg(5), msg(9)]
    const items = placeSideThreads(foldFeedMessages(messages), [
      side(70, 'Later', '2026-12-06 10:06:00'),
      side(60, 'Old', '2026-12-01 09:00:00'),
      side(80, 'Same spot', '2026-12-06 10:07:00'),
      side(90, 'Newest', '2026-12-06 11:00:00'),
    ])
    expect(shape(items)).toEqual(['threads:60', 'm1', 'm5', 'threads:70,80', 'm9', 'threads:90'])
  })

  it('no side threads = the timeline is unchanged', () => {
    const items = foldFeedMessages([msg(1), msg(2)])
    expect(placeSideThreads(items, [])).toBe(items)
  })

  it('finds the pinned Card wakes thread', () => {
    const threads = [side(1, 'Card wakes', '2026-12-01 00:00:00'), side(2, 'Card wakes', '2026-12-01 00:00:00', { pinned: true }), side(3, 'Other', '2026-12-01 00:00:00')]
    expect(findCardWakesThread(threads)?.id).toBe(2)
    expect(findCardWakesThread([side(3, 'Other', '2026-12-01 00:00:00')])).toBeNull()
  })

  it('buildTimeline does all three: High Agency folds, card-wake folds, side threads', () => {
    const items = buildTimeline(
      [msg(1, { meta: { activity_feed: true } }), msg(2, { meta: { activity_feed: true } }), wake(3), wake(4), msg(5)],
      [side(7, 'Research', '2026-12-06 10:04:30')],
    )
    expect(shape(items)).toEqual(['feed:1,2', 'wakes:3,4', 'threads:7', 'm5'])
  })
})

// obj 902646: a reply thread with a new reply shows as ONE row where that reply falls in time.
describe('reply-thread activity rows in the main timeline', () => {
  const activity = (threadId: number, parentId: number, lastId: number, over: Partial<ReplyThreadActivity> = {}): ReplyThreadActivity => ({
    thread_id: threadId, parent_message_id: parentId, parent_role: 'assistant', parent_preview: `parent ${parentId}`,
    reply_count: 2, unread_count: 1,
    last_reply: { id: lastId, role: 'assistant', preview: `reply ${lastId}`, created_at: '2026-12-06 11:00:00' },
    ...over,
  })

  it('a thread whose newest reply is newer than every message is the last row, however far up its parent is', () => {
    const items = buildTimeline([msg(1), msg(2), msg(3), msg(4)], [], [activity(40, 1, 9)])
    expect(shape(items)).toEqual(['m1', 'm2', 'm3', 'm4', 'activity:40'])
  })

  it('rows sit in time order between the messages around their newest reply', () => {
    const items = buildTimeline([msg(1), msg(2), msg(6), msg(10)], [], [activity(41, 2, 12), activity(40, 1, 5), activity(42, 6, 8)])
    expect(shape(items)).toEqual(['m1', 'm2', 'activity:40', 'm6', 'activity:42', 'm10', 'activity:41'])
  })

  it('is one row per thread: a newer reply moves the row down, it never adds a second', () => {
    const messages = [msg(1), msg(2), msg(6)]
    const before = buildTimeline(messages, [], [activity(40, 1, 4), activity(41, 2, 5)])
    expect(shape(before)).toEqual(['m1', 'm2', 'activity:40', 'activity:41', 'm6'])
    // Thread 40 gets reply 9: same thread, later reply.
    const after = buildTimeline(messages, [], [activity(41, 2, 5), activity(40, 1, 9, { reply_count: 3 })])
    expect(shape(after)).toEqual(['m1', 'm2', 'activity:41', 'm6', 'activity:40'])
    expect(after.filter(i => i.kind === 'thread-activity' && i.activity.thread_id === 40)).toHaveLength(1)
    // Even a list that names the thread twice draws it once, at its newest reply.
    const twice = placeThreadActivity(foldFeedMessages(messages), [activity(40, 1, 4), activity(40, 1, 9)])
    expect(shape(twice)).toEqual(['m1', 'm2', 'm6', 'activity:40'])
  })

  it('never adds, drops or reorders a message, and keeps folds whole', () => {
    const messages = [msg(1), wake(2), wake(3), msg(5)]
    const items = buildTimeline(messages, [], [activity(40, 1, 4), activity(41, 1, 7)])
    expect(shape(items)).toEqual(['m1', 'wakes:2,3', 'activity:40', 'm5', 'activity:41'])
    expect(items.filter(i => i.kind === 'message').map(i => (i.kind === 'message' ? i.m.id : 0))).toEqual([1, 5])
  })

  it('a thread whose last reply is older than everything on screen gets no row; no activity leaves the timeline as it was', () => {
    const messages = [msg(20), msg(21)]
    expect(shape(buildTimeline(messages, [], [activity(40, 3, 7)]))).toEqual(['m20', 'm21'])
    expect(buildTimeline(messages, [], [])).toEqual(buildTimeline(messages))
  })
})
