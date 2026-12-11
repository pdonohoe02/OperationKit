import { useEffect, useRef, useState, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent, type ReactNode, type TouchEvent as ReactTouchEvent } from 'react'
import { ChevronDown, ChevronRight, MessageSquareReply, MoreHorizontal, Pin } from 'lucide-react'
import { Skeleton, SkeletonText, cn } from '../ui'
import { AssistantBubble, CardChip, DraftCard, ErrorLine, FollowupLine, ToolLine, UserBubble, time } from './ChatItems'
import { DecisionAnsweredLine, isDecisionAnsweredNote } from './ChatPointers'
import { LONG_PRESS_MOVE_PX, LONG_PRESS_MS } from './chat-helpers'
import type { MenuAnchor } from './ContextMenu'
import type { ChatAgentInfo, ChatCard, ChatDraft, ChatFollowup, ChatMessage, ChatThread, ReplyThreadActivity, ReplyThreadSummary } from './types'

/** The message-list placeholder, on the shared Skeleton primitives. */
export function MessagesSkeleton() {
  return (
    <div className="space-y-4" aria-label="Loading conversation" data-testid="messages-skeleton">
      <div className="flex items-start gap-2.5"><Skeleton className="h-7 w-7 rounded-lg" /><SkeletonText lines={2} className="flex-1" /></div>
      <div className="flex justify-end"><Skeleton className="h-10 w-1/2 rounded-lg" /></div>
      <div className="flex items-start gap-2.5"><Skeleton className="h-7 w-7 rounded-lg" /><SkeletonText lines={3} className="flex-1" /></div>
    </div>
  )
}

/** The whole conversation pane (header, messages, composer) before the bot list has arrived. */
export function ConversationSkeleton() {
  return (
    <div className="flex h-full min-w-0 flex-col" aria-label="Loading conversation" data-testid="conversation-skeleton">
      <div className="flex items-center gap-2 border-b border-line bg-surface-1 px-2 py-2 sm:px-4">
        <Skeleton className="h-9 w-9 rounded-lg" />
        <div className="flex-1 space-y-1.5"><Skeleton className="h-4 w-40" /><Skeleton className="h-3 w-56" /></div>
      </div>
      <div className="flex-1 overflow-hidden px-3 py-4 sm:px-6">
        <div className="mx-auto max-w-[760px]"><MessagesSkeleton /></div>
      </div>
      <div className="border-t border-line bg-surface-1 px-3 pb-3 pt-3 sm:px-6">
        <Skeleton className="mx-auto h-11 max-w-[760px] rounded-lg" />
      </div>
    </div>
  )
}

/**
 * obj 901373 / obj 902772 / obj 902815: one message of the conversation plus
 * its thread affordances — the "Reply in thread" action (on hover or keyboard
 * focus; shown below on touch screens alongside a More actions button), the
 * "N replies" link with unread indicator, and a mobile long-press menu that
 * yields to active native text selection so users can freely select and copy
 * snippets, URLs, or card numbers on touch screens.
 */
export function ThreadableMessage({
  m,
  summary,
  pendingThreadId,
  open,
  alwaysShowAction,
  onReply,
  onOpenMenu,
  children,
}: {
  m: ChatMessage
  summary?: ReplyThreadSummary
  /** obj 902772: auto-created thread still awaiting the bot's first reply in the background. */
  pendingThreadId?: number
  /** This message's thread is the one open in the panel. */
  open: boolean
  alwaysShowAction: boolean
  onReply: () => void
  onOpenMenu?: (anchor: MenuAnchor) => void
  children: ReactNode
}) {
  const mine = m.role === 'user'
  const press = useRef<{ timer: ReturnType<typeof setTimeout>; x: number; y: number } | null>(null)
  const pressFired = useRef(false)
  const pressFiredAt = useRef(0)

  const hasTextSelection = () => {
    try {
      return (window.getSelection?.()?.toString().trim().length ?? 0) > 0
    } catch {
      return false
    }
  }

  const cancelPress = () => {
    if (press.current) clearTimeout(press.current.timer)
    press.current = null
  }
  const endPress = () => {
    cancelPress()
    if (pressFired.current) {
      pressFired.current = false
      pressFiredAt.current = Date.now()
    }
  }
  useEffect(() => cancelPress, [])

  const isInteractive = (target: EventTarget | null) =>
    target instanceof Element && !!target.closest('button, input, textarea, select, a')

  const openMenuAt = (anchor: MenuAnchor, { allowWithSelection = false } = {}) => {
    cancelPress()
    if (!allowWithSelection && hasTextSelection()) return
    pressFired.current = true
    pressFiredAt.current = Date.now()
    if (onOpenMenu) onOpenMenu(anchor)
    else onReply()
  }

  const startPress = (x: number, y: number, target: EventTarget | null) => {
    if (press.current || isInteractive(target) || hasTextSelection()) return
    pressFired.current = false
    const timer = setTimeout(() => {
      openMenuAt({ x, y })
    }, LONG_PRESS_MS)
    press.current = { timer, x, y }
  }

  const movePress = (x: number, y: number) => {
    const p = press.current
    if (!p) return
    if (Math.hypot(x - p.x, y - p.y) > LONG_PRESS_MOVE_PX) cancelPress()
  }

  const onTouchStart = (e: ReactTouchEvent<HTMLDivElement>) => {
    if (e.touches.length !== 1) { cancelPress(); return }
    const t = e.touches[0]
    startPress(t.clientX, t.clientY, e.target)
  }

  const onTouchMove = (e: ReactTouchEvent<HTMLDivElement>) => {
    if (e.touches.length !== 1) { cancelPress(); return }
    const t = e.touches[0]
    movePress(t.clientX, t.clientY)
  }

  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.pointerType !== 'touch') return
    startPress(e.clientX, e.clientY, e.target)
  }

  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.pointerType !== 'touch') return
    movePress(e.clientX, e.clientY)
  }

  const onContextMenu = (e: ReactMouseEvent<HTMLDivElement>) => {
    if (!onOpenMenu || hasTextSelection()) return
    const recentlyFired = pressFired.current || Date.now() - pressFiredAt.current < 800
    if (!recentlyFired) return
    e.preventDefault()
  }

  const onClickCapture = (e: ReactMouseEvent<HTMLDivElement>) => {
    const recentlyFired = pressFired.current || Date.now() - pressFiredAt.current < 400
    if (!recentlyFired) return
    e.preventDefault()
    e.stopPropagation()
    pressFired.current = false
    pressFiredAt.current = 0
  }

  const n = summary?.reply_count ?? 0
  const unread = summary?.unread_count ?? 0
  const last = summary?.last_reply_at ? time(summary.last_reply_at) : ''
  return (
    <div
      data-testid="threadable-message"
      data-message-id={m.id}
      className={cn(
        'group/msg relative flex flex-col gap-1 rounded-lg',
        open && 'bg-accent/5 outline outline-1 outline-offset-4 outline-accent/40',
      )}
      onTouchStart={onTouchStart}
      onTouchMove={onTouchMove}
      onTouchEnd={endPress}
      onTouchCancel={endPress}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={endPress}
      onPointerCancel={endPress}
      onContextMenu={onContextMenu}
      onClickCapture={onClickCapture}
    >
      {children}
      {(n > 0 || pendingThreadId !== undefined || alwaysShowAction) && (
        <div className={cn('flex flex-wrap items-center gap-x-2 gap-y-1 text-xs', mine ? 'justify-end' : 'ml-9')}>
          {n > 0 && (
            <button
              type="button"
              data-testid="thread-replies-link"
              onClick={onReply}
              aria-label={`${n} ${n === 1 ? 'reply' : 'replies'} in thread${unread > 0 ? `, ${unread} unread` : ''}${last ? `, last reply ${last}` : ''}. Open thread`}
              className="inline-flex min-h-[44px] items-center gap-1.5 rounded-md px-2 font-medium text-accent-hover underline-offset-2 hover:bg-surface-2 hover:text-accent hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/50 sm:min-h-[28px] sm:px-1.5 [@media(pointer:coarse)]:min-h-[44px]"
            >
              <MessageSquareReply aria-hidden="true" className="h-3.5 w-3.5" />
              <span>{n} {n === 1 ? 'reply' : 'replies'}</span>
              {last && <span className="font-normal text-fg-2">· last reply {last}</span>}
              {unread > 0 && <span aria-hidden="true" data-testid="thread-replies-unread" className="h-2 w-2 shrink-0 rounded-full bg-accent" />}
            </button>
          )}
          {n === 0 && pendingThreadId !== undefined && (
            <button
              type="button"
              data-testid="thread-pending-link"
              onClick={onReply}
              className="inline-flex min-h-[44px] items-center gap-1.5 rounded-md px-2 text-fg-2 hover:text-fg-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/50 sm:min-h-[28px] sm:px-1.5 [@media(pointer:coarse)]:min-h-[44px]"
            >
              <MessageSquareReply aria-hidden="true" className="h-3.5 w-3.5" />
              <span>Replying in thread…</span>
            </button>
          )}
          {alwaysShowAction && n === 0 && pendingThreadId === undefined && (
            <button
              type="button"
              onClick={onReply}
              className="inline-flex min-h-[44px] items-center gap-1.5 rounded-md px-2 text-fg-2 hover:text-fg-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/50 sm:min-h-[28px] sm:px-1.5 [@media(pointer:coarse)]:min-h-[44px]"
            >
              <MessageSquareReply aria-hidden="true" className="h-3.5 w-3.5" />
              Reply in thread
            </button>
          )}
          {alwaysShowAction && onOpenMenu && (
            <button
              type="button"
              data-testid="message-actions-trigger"
              aria-label="Message actions"
              aria-haspopup="menu"
              onClick={e => {
                const r = e.currentTarget.getBoundingClientRect()
                openMenuAt({ x: r.left, y: r.bottom }, { allowWithSelection: true })
              }}
              className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-md text-fg-2 hover:bg-surface-2 hover:text-fg-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/50 sm:min-h-[28px] sm:min-w-[28px] [@media(pointer:coarse)]:min-h-[44px] [@media(pointer:coarse)]:min-w-[44px]"
            >
              <MoreHorizontal aria-hidden="true" className="h-4 w-4" />
            </button>
          )}
        </div>
      )}
      {!alwaysShowAction && (
        <button
          type="button"
          onClick={onReply}
          title="Reply in thread"
          className={cn(
            'absolute -top-3 z-[1] inline-flex min-h-[28px] items-center gap-1.5 rounded-md border border-line bg-surface-1 px-2 text-xs text-fg-1 opacity-0 shadow-sm transition-opacity duration-fast',
            'hover:border-line-strong hover:text-fg-0 focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/50 group-hover/msg:opacity-100',
            'right-2',
          )}
        >
          <MessageSquareReply aria-hidden="true" className="h-3.5 w-3.5" />
          Reply in thread
        </button>
      )}
    </div>
  )
}

export function MessageRow({
  m,
  agent,
  draft,
  card,
  followup,
  onCancelFollowup,
  onSend,
  onDiscard,
  onSave,
  onContinue,
}: {
  m: ChatMessage
  agent: ChatAgentInfo
  draft?: ChatDraft
  card?: ChatCard
  followup?: ChatFollowup
  onCancelFollowup?: (f: ChatFollowup) => Promise<void>
  onSend: (d: ChatDraft) => Promise<void>
  onDiscard: (d: ChatDraft) => Promise<void>
  onSave: (d: ChatDraft, patch: Record<string, string>) => Promise<void>
  onContinue?: () => void
}) {
  if (m.role === 'user') return <UserBubble m={m} />
  if (isDecisionAnsweredNote(m)) return <DecisionAnsweredLine m={m} />
  if (m.role === 'assistant') return <AssistantBubble m={m} agent={agent} onContinue={onContinue} />
  if (m.role === 'error') return <ErrorLine m={m} />
  // obj 901392: a scheduled follow-up renders as its own live line (when it fires, the note, Cancel).
  if (followup) return <FollowupLine followup={followup} onCancel={onCancelFollowup} />
  return (
    <>
      <ToolLine m={m} />
      {draft && <DraftCard draft={draft} onSend={onSend} onDiscard={onDiscard} onSave={onSave} />}
      {card && <CardChip card={card} />}
    </>
  )
}

/**
 * obj 902441: two or more card-wake answers in a row show as ONE quiet row,
 * "<bot> handled N card wakes", that expands in place to the wakes themselves.
 */
export function FoldedCardWakes({
  messages,
  agent,
  render,
  onOpenThread,
}: {
  messages: ChatMessage[]
  agent: ChatAgentInfo
  render: (m: ChatMessage) => ReactNode
  onOpenThread?: () => void
}) {
  const [open, setOpen] = useState(false)
  const n = messages.length
  const failed = messages.filter(m => m.role === 'error').length
  return (
    <div className="flex flex-col gap-2" data-testid="folded-card-wakes" data-count={n}>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-caption text-tertiary">
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen(o => !o)}
          className="inline-flex min-h-[44px] items-center gap-1 rounded-md px-1.5 text-secondary hover:bg-hover hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-focus sm:min-h-[28px] sm:px-1 [@media(pointer:coarse)]:min-h-[44px]"
        >
          {open ? <ChevronDown aria-hidden="true" className="h-3.5 w-3.5" /> : <ChevronRight aria-hidden="true" className="h-3.5 w-3.5" />}
          <span>
            {agent.name} handled {n} card wake{n === 1 ? '' : 's'}
            {failed > 0 && <span className="text-danger"> · {failed} failed</span>}
          </span>
        </button>
        <span aria-hidden="true">·</span>
        <span>{time(messages[0].created_at)}{n > 1 ? ` – ${time(messages[n - 1].created_at)}` : ''}</span>
        {onOpenThread && (
          <button
            type="button"
            onClick={onOpenThread}
            className="rounded-md px-1 text-accent-text hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-focus"
          >
            Open the Card wakes thread
          </button>
        )}
      </div>
      {open && (
        <div className="flex flex-col gap-3 border-l-2 border-line-soft pl-3" data-testid="folded-card-wakes-list">
          {messages.map(m => <div key={m.id} className="contents">{render(m)}</div>)}
        </div>
      )}
    </div>
  )
}

/**
 * obj 902646: a reply thread as recent activity in the main chat. One compact
 * row per thread, placed where its newest reply falls in time (chat-feed-model
 * placeThreadActivity), so a new reply shows at the bottom of the chat however
 * far up the parent message is. It quotes the parent, says who replied last and
 * what, and opens the thread pane. The thread's messages themselves stay in the
 * thread.
 */
export function ThreadActivityRow({
  activity: a,
  agent,
  open,
  onOpen,
}: {
  activity: ReplyThreadActivity
  agent: ChatAgentInfo
  /** This thread is the one open in the pane. */
  open: boolean
  onOpen: () => void
}) {
  const unread = a.unread_count > 0
  const who = a.last_reply.role === 'user' ? 'You' : agent.name
  const when = time(a.last_reply.created_at)
  const replies = `${a.reply_count} ${a.reply_count === 1 ? 'reply' : 'replies'}`
  const parentBy = a.parent_role === 'user' ? 'your message' : `${agent.name}'s message`
  return (
    <button
      type="button"
      data-testid="thread-activity-row"
      data-thread={a.thread_id}
      data-unread={unread ? 'true' : undefined}
      aria-current={open ? 'true' : undefined}
      onClick={onOpen}
      aria-label={`${who} replied in a thread on ${parentBy}${when ? ` at ${when}` : ''}: ${a.last_reply.preview || 'no text'}. ${replies}${unread ? `, ${a.unread_count} unread` : ''}. Open thread`}
      className={cn(
        'flex w-full min-w-0 items-start gap-2.5 rounded-lg border px-3 py-2 text-left transition-colors duration-fast',
        'hover:border-line-strong hover:bg-surface-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/50',
        unread ? 'border-accent/50 bg-accent/5' : 'border-line bg-surface-1/60',
        open && 'border-line-strong bg-surface-2',
      )}
    >
      <MessageSquareReply aria-hidden="true" className={cn('mt-0.5 h-4 w-4 shrink-0', unread ? 'text-accent' : 'text-fg-2')} />
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="flex min-w-0 items-center gap-1.5 text-xs text-fg-2">
          <span className={cn('min-w-0 truncate text-fg-0', unread ? 'font-semibold' : 'font-medium')}>{who} replied in a thread</span>
          {when && <span className="shrink-0">· {when}</span>}
          {unread && (
            <span data-testid="thread-activity-unread" className="ml-auto inline-flex shrink-0 items-center gap-1 font-medium text-accent-hover">
              <span aria-hidden="true" className="h-2 w-2 rounded-full bg-accent" />
              {a.unread_count} new
            </span>
          )}
        </span>
        <span className="min-w-0 truncate border-l-2 border-line-strong pl-2 text-xs text-fg-2" data-testid="thread-activity-quote">
          {a.parent_preview || (a.parent_role === 'user' ? 'Your message' : `${agent.name}'s message`)}
        </span>
        <span className={cn('line-clamp-2 min-w-0 break-words text-sm', unread ? 'text-fg-0' : 'text-fg-1')} data-testid="thread-activity-snippet">
          {a.last_reply.preview || 'No text'}
        </span>
        <span className="text-xs font-medium text-accent-hover">{replies} · Open thread</span>
      </span>
    </button>
  )
}

/**
 * obj 902441: side threads show inline under the message that was last in the
 * conversation when they were opened, as "N replies"; clicking opens the pane.
 */
export function SideThreadLinks({ threads, openId, onOpen }: { threads: ChatThread[]; openId: number | null; onOpen: (id: number) => void }) {
  return (
    <div className="flex flex-col gap-1" data-testid="side-thread-links">
      {threads.map(t => {
        const n = t.message_count
        return (
          <button
            key={t.id}
            type="button"
            data-testid="side-thread-link"
            data-thread={t.id}
            aria-current={openId === t.id ? 'true' : undefined}
            onClick={() => onOpen(t.id)}
            aria-label={`Side thread ${t.title}: ${n} ${n === 1 ? 'reply' : 'replies'}. Open it`}
            className={cn(
              'inline-flex min-h-[32px] max-w-full items-center gap-1.5 self-start rounded-md border border-line-soft px-2 text-caption text-secondary transition-colors duration-fast',
              'hover:border-line-default hover:bg-hover hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-focus',
              openId === t.id && 'border-line-strong bg-hover text-primary',
            )}
          >
            {t.pinned ? <Pin aria-hidden="true" className="h-3.5 w-3.5 shrink-0" /> : <MessageSquareReply aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />}
            <span className="min-w-0 truncate font-medium text-primary">{t.title}</span>
            <span className="shrink-0 font-medium text-accent-text">{n} {n === 1 ? 'reply' : 'replies'}</span>
            {t.last_active_at && <span className="hidden shrink-0 sm:inline">· last {time(t.last_active_at)}</span>}
          </button>
        )
      })}
    </div>
  )
}

/**
 * Older High Agency updates in this chat, folded into one row (obj 900947).
 * Nothing is deleted: "Show" expands them in place, and the Activity tab is
 * where new ones go.
 */
export function FoldedActivity({ messages, agent, onOpenActivity }: { messages: ChatMessage[]; agent: ChatAgentInfo; onOpenActivity: () => void }) {
  const [open, setOpen] = useState(false)
  const n = messages.length
  return (
    <div className="rounded-lg border border-dashed border-line bg-surface-1/60 px-3 py-2" data-testid="folded-activity">
      <div className="flex flex-wrap items-center gap-2 text-sm text-fg-2">
        <span>{n} High Agency update{n === 1 ? '' : 's'} — now in Activity</span>
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen(o => !o)}
          className="text-accent hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/50"
        >
          {open ? 'Hide' : 'Show'}
        </button>
        <button
          type="button"
          onClick={onOpenActivity}
          className="text-accent hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/50"
        >
          Open Activity
        </button>
      </div>
      {open && (
        <div className="mt-2 flex flex-col gap-3">
          {messages.map(m => <AssistantBubble key={m.id} m={m} agent={agent} />)}
        </div>
      )}
    </div>
  )
}
