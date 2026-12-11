import { useEffect, useMemo, useState } from 'react'
import { api } from '../../lib/api'
import { actionErrorMessage } from '../../lib/format'
import {
  CARD_WAKES_THREAD_PARAM,
  findCardWakesThread,
  type BotView,
  type ThreadSelection,
} from './bot-chat-panels'
import { fetchThreads, messagesKey, threadsKey, useCached, writeCache } from './chat-cache'
import type { PanelRequest } from './chat-helpers'
import type {
  ChatAgentInfo,
  ChatMessage,
  ChatThread,
  ReplyThreadOpenResponse,
  ReplyThreadSummary,
  ThreadResponse,
  ThreadsResponse,
} from './types'

export interface UseSideThreadsArgs {
  agent: ChatAgentInfo
  base: string
  view: BotView
  threadSel: ThreadSelection
  panel: (next: PanelRequest, opts?: { replace?: boolean }) => void
  confirm: (opts: { title: string; message: string; confirmLabel: string; danger?: boolean }) => Promise<boolean>
  updateThread: (key: string, fn: (t: ThreadResponse) => ThreadResponse) => void
  setSendError: (err: string | null) => void
  setNotice: (msg: string | null) => void
  onCloseAuxiliaryPanels: () => void
}

export function useSideThreads({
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
}: UseSideThreadsArgs) {
  const slug = agent.slug
  const [replyThread, setReplyThread] = useState<{ threadId: number; parent: ChatMessage } | null>(null)

  const strip = useCached<ThreadsResponse>(threadsKey(slug), () => fetchThreads(slug))
  const threads = useMemo(() => (Array.isArray(strip.data?.threads) ? strip.data.threads : []), [strip.data])
  const maxOpen = typeof strip.data?.max_open === 'number' ? strip.data.max_open : 0
  const loadThreads = strip.reload
  const setThreads = (fn: (cur: ChatThread[]) => ChatThread[]) =>
    writeCache<ThreadsResponse>(threadsKey(slug), d => ({ max_open: maxOpen, ...d, threads: fn(Array.isArray(d?.threads) ? d.threads : []) }))

  const cardWakesThread = findCardWakesThread(threads)
  const sideId = threadSel === CARD_WAKES_THREAD_PARAM ? cardWakesThread?.id ?? null : threadSel
  const sideThread = sideId === null ? null : threads.find(t => t.id === sideId) ?? null
  const threadsKnown = !!strip.data || !!strip.error

  // A ?thread=card-wakes link for a bot that has no Card wakes thread yet: say so, show the chat.
  useEffect(() => {
    if (threadSel !== CARD_WAKES_THREAD_PARAM || !threadsKnown || cardWakesThread) return
    setNotice(`${agent.name} has no Card wakes thread yet.`)
    panel(null, { replace: true })
  }, [threadSel, threadsKnown, cardWakesThread, agent.name, panel, setNotice])

  // Opening a panel (Work, a side thread) closes the reply-thread pane: one pane at a time.
  useEffect(() => { if (view !== 'chat' || threadSel !== null) setReplyThread(null) }, [view, threadSel])

  const renameSideThread = async (t: ChatThread, next: string) => {
    if (next.trim() === '' || next === t.title) return
    try {
      const r = await api.patch<{ thread: ChatThread }>(`${base}/threads/${t.id}`, { title: next })
      setThreads(cur => cur.map(x => (x.id === r.thread.id ? r.thread : x)))
    } catch (e) {
      setSendError(e instanceof Error ? e.message : 'Could not rename this side thread')
    }
  }

  const closeSideThread = async (t: ChatThread) => {
    if (
      !(await confirm({
        title: `Close the side thread "${t.title}"?`,
        message: 'It stops showing here and its messages are kept. Your main conversation with this bot is not changed.',
        confirmLabel: 'Close side thread',
      }))
    )
      return
    try {
      await api.patch(`${base}/threads/${t.id}`, { archived: true })
      setThreads(cur => cur.filter(x => x.id !== t.id))
      panel(null)
    } catch (e) {
      setSendError(e instanceof Error ? e.message : 'Could not close this side thread')
    }
  }

  const clearSideThread = async (t: ChatThread) => {
    if (
      !(await confirm({
        title: `Clear the side thread "${t.title}"?`,
        message: `Only this side thread's messages are deleted. Your main conversation with ${agent.name} is not changed.`,
        confirmLabel: 'Clear side thread',
        danger: true,
      }))
    )
      return
    try {
      await api.del(`${base}/messages?thread_id=${t.id}`)
      updateThread(messagesKey(slug, t.id), cur => ({ ...cur, messages: [], reply_threads: {} }))
      void loadThreads()
    } catch (e) {
      setSendError(actionErrorMessage(e, 'Could not clear this side thread'))
    }
  }

  const openReplyThread = async (m: ChatMessage, known?: ReplyThreadSummary) => {
    setSendError(null)
    onCloseAuxiliaryPanels()
    if (view !== 'chat' || threadSel !== null) panel(null, { replace: true })
    if (known) setReplyThread({ threadId: known.thread_id, parent: m })
    try {
      const r = await api.post<ReplyThreadOpenResponse>(`${base}/messages/${m.id}/thread`, {})
      setReplyThread({ threadId: r.thread.id, parent: m })
    } catch (e) {
      setReplyThread(null)
      setSendError(actionErrorMessage(e, 'Could not open the thread'))
    }
  }

  /**
   * obj 902802: open a reply thread from just its parent message id (the
   * message may not be loaded — e.g. rehydrating `?reply=<id>` after a reload
   * or a browser Back/forward). The server's answer supplies the parent.
   */
  const openReplyThreadByParentId = async (parentId: number) => {
    setSendError(null)
    onCloseAuxiliaryPanels()
    if (view !== 'chat' || threadSel !== null) panel(null, { replace: true })
    try {
      const r = await api.post<ReplyThreadOpenResponse>(`${base}/messages/${parentId}/thread`, {})
      setReplyThread({ threadId: r.thread.id, parent: r.parent })
    } catch (e) {
      setReplyThread(null)
      setSendError(actionErrorMessage(e, 'Could not open the thread'))
    }
  }

  /**
   * obj 902646: open a thread from its recent-activity row. The parent may be
   * older than the messages on screen, so when it is not loaded the server's
   * answer supplies it.
   */
  const openReplyThreadById = async (parentId: number, threadId: number, loaded?: ChatMessage) => {
    if (loaded) return openReplyThread(loaded, { thread_id: threadId, reply_count: 0, last_reply_at: null })
    return openReplyThreadByParentId(parentId)
  }

  return {
    threads,
    loadThreads,
    cardWakesThread,
    sideId,
    sideThread,
    replyThread,
    setReplyThread,
    renameSideThread,
    closeSideThread,
    clearSideThread,
    openReplyThread,
    openReplyThreadById,
    openReplyThreadByParentId,
  }
}
