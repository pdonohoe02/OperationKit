import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ClipboardEvent, type KeyboardEvent, type ReactNode } from 'react'
import { ChevronLeft, FileText, MoreHorizontal, Paperclip, Pin, Square, X } from 'lucide-react'
import { api, isRequestTimeout } from '../../lib/api'
import { actionErrorMessage } from '../../lib/format'
import { composerEnterKeyHint, enterSends } from '../../lib/composerKeys'
import { useFileDrop, filesFromClipboard } from '../../hooks/useFileDrop'
import { useMediaQuery } from '../../hooks/useMediaQuery'
import { useOnScreenKeyboard } from '../../hooks/useOnScreenKeyboard'
import { useSpokenReplies } from '../../hooks/useSpokenReplies'
import { Alert, Button, IconButton, cn } from '../ui'
import { Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger } from '../ui/Menu'
import { ThinkingIndicator } from '../design/primitives'
import { AgentAvatar, UserBubble } from './ChatItems'
import { PasteSecretGuard } from './PasteSecretGuard'
import { collectImages, humanSize, toWireImages, type PendingImage } from './attachments'
import { fetchMessages, messagesKey, useCached, writeCache } from './chat-cache'
import { SEND_AGAIN_QUESTION, duplicateNote, mergeThread, newClientMsgId, sendMayHaveLanded, shouldAskSendAgain } from './thread-merge'
import {
  ATTACHMENT_FILE_ACCEPT,
  documentBadgeLabel,
  isImageMediaType,
  type ChatAgentInfo,
  type ChatMessage,
  type LaneTurn,
  type ThreadResponse,
} from './types'

/* Reply in thread (obj 901373).

   A thread hangs off ONE message of a bot chat. This panel shows that parent
   message, the replies under it, and its own composer. What you send here goes
   to the bot with the parent and the thread's earlier replies as context, and
   the bot answers HERE — the conversation the parent sits in is not written to.

   Server-side a reply thread is a side-thread lane (thread_id), so reading,
   sending, queueing while the bot works, Stop and attachments use the same
   routes as the conversation, with this thread's id.

   obj 902441: the same pane opens a SIDE THREAD (no parent message; the bot's
   "Card wakes" thread is one), now that side threads are no longer tabs. Then
   it carries the side thread's own actions: rename, clear, close (archive).
   From 1280px the pane is a drawer beside the conversation; below that it is
   full-screen with Back (the Feed's drill-in pattern, obj 902414). */

/** obj 902441: the pane shows a side thread instead of a reply thread. */
export interface SideThreadControls {
  title: string
  pinned?: boolean
  onRename?: (title: string) => void | Promise<void>
  /** "Clear side thread": deletes this lane's messages (asks first). */
  onClear?: () => void | Promise<void>
  /** "Close side thread": archive the lane; its messages are kept. */
  onArchive?: () => void | Promise<void>
}

/** While the bot works through this thread with no request of ours open, re-read it this often. */
const THREAD_POLL_MS = 2000
/** Tallest the thread composer grows before it scrolls inside. */
const COMPOSER_MAX_PX = 160

const toBubbleImages = (images: PendingImage[]) => images.map((i, n) => ({ id: -1 - n, name: i.name, media_type: i.media_type, size: i.size, url: i.dataUrl }))

export function ReplyThreadPanel({
  agent,
  threadId,
  parent = null,
  sideThread,
  renderMessage,
  onClose,
  onChanged,
  onActivity,
  className,
}: {
  agent: ChatAgentInfo
  /** The reply thread's lane id. */
  threadId: number
  /** The message this thread hangs off, as the conversation shows it. Null for a side thread. */
  parent?: ChatMessage | null
  /** obj 902441: set when the pane shows a side thread (a lane with no parent message). */
  sideThread?: SideThreadControls
  /** Renders one stored message exactly as the conversation does (bubbles, drafts, cards). */
  renderMessage: (m: ChatMessage, thread: ThreadResponse | null, cacheKey: string) => ReactNode
  onClose: () => void
  /** A reply was sent or answered — the conversation refreshes its "N replies". */
  onChanged?: () => void
  /** A message landed or loaded here — the sidebar marks the bot read. */
  onActivity?: () => void
  className?: string
}) {
  const slug = agent.slug
  const base = `/agent-chat/agents/${encodeURIComponent(slug)}`
  const key = messagesKey(slug, threadId)
  const messages = useCached<ThreadResponse>(key, () => fetchMessages(slug, threadId), 'Could not load this thread')
  const thread = messages.data ?? null
  const load = messages.reload

  const [text, setText] = useState('')
  const [images, setImages] = useState<PendingImage[]>([])
  const [pending, setPending] = useState<{ id: string; text: string; images: PendingImage[] } | null>(null)
  const [outbox, setOutbox] = useState<{ key: number; id: string; text: string; images: PendingImage[] }[]>([])
  const outboxSeq = useRef(0)
  const [stopping, setStopping] = useState(false)
  const [sendError, setSendError] = useState<string | null>(null)
  const scroller = useRef<HTMLDivElement>(null)
  const input = useRef<HTMLTextAreaElement>(null)
  const filePicker = useRef<HTMLInputElement>(null)
  const narrow = useMediaQuery('(max-width: 639px)')
  const keyboard = useOnScreenKeyboard()
  const compact = narrow && keyboard.open

  // A different thread starts with an empty box, and the box takes focus so the
  // person can type the reply straight away.
  useEffect(() => {
    setText('')
    setImages([])
    setSendError(null)
    input.current?.focus()
  }, [key])

  useLayoutEffect(() => {
    const el = input.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${Math.min(el.scrollHeight, COMPOSER_MAX_PX)}px`
    el.style.overflowY = el.scrollHeight > COMPOSER_MAX_PX ? 'auto' : 'hidden'
  }, [text])

  // obj 902802 (L-27 C1/C3): the same device-wide "Read replies aloud" switch
  // (toggled from the main conversation's header) reads new bot replies here too.
  const spoken = useSpokenReplies(thread?.messages, key)

  const working = !!pending || !!thread?.turn?.running
  const delivered = useMemo(() => (thread?.messages ?? []).filter(m => !m.meta?.queued), [thread?.messages])
  const queuedRows = useMemo(() => (thread?.messages ?? []).filter(m => m.meta?.queued), [thread?.messages])
  const storedIds = useMemo(() => {
    const ids = new Set<string>()
    for (const m of thread?.messages ?? []) if (m.meta?.client_msg_id) ids.add(m.meta.client_msg_id)
    return ids
  }, [thread?.messages])
  const pendingBubble = pending && !storedIds.has(pending.id) ? pending : null
  const outboxBubbles = useMemo(() => outbox.filter(o => !storedIds.has(o.id)), [outbox, storedIds])
  const replyCount = delivered.filter(m => m.role === 'user' || m.role === 'assistant').length

  const changed = useRef(onChanged)
  changed.current = onChanged
  // obj 901488: messages held after a Stop wait for the person, so they do not keep the poll going.
  const heldRows = useMemo(() => queuedRows.filter(m => m.meta?.held), [queuedRows])
  const serverBusy = !pending && (!!thread?.turn?.running || queuedRows.length > heldRows.length)
  useEffect(() => {
    if (!serverBusy) return
    const t = setInterval(() => void load(), THREAD_POLL_MS)
    return () => {
      clearInterval(t)
      // The bot finished on its own: the parent's reply count moved.
      changed.current?.()
    }
  }, [serverBusy, load])

  // Open at the newest reply; follow new ones as they land.
  const scrolledFor = useRef<string | null>(null)
  const hasThread = !!thread
  useLayoutEffect(() => {
    const el = scroller.current
    if (!el || !hasThread) return
    if (scrolledFor.current !== key) {
      scrolledFor.current = key
      el.scrollTop = el.scrollHeight
      return
    }
    el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' })
  }, [key, hasThread, thread?.messages.length, pendingBubble, outboxBubbles.length])

  // What is on screen has been read (the same rule the conversation follows).
  const newestId = thread?.messages.length ? thread.messages[thread.messages.length - 1].id : 0
  const activity = useRef(onActivity)
  activity.current = onActivity
  // obj 902646: a reply thread has its own read marker. Seeing its newest message
  // here reads the thread: its unread mark in the conversation clears (onChanged
  // re-reads it) and its replies leave the bot's badge (onActivity).
  const isReplyThread = parent !== null
  useEffect(() => {
    if (!newestId) return
    if (!isReplyThread) {
      activity.current?.()
      return
    }
    let gone = false
    api
      .post(`${base}/threads/${threadId}/read`, {})
      .then(() => { if (!gone) changed.current?.() })
      .catch(() => { /* the next read of the conversation shows the truth */ })
      .finally(() => { if (!gone) activity.current?.() })
    return () => { gone = true }
  }, [newestId, isReplyThread, base, threadId])

  const addFiles = useCallback(async (files: ArrayLike<File>) => {
    const r = await collectImages(files, images.length)
    if (r.images.length) setImages(cur => [...cur, ...r.images].slice(0, 4))
    setSendError(r.error)
  }, [images.length])

  const onPaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const files = filesFromClipboard(e)
    if (!files) return
    if (!Array.from(files).some(f => (f.type || '').startsWith('image/'))) return
    e.preventDefault()
    void addFiles(files)
  }

  const { isDragging, dropProps } = useFileDrop(f => void addFiles(f), true)

  // One draft is sent once (a double Enter carries the very same draft).
  const sentDraft = useRef<{ text: string; images: PendingImage[] } | null>(null)
  useEffect(() => { sentDraft.current = null }, [text, images, key])

  const failedSend = useRef<{ text: string; id: string } | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  // obj 901488: the same words were sent again; ask before sending a second time.
  const [askAgain, setAskAgain] = useState<{ text: string } | null>(null)
  useEffect(() => {
    if (!notice) return
    const t = setTimeout(() => setNotice(null), 6000)
    return () => clearTimeout(t)
  }, [notice])

  /** obj 901488: remove ONE queued reply before the bot sees it. */
  const removeQueued = async (id: number) => {
    try {
      const r = await api.del<{ ok: boolean; turn: LaneTurn }>(`${base}/queued/${id}`)
      writeCache<ThreadResponse>(key, t => (t ? { ...t, turn: r.turn, messages: t.messages.filter(m => m.id !== id) } : t as unknown as ThreadResponse))
    } catch (e) {
      setSendError(actionErrorMessage(e, 'Could not remove that reply'))
      void load()
    }
  }

  /** obj 901488: send the replies that were held when the person pressed Stop. */
  const sendHeld = async () => {
    try {
      await api.post(`${base}/queued/release`, { thread_id: threadId })
      void load()
    } catch (e) {
      setSendError(actionErrorMessage(e, 'Could not send the waiting replies'))
    }
  }

  const send = async (raw: string, attached: PendingImage[] = images, again = false) => {
    const msg = raw.trim()
    if (!msg && attached.length === 0) return
    if (sentDraft.current && sentDraft.current.text === raw && sentDraft.current.images === attached) return
    sentDraft.current = { text: raw, images: attached }
    spoken.silence()
    // obj 901488: the same text sent again after a failed send is the same send (same id).
    const retry = failedSend.current
    const id = retry && retry.text === msg && attached.length === 0 ? retry.id : newClientMsgId()
    failedSend.current = null
    setNotice(null)
    setAskAgain(null)
    // Send never waits on the bot: while it works the server queues the message.
    const queueIt = working
    const outKey = ++outboxSeq.current
    if (queueIt) setOutbox(cur => [...cur, { key: outKey, id, text: msg, images: attached }])
    else setPending({ id, text: msg, images: attached })
    setText('')
    setImages([])
    setSendError(null)
    input.current?.focus()
    try {
      const r = await api.post<ThreadResponse>(
        `${base}/messages`,
        { text: msg, client_msg_id: id, thread_id: threadId, ...(again ? { send_again: true } : {}), ...(attached.length ? { images: toWireImages(attached) } : {}) },
        { timeoutMs: 240_000 },
      )
      writeCache<ThreadResponse>(key, t => mergeThread(t ?? null, r))
      // obj 901488: the server already had it — nothing ran twice. The same words
      // as a new send: ask before sending again; a retry of the same send: a quiet note.
      if (shouldAskSendAgain(r)) setAskAgain({ text: msg })
      setNotice(duplicateNote(r))
      onChanged?.()
    } catch (e) {
      // The UI timeout is not "not sent": the server keeps working and the answer lands here.
      if (isRequestTimeout(e)) {
        void load()
        onChanged?.()
        return
      }
      // obj 901488: a proxy timeout (524) or dropped connection with the
      // message already stored is a send that went through: keep the box empty.
      if (sendMayHaveLanded(e)) {
        try {
          const t = await api.get<ThreadResponse>(`${base}/messages?thread_id=${threadId}`)
          if (t.messages.some(m => m.meta?.client_msg_id === id)) {
            writeCache<ThreadResponse>(key, cur => mergeThread(cur ?? null, t))
            onChanged?.()
            return
          }
        } catch { /* cannot tell — hand the text back with its id kept */ }
      }
      setText(cur => (cur.trim() ? cur : msg))
      setImages(cur => (cur.length ? cur : attached))
      setSendError(actionErrorMessage(e, 'Reply not sent'))
      sentDraft.current = null
      if (attached.length === 0) failedSend.current = { text: msg, id }
    } finally {
      if (queueIt) setOutbox(cur => cur.filter(o => o.key !== outKey))
      else setPending(null)
    }
  }

  const stop = async () => {
    setStopping(true)
    setSendError(null)
    try {
      const r = await api.post<{ stopped: boolean; dropped: number; turn: LaneTurn }>(`${base}/stop`, { thread_id: threadId })
      // obj 901488: after a Stop the queued replies are kept but held for the person.
      writeCache<ThreadResponse>(key, t => (t ? { ...t, turn: r.turn, messages: r.stopped ? t.messages.map(m => (m.meta?.queued ? { ...m, meta: { ...m.meta, held: true } } : m)) : t.messages } : t as unknown as ThreadResponse))
      if (!pending) void load()
    } catch (e) {
      setSendError(actionErrorMessage(e, 'Could not stop the reply'))
    } finally {
      setStopping(false)
    }
  }

  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    // Same rule as every chat box (obj 901376): Enter sends on desktop, Return is a new line on a phone.
    if (enterSends(e)) {
      e.preventDefault()
      void send(text)
    } else if (e.key === 'Escape' && !text && images.length === 0) {
      e.preventDefault()
      onClose()
    }
  }

  const parentBy = !parent ? '' : parent.role === 'user' ? 'your message' : `${agent.name}'s message`
  const side = !parent ? sideThread ?? { title: 'Side thread' } : null
  const [renameTo, setRenameTo] = useState<string | null>(null)
  const [menuOpen, setMenuOpen] = useState(false)
  useEffect(() => { setRenameTo(null) }, [key])

  return (
    <aside
      aria-label={side ? `Side thread ${side.title}` : `Thread on ${parentBy}`}
      data-testid="reply-thread-panel"
      data-kind={side ? 'side' : 'reply'}
      className={cn('flex min-h-0 min-w-0 flex-col bg-surface-0', className)}
    >
      <header className="flex items-center gap-2 border-b border-line bg-surface-1 px-2 py-2 sm:px-3">
        {/* Below 1280px the pane is the whole screen: Back returns to the conversation. */}
        <Button
          size="sm"
          variant="ghost"
          onClick={onClose}
          aria-label="Back to the conversation"
          data-testid="thread-pane-back"
          className="-ml-1 shrink-0 px-2 xl:hidden"
          leftIcon={<ChevronLeft aria-hidden="true" className="h-4 w-4" />}
        >
          Back
        </Button>
        {side && renameTo !== null ? (
          <form
            className="flex min-w-0 flex-1 items-center gap-1"
            onSubmit={e => {
              e.preventDefault()
              const next = renameTo.trim()
              setRenameTo(null)
              if (next && next !== side.title) void side.onRename?.(next)
            }}
          >
            <label htmlFor="side-thread-name" className="sr-only">Name of this side thread</label>
            <input
              id="side-thread-name"
              autoFocus
              value={renameTo}
              onChange={e => setRenameTo(e.target.value)}
              onKeyDown={e => { if (e.key === 'Escape') setRenameTo(null) }}
              className="min-h-[36px] min-w-0 flex-1 rounded-md border border-line bg-surface-0 px-2 text-lg text-fg-0 focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent/30 sm:text-sm"
            />
            <Button type="submit" variant="ghost" size="sm">Save</Button>
            <Button type="button" variant="ghost" size="sm" onClick={() => setRenameTo(null)}>Cancel</Button>
          </form>
        ) : (
          <div className="min-w-0 flex-1">
            <h3 className="flex min-w-0 items-center gap-1.5 font-display text-base font-semibold tracking-tight text-fg-0">
              {side?.pinned && <Pin aria-label="Pinned" className="h-3.5 w-3.5 shrink-0 text-fg-2" />}
              <span className="truncate">{side ? side.title : 'Thread'}</span>
            </h3>
            <p className="truncate text-xs text-fg-2">
              {side ? `Side thread · runs beside your conversation with ${agent.name}` : `Replying to ${parentBy} · ${agent.name} answers here`}
            </p>
          </div>
        )}
        {side && renameTo === null && (side.onRename || side.onClear || side.onArchive) && (
          <Menu open={menuOpen} onOpenChange={setMenuOpen}>
            <MenuTrigger
              aria-label={`More for the side thread ${side.title}`}
              data-testid="side-thread-more"
              className="grid h-10 w-10 shrink-0 place-items-center rounded-md text-secondary outline-none hover:bg-hover hover:text-primary focus-visible:ring-2 focus-visible:ring-accent-focus"
            >
              <MoreHorizontal aria-hidden="true" className="h-5 w-5" />
            </MenuTrigger>
            <MenuContent aria-label={`More for the side thread ${side.title}`} side="bottom" align="end" className="w-60">
              {side.onRename && <MenuItem value="rename" label="Rename" onSelect={() => setRenameTo(side.title)}>Rename</MenuItem>}
              {side.onClear && (
                <MenuItem value="clear" label="Clear side thread" danger disabled={!thread?.messages.length || working} onSelect={() => void side.onClear?.()}>
                  Clear side thread
                </MenuItem>
              )}
              {side.onArchive && (
                <>
                  <MenuSeparator />
                  <MenuItem value="archive" label="Close side thread" onSelect={() => void side.onArchive?.()}>
                    Close side thread (messages are kept)
                  </MenuItem>
                </>
              )}
            </MenuContent>
          </Menu>
        )}
        <IconButton label={side ? 'Close side thread pane' : 'Close thread'} onClick={onClose} className="hidden xl:inline-flex">
          <X aria-hidden="true" className="h-5 w-5" />
        </IconButton>
      </header>

      <div ref={scroller} data-testid="reply-thread-messages" className="relative min-h-0 flex-1 overflow-y-auto overflow-x-clip px-3 py-3" aria-live="polite">
        <div className="flex flex-col gap-3">
          {parent && <div data-testid="reply-thread-parent">{renderMessage(parent, null, key)}</div>}
          <div className="flex items-center gap-2 text-xs text-fg-2" data-testid="reply-thread-count">
            <span className="shrink-0">
              {side
                ? replyCount === 0 ? (thread ? `Nothing here yet. ${agent.name} sees only what is said in this side thread.` : 'Loading…') : `${replyCount} ${replyCount === 1 ? 'message' : 'messages'}`
                : replyCount === 0 ? 'No replies yet' : `${replyCount} ${replyCount === 1 ? 'reply' : 'replies'}`}
            </span>
            <span aria-hidden="true" className="h-px flex-1 bg-line-soft" />
          </div>
          {messages.error && <Alert tone="alarm">{messages.error}</Alert>}
          {delivered.map(m => (
            <div key={m.id} className="flex flex-col gap-1" data-testid="reply-thread-reply">{renderMessage(m, thread, key)}</div>
          ))}
          {pendingBubble && <UserBubble m={{ content: pendingBubble.text, created_at: new Date().toISOString(), images: toBubbleImages(pendingBubble.images) }} />}
          {working && (
            <div className="flex items-center gap-2.5" data-testid="reply-thread-working">
              <AgentAvatar agent={agent} size="sm" />
              <ThinkingIndicator label={`${agent.name} is working…`} tone="fg-2" />
            </div>
          )}
          {queuedRows.map(m => <UserBubble key={m.id} m={m} queued held={!!m.meta?.held} onRemove={() => void removeQueued(m.id)} />)}
          {heldRows.length > 0 && (
            <p className="flex flex-wrap items-center justify-end gap-x-2 gap-y-1 self-end text-right text-xs text-fg-2" data-testid="held-note">
              <span>You stopped the reply, so {heldRows.length === 1 ? 'this was' : 'these were'} not sent.</span>
              <button
                type="button"
                onClick={() => void sendHeld()}
                className="min-h-[32px] rounded-md border border-line bg-surface-0 px-2.5 py-1 text-sm font-medium text-fg-0 transition-colors duration-fast hover:border-line-strong hover:bg-surface-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/50"
              >
                {heldRows.length === 1 ? 'Send it now' : 'Send them now'}
              </button>
            </p>
          )}
          {outboxBubbles.map(o => <UserBubble key={`out-${o.key}`} sending m={{ content: o.text, created_at: '', images: toBubbleImages(o.images) }} />)}
        </div>
      </div>

      <form
        data-compact={compact ? 'true' : undefined}
        className={cn(
          'chat-composer-box chat-composer-form shrink-0 border-t border-line bg-surface-1 transition-colors duration-fast',
          // Layout <main> already clears bottom tabs and env(safe-area-inset-bottom)
          // across bottom-tab, edge-rail and sm:+ shells (obj 902749/902781).
          compact ? 'py-0.5' : 'pb-2 pt-2 sm:pb-3',
          isDragging && 'bg-accent/5 ring-1 ring-inset ring-accent/40',
        )}
        onSubmit={e => { e.preventDefault(); void send(text) }}
        {...dropProps}
      >
        <div className="chat-composer-inner px-3">
        {sendError && <p role="alert" className="mb-2 text-sm text-danger">{sendError}</p>}
        {notice && <p role="status" data-testid="duplicate-note" className="mb-2 text-xs text-fg-2">{notice}</p>}
        {/* obj 902802 (L-27 C3): a pasted key gets the same secure-save offer here as in Main. */}
        <PasteSecretGuard slug={slug} threadId={threadId} text={text} onChangeText={setText} />
        {askAgain && (
          <div role="group" aria-label="Send again?" data-testid="send-again-prompt" className="mb-2 flex flex-wrap items-center gap-2 rounded-md border border-line bg-surface-2 px-3 py-2 text-sm text-fg-1">
            <span className="mr-auto">{SEND_AGAIN_QUESTION}</span>
            <Button type="button" size="sm" variant="ghost" onClick={() => setAskAgain(null)}>No</Button>
            <Button type="button" size="sm" variant="primary" onClick={() => { const t = askAgain.text; setAskAgain(null); sentDraft.current = null; void send(t, [], true) }}>Send again</Button>
          </div>
        )}
        {isDragging && <p className="mb-2 text-sm text-accent">Drop images or documents to attach (PNG, JPEG, GIF, WebP, PDF, CSV, TXT, MD)</p>}
        {images.length > 0 && (
          <ul aria-label="Files attached to this reply" className="mb-2 flex flex-wrap gap-2">
            {images.map(i => {
              const isImg = isImageMediaType(i.media_type)
              return (
                <li
                  key={i.key}
                  data-testid="reply-attached-file"
                  data-attachment-kind={isImg ? 'image' : 'document'}
                  className="flex min-h-[44px] max-w-full items-center gap-2 rounded-md border border-line bg-surface-0 pl-1.5 pr-1 text-xs text-fg-0 sm:min-h-[36px]"
                >
                  {isImg ? (
                    <img src={i.dataUrl} alt={i.name} title={`${i.name} · ${humanSize(i.size)}`} className="h-8 w-8 shrink-0 rounded object-cover" />
                  ) : (
                    <span
                      aria-hidden="true"
                      className="inline-flex h-7 shrink-0 items-center gap-1 rounded bg-surface-2 px-1.5 text-xs font-semibold uppercase tracking-eyebrow text-fg-2"
                    >
                      <FileText className="h-3.5 w-3.5" />
                      {documentBadgeLabel(i.media_type, i.name)}
                    </span>
                  )}
                  <span className="max-w-[140px] truncate font-medium">{i.name}</span>
                  <span className="hidden shrink-0 text-fg-3 sm:inline">{humanSize(i.size)}</span>
                  <button
                    type="button"
                    aria-label={`Remove ${i.name}`}
                    onClick={() => setImages(cur => cur.filter(x => x.key !== i.key))}
                    className="grid h-10 w-10 shrink-0 place-items-center rounded-sm text-fg-2 transition-colors duration-fast hover:bg-surface-2 hover:text-fg-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/50 sm:h-6 sm:w-6 [@media(pointer:coarse)]:h-10 [@media(pointer:coarse)]:w-10"
                  >
                    <X aria-hidden="true" className="h-3.5 w-3.5" />
                  </button>
                </li>
              )
            })}
          </ul>
        )}
        <div className="thread-composer-row flex items-end gap-2">
          <input
            ref={filePicker}
            type="file"
            accept={ATTACHMENT_FILE_ACCEPT}
            multiple
            className="hidden"
            data-testid="reply-thread-file-input"
            onChange={e => {
              const files = e.target.files
              if (files && files.length) void addFiles(files)
              e.target.value = ''
            }}
          />
          <IconButton type="button" label="Attach an image or document to this reply" onClick={() => filePicker.current?.click()} className="shrink-0">
            <Paperclip aria-hidden="true" className="h-5 w-5" />
          </IconButton>
          <label htmlFor="reply-thread-input" className="sr-only">{side ? `Message in ${side.title}` : 'Reply in this thread'}</label>
          <textarea
            id="reply-thread-input"
            ref={input}
            rows={1}
            value={text}
            onChange={e => setText(e.target.value)}
            onKeyDown={onKey}
            enterKeyHint={composerEnterKeyHint()}
            onPaste={onPaste}
            placeholder={side ? `Message in ${side.title}…` : 'Reply in thread…'}
            className={cn(
              'thread-composer-input max-h-40 min-w-0 flex-1 resize-none rounded-lg border border-line bg-surface-0 px-3 text-lg text-fg-0 placeholder:text-fg-3 transition-colors duration-fast hover:border-line-strong focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent/30 sm:text-base',
              compact ? 'min-h-[36px] py-1.5' : 'min-h-[44px] py-2.5',
            )}
          />
          <div className="thread-composer-actions flex shrink-0 items-center gap-1.5">
            {working && (
              <Button
                type="button"
                variant="secondary"
                onClick={() => void stop()}
                loading={stopping}
                aria-label={`Stop ${agent.name}'s reply in this thread`}
                leftIcon={<Square aria-hidden="true" className="h-3.5 w-3.5 fill-current" />}
                className="min-h-[44px] sm:min-h-[44px]"
              >
                Stop
              </Button>
            )}
            <Button type="submit" variant="primary" disabled={!text.trim() && images.length === 0} aria-label={side ? 'Send message' : 'Send reply'} className="min-h-[44px] sm:min-h-[44px]">
              {side ? 'Send' : 'Reply'}
            </Button>
          </div>
        </div>
        <p className="mt-1.5 hidden text-xs text-fg-2 sm:block">Enter to send · Shift+Enter for a new line · paste, drop or attach images or documents (PDF, CSV, TXT, MD)</p>
        </div>
      </form>
    </aside>
  )
}
