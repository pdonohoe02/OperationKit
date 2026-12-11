import { useCallback, useEffect, useMemo, useRef, useState, type ClipboardEvent, type RefObject } from 'react'
import { VOICE_INPUT } from '@operationkit/shared'
import { api, isRequestTimeout } from '../../lib/api'
import { actionErrorMessage } from '../../lib/format'
import { useFileDrop, filesFromClipboard } from '../../hooks/useFileDrop'
import { subscribeServerMessages } from '../../hooks/useWebSocket'
import { useDictation } from '../../hooks/useDictation'
import { useSpokenReplies } from '../../hooks/useSpokenReplies'
import { appendDictation } from '../../lib/voice'
import { useConfirm } from '../ui'
import type { BotView, ThreadSelection } from './bot-chat-panels'
import { duplicateNote, mergeThread, newClientMsgId, sendMayHaveLanded, shouldAskSendAgain } from './thread-merge'
import { collectImages, toWireImages, type PendingImage } from './attachments'
import { buildTimeline } from './chat-feed-model'
import { fetchMessages, messagesKey, readCache, useCached, writeCache } from './chat-cache'
import {
  BOT_REPLY_MAX_POLLS,
  BOT_REPLY_POLL_MS,
  BOT_REPLY_WINDOW_MS,
  FOLLOWUP_POLL_MS,
  OPEN_CARD,
  THREAD_ACTIVITY_POLL_MS,
  THREAD_ACTIVITY_PUSH_DEBOUNCE_MS,
  TURN_POLL_MS,
  sentAt,
  type PanelRequest,
} from './chat-helpers'
import { useSideThreads } from './useSideThreads'
import type {
  ChatAgentInfo,
  ChatDraft,
  ChatFollowup,
  ChatMessage,
  LaneTurn,
  ThreadResponse,
} from './types'

export interface UseConversationLaneArgs {
  agent: ChatAgentInfo
  initialText: string
  view: BotView
  threadSel: ThreadSelection
  panel: (next: PanelRequest, opts?: { replace?: boolean }) => void
  onActivity?: () => void
  onCloseAuxiliaryPanels: () => void
  inputRef: RefObject<HTMLTextAreaElement | null>
}

export function useConversationLane({
  agent,
  initialText,
  view,
  threadSel,
  panel,
  onActivity,
  onCloseAuxiliaryPanels,
  inputRef,
}: UseConversationLaneArgs) {
  const prefill = useRef(initialText)
  const [text, setText] = useState('')
  const [images, setImages] = useState<PendingImage[]>([])
  const [pending, setPending] = useState<{ id: string; text: string; images: PendingImage[] } | null>(null)
  const [outbox, setOutbox] = useState<{ key: number; id: string; text: string; images: PendingImage[] }[]>([])
  const outboxSeq = useRef(0)
  const [stopping, setStopping] = useState(false)
  const [sendError, setSendError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [askAgain, setAskAgain] = useState<{ key: string; text: string; voice: boolean } | null>(null)
  const failedSend = useRef<{ key: string; text: string; id: string } | null>(null)
  const [voiceDraft, setVoiceDraft] = useState(false)
  /** obj 902772: auto-created threads still running in the background (parentMessageId -> threadId). */
  const [pendingAutoThreads, setPendingAutoThreads] = useState<Record<number, number>>({})

  useEffect(() => {
    if (!notice) return
    const t = setTimeout(() => setNotice(null), 6000)
    return () => clearTimeout(t)
  }, [notice])

  useEffect(() => { if (!text) setVoiceDraft(false) }, [text])
  const dictation = useDictation(words => {
    setText(cur => appendDictation(cur, words))
    setVoiceDraft(true)
  })

  const { confirm, confirmDialog } = useConfirm()
  const slug = agent.slug
  const base = `/agent-chat/agents/${encodeURIComponent(slug)}`

  const msgKey = messagesKey(slug, null)
  const messages = useCached<ThreadResponse>(msgKey, () => fetchMessages(slug, null), 'Could not load this conversation')
  const thread = messages.data ?? null
  const loadError = messages.error
  const load = messages.reload

  const updateThread = useCallback((key: string, fn: (t: ThreadResponse) => ThreadResponse) => {
    const cur = readCache<ThreadResponse>(key)
    if (cur) writeCache<ThreadResponse>(key, fn(cur))
  }, [])

  const side = useSideThreads({
    agent,
    base,
    view,
    threadSel,
    panel,
    confirm,
    updateThread,
    setSendError,
    setNotice,
    onCloseAuxiliaryPanels,
  })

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
  const heldRows = useMemo(() => queuedRows.filter(m => m.meta?.held), [queuedRows])
  const readyRows = queuedRows.length - heldRows.length
  const queuedCount = readyRows + outboxBubbles.length

  const continuableId = useMemo(() => {
    const all = thread?.messages ?? []
    for (let i = all.length - 1; i >= 0; i--) {
      if (all[i].role === 'user') return null
      if (all[i].role === 'assistant' && (all[i].meta?.kind === 'step_limit' || all[i].meta?.kind === 'turn_limit')) return all[i].id
    }
    return null
  }, [thread?.messages])

  const hasPendingAutoThreads = Object.keys(pendingAutoThreads).length > 0
  const serverBusy = !pending && (!!thread?.turn?.running || readyRows > 0)
  const shouldPoll = serverBusy || hasPendingAutoThreads
  useEffect(() => {
    if (!shouldPoll) return
    const t = setInterval(() => void load(), TURN_POLL_MS)
    return () => clearInterval(t)
  }, [shouldPoll, load])

  useEffect(() => {
    setText('')
    setImages([])
    setSendError(null)
    setNotice(null)
    setPendingAutoThreads({})
  }, [msgKey])

  const stopDictation = dictation.stop
  useEffect(() => { stopDictation() }, [msgKey, stopDictation])
  useEffect(() => { if (prefill.current) setText(prefill.current) }, [])

  // obj 902646: a reply can land in a reply thread while only the main chat is
  // on screen (a long reply finishing in the background, a follow-up the bot set
  // in the thread). The server pings this person's tabs when a bot message is
  // stored; re-read the main lane then, so the thread's row moves to the bottom
  // without a reload. The slower re-read is the backstop when the socket is down.
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null
    const unsub = subscribeServerMessages(msg => {
      if (msg.type !== 'agent_chat_unread' || msg.payload.agent_slug !== slug || timer) return
      timer = setTimeout(() => {
        timer = null
        void load()
      }, THREAD_ACTIVITY_PUSH_DEBOUNCE_MS)
    })
    const poll = setInterval(() => {
      if (typeof document === 'undefined' || document.visibilityState !== 'hidden') void load()
    }, THREAD_ACTIVITY_POLL_MS)
    return () => {
      unsub()
      clearInterval(poll)
      if (timer) clearTimeout(timer)
    }
  }, [slug, load])

  const openCards = thread?.cards.some(c => OPEN_CARD.has(c.status)) ?? false
  useEffect(() => {
    if (!openCards) return
    const t = setInterval(() => void load(), 15_000)
    return () => clearInterval(t)
  }, [openCards, load])

  const followupWaiting = thread?.followups?.some(f => f.status === 'pending' || f.status === 'running') ?? false
  useEffect(() => {
    if (!followupWaiting) return
    const t = setInterval(() => void load(), FOLLOWUP_POLL_MS)
    return () => clearInterval(t)
  }, [followupWaiting, load])

  const awaitingBotReply = useMemo(() => {
    const msgs = thread?.messages ?? []
    const relayed = (x: ChatMessage, id: number) =>
      x.role === 'assistant' && x.meta?.bot_conversation_id === id && (x.meta?.kind === 'bot_reply' || x.meta?.kind === 'bot_message_failed')
    return msgs.some((m, i) => {
      const id = m.meta?.bot_conversation_id
      if (m.role !== 'tool' || m.tool_name !== 'message_bot' || m.meta?.ok === false || !id) return false
      if (Date.now() - sentAt(m.created_at) > BOT_REPLY_WINDOW_MS) return false
      return !msgs.slice(i + 1).some(x => relayed(x, id))
    })
  }, [thread?.messages])
  useEffect(() => {
    if (!awaitingBotReply) return
    let polls = 0
    const t = setInterval(() => {
      if (++polls > BOT_REPLY_MAX_POLLS) clearInterval(t)
      else void load()
    }, BOT_REPLY_POLL_MS)
    return () => clearInterval(t)
  }, [awaitingBotReply, load])

  const newestId = thread?.messages.length ? thread.messages[thread.messages.length - 1].id : 0
  const spoken = useSpokenReplies(thread?.messages, msgKey)
  const activity = useRef(onActivity)
  useEffect(() => { activity.current = onActivity }, [onActivity])
  useEffect(() => { if (newestId) activity.current?.() }, [newestId])

  // Drop pending auto-thread trackers once the bot's reply appears in reply_threads,
  // and refresh the sidebar so the new unread count shows right away.
  useEffect(() => {
    const rt = thread?.reply_threads
    if (!rt) return
    const entries = Object.entries(pendingAutoThreads)
    if (entries.length === 0) return
    const kept = entries.filter(([pid]) => !rt[pid])
    if (kept.length === entries.length) return
    setPendingAutoThreads(Object.fromEntries(kept))
    activity.current?.()
  }, [thread?.reply_threads, pendingAutoThreads])

  const sentDraft = useRef<{ text: string; images: PendingImage[] } | null>(null)
  useEffect(() => { sentDraft.current = null }, [text, images, msgKey])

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

  const send = async (raw: string, attached: PendingImage[] = images, continueFrom?: number, again = false, voiceIn?: boolean) => {
    const msg = raw.trim()
    if (!msg && attached.length === 0) return
    if (!continueFrom) {
      if (sentDraft.current && sentDraft.current.text === raw && sentDraft.current.images === attached) return
      sentDraft.current = { text: raw, images: attached }
    }
    const key = msgKey
    const voice = !continueFrom && (voiceIn ?? voiceDraft)
    if (dictation.listening) dictation.stop()
    spoken.silence()
    const retry = failedSend.current
    const id = !continueFrom && retry && retry.key === key && retry.text === msg && attached.length === 0 ? retry.id : newClientMsgId()
    failedSend.current = null
    const queueIt = working
    const outKey = ++outboxSeq.current
    if (queueIt) setOutbox(cur => [...cur, { key: outKey, id, text: msg, images: attached }])
    else setPending({ id, text: msg, images: attached })
    if (!continueFrom) {
      setText('')
      setImages([])
    }
    setSendError(null)
    setNotice(null)
    setAskAgain(null)
    inputRef.current?.focus()
    try {
      const r = await api.post<ThreadResponse>(
        `${base}/messages`,
        {
          // obj 902802 (L-27 C1 Option A): Main no longer auto-threads a top-level
          // question — the bot's reply lands inline in Main. Explicit "Reply in
          // thread" (openReplyThread) is a separate, still-supported action.
          ...(continueFrom ? { continue_from: continueFrom } : { text: msg }),
          client_msg_id: id,
          ...(again ? { send_again: true } : {}),
          ...(voice ? { input: VOICE_INPUT } : {}),
          ...(attached.length ? { images: toWireImages(attached) } : {}),
        },
        { timeoutMs: 240_000 },
      )
      writeCache<ThreadResponse>(key, t => mergeThread(t ?? null, r))
      if (r.background && r.auto_thread) {
        const at = r.auto_thread
        setPendingAutoThreads(cur => ({ ...cur, [at.parent_message_id]: at.thread_id }))
      }
      if (r.auto_thread) activity.current?.()
      if (shouldAskSendAgain(r)) setAskAgain({ key, text: msg, voice })
      setNotice(duplicateNote(r))
      void side.loadThreads()
    } catch (e) {
      if (isRequestTimeout(e)) {
        void load()
        void side.loadThreads()
        return
      }
      if (sendMayHaveLanded(e)) {
        try {
          const t = await fetchMessages(slug, null)
          if (t.messages.some(m => m.meta?.client_msg_id === id)) {
            writeCache<ThreadResponse>(key, cur => mergeThread(cur ?? null, t))
            void side.loadThreads()
            return
          }
        } catch { /* fall through and restore draft */ }
      }
      if (continueFrom) {
        setSendError(actionErrorMessage(e, 'Could not continue'))
        void load()
        return
      }
      setText(cur => (cur.trim() ? cur : msg))
      if (voice) setVoiceDraft(true)
      setImages(cur => (cur.length ? cur : attached))
      setSendError(actionErrorMessage(e, 'Message not sent'))
      sentDraft.current = null
      if (attached.length === 0) failedSend.current = { key, text: msg, id }
    } finally {
      if (queueIt) setOutbox(cur => cur.filter(o => o.key !== outKey))
      else setPending(null)
    }
  }

  const removeQueued = async (id: number) => {
    const key = msgKey
    setSendError(null)
    try {
      const r = await api.del<{ ok: boolean; turn: LaneTurn }>(`${base}/queued/${id}`)
      updateThread(key, t => ({ ...t, turn: r.turn, messages: t.messages.filter(m => m.id !== id) }))
    } catch (e) {
      setSendError(actionErrorMessage(e, 'Could not remove that message'))
      void load()
    }
  }

  const sendHeld = async () => {
    const key = msgKey
    setSendError(null)
    try {
      const r = await api.post<{ released: number; turn: LaneTurn }>(`${base}/queued/release`, {})
      updateThread(key, t => ({ ...t, turn: r.turn, messages: t.messages.map(m => (m.meta?.held ? { ...m, meta: { ...m.meta, held: false } } : m)) }))
      void load()
    } catch (e) {
      setSendError(actionErrorMessage(e, 'Could not send the waiting messages'))
    }
  }

  const stop = async (dropQueued = false) => {
    const key = msgKey
    setStopping(true)
    setSendError(null)
    try {
      const r = await api.post<{ stopped: boolean; dropped: number; turn: LaneTurn }>(`${base}/stop`, {
        ...(dropQueued ? { drop_queued: true } : {}),
      })
      updateThread(key, t => ({
        ...t,
        turn: r.turn,
        messages: dropQueued ? t.messages.filter(m => !m.meta?.queued) : r.stopped ? t.messages.map(m => (m.meta?.queued ? { ...m, meta: { ...m.meta, held: true } } : m)) : t.messages,
      }))
      if (!pending) void load()
    } catch (e) {
      setSendError(actionErrorMessage(e, 'Could not stop the reply'))
    } finally {
      setStopping(false)
    }
  }

  const discardQueued = async (n: number) => {
    if (
      !(await confirm({
        title: `Stop and discard ${n === 1 ? 'your queued message' : `${n} queued messages`}?`,
        message: `${n === 1 ? 'It has' : 'They have'} not reached ${agent.name} yet and will be deleted. The reply in progress is stopped too.`,
        confirmLabel: 'Stop and discard',
        danger: true,
      }))
    )
      return
    await stop(true)
  }

  const draftAction = async (path: string, body?: unknown, method: 'post' | 'put' = 'post', key: string = msgKey) => {
    setSendError(null)
    try {
      const r = method === 'put' ? await api.put<{ draft: ChatDraft }>(path, body) : await api.post<{ draft: ChatDraft }>(path, body)
      const d = r.draft
      updateThread(key, t => ({ ...t, drafts: t.drafts.map(x => (x.id === d.id ? d : x)) }))
    } catch (e) {
      setSendError(actionErrorMessage(e, 'That did not work'))
    }
  }

  const clear = async () => {
    if (
      !(await confirm({
        title: `Clear your conversation with ${agent.name}?`,
        message: `The messages are deleted from this server, with the threads replied under them. ${agent.name} itself is not deleted — only this conversation is emptied. Side threads, board cards and saved notes stay.`,
        confirmLabel: 'Clear conversation',
        danger: true,
      }))
    )
      return
    const key = msgKey
    setSendError(null)
    try {
      await api.del(`${base}/messages`)
    } catch (e) {
      setSendError(actionErrorMessage(e, 'Could not clear the conversation'))
      return
    }
    side.setReplyThread(null)
    updateThread(key, t => ({ ...t, messages: [], reply_threads: {}, thread_activity: [] }))
    await load()
    void side.loadThreads()
  }

  const cancelFollowup = async (f: ChatFollowup) => {
    const key = msgKey
    setSendError(null)
    try {
      const r = await api.del<{ followup: ChatFollowup }>(`${base}/followups/${f.id}`)
      updateThread(key, t => ({ ...t, followups: (t.followups ?? []).map(x => (x.id === r.followup.id ? r.followup : x)) }))
    } catch (e) {
      setSendError(actionErrorMessage(e, 'That follow-up could not be cancelled'))
      void load()
    }
  }

  const followups = useMemo(() => new Map((thread?.followups ?? []).map(f => [f.id, f])), [thread?.followups])
  const drafts = useMemo(() => new Map((thread?.drafts ?? []).map(d => [d.id, d])), [thread?.drafts])
  const cards = useMemo(() => new Map((thread?.cards ?? []).map(c => [c.id, c])), [thread?.cards])
  const timeline = useMemo(() => buildTimeline(delivered, side.threads, thread?.thread_activity ?? []), [delivered, side.threads, thread?.thread_activity])
  /** obj 902772: threads with unread replies, newest reply first, for the Unread threads toggle. */
  const unreadThreads = useMemo(
    () => (thread?.thread_activity ?? []).filter(a => a.unread_count > 0).sort((a, b) => b.last_reply.id - a.last_reply.id),
    [thread?.thread_activity],
  )

  const confirmSendAgain = () => {
    if (!askAgain) return
    const { text: t, voice } = askAgain
    setAskAgain(null)
    sentDraft.current = null
    void send(t, [], undefined, true, voice)
  }

  return {
    msgKey, text, setText, images, setImages, pending, pendingBubble, outboxBubbles,
    working, stopping, sendError, notice, askAgain, setAskAgain, confirmSendAgain,
    voiceDraft, setVoiceDraft, dictation, spoken, confirmDialog,
    thread, loadError, load, queuedRows, heldRows, queuedCount, continuableId,
    followups, drafts, cards, timeline, unreadThreads, pendingAutoThreads, isDragging, dropProps, addFiles, onPaste,
    send, removeQueued, sendHeld, stop, discardQueued, draftAction, clear, cancelFollowup,
    ...side,
  }
}
