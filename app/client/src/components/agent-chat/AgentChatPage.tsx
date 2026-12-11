/**
 * Built-in bot chat page shell (obj 719987; user-facing terminology "bot" in
 * obj 900327). Sub-modules hold helpers (`chat-helpers.ts`), lane state &
 * actions (`useConversationLane.ts`), header (`ConversationHeader.tsx`),
 * composer (`ConversationComposer.tsx`), message/thread rows (`MessageRow.tsx`)
 * and conversation view (`ConversationView.tsx`).
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import { useLocation, useNavigate, useParams, useSearchParams } from 'react-router-dom'
import { useAuth } from '../../context/AuthContext'
import { Alert, Button, EmptyState, Skeleton, cn } from '../ui'
import {
  REPLY_PARAM,
  THREAD_PARAM,
  VIEW_PARAM,
  botViewFromParams,
  legacyBotChatParams,
  replyFromParams,
  threadFromParams,
} from './bot-chat-panels'
import { mergeThread } from './thread-merge'
import { BotSidebar, NewBotDialog } from './BotSidebar'
import { useBotSidebar } from './useBotSidebar'
import { useBotStatus } from './useBotStatus'
import { singleWorkspace, useLoopsSummary } from '../loops/loops-api'
import {
  AGENTS_KEY,
  fetchAgents,
  prefetchBot,
  readCache,
  setChatCacheScope,
  useCached,
  writeCache,
} from './chat-cache'
import {
  BOT_LIST_COLLAPSED_KEY,
  CHAT_PAGE_ROOT_CLASS,
  IDLE_PREFETCH_BOTS,
  readBotListCollapsed,
  type PanelRequest,
} from './chat-helpers'
import { ConversationSkeleton } from './MessageRow'
import { Conversation } from './ConversationView'
import { COLOUR_CLASSES, type AgentsResponse, type ChatAgentInfo } from './types'

// Re-export facade so callers and tests importing `./AgentChatPage` stay unchanged.
export {
  BOT_LIST_COLLAPSED_KEY,
  CHAT_PAGE_ROOT_CLASS,
  friendlyModelName,
  readBotListCollapsed,
  suggestionsFor,
  type PanelRequest,
} from './chat-helpers'
export { FoldedActivity, FoldedCardWakes, SideThreadLinks, ThreadableMessage } from './MessageRow'
export { mergeThread }
export type { BotView } from './bot-chat-panels'

/**
 * `workspace` (obj 901867) is the top bar's selection (one slug, or 'all'); it
 * scopes the sidebar's Running work section. Omitted = no such section.
 */
export function AgentChatPage({ workspace }: { workspace?: string } = {}) {
  const { slug } = useParams<{ slug?: string }>()
  const navigate = useNavigate()
  const location = useLocation()
  const fromList = (location.state as { fromList?: boolean } | null)?.fromList === true
  const [listCollapsed, setListCollapsed] = useState(readBotListCollapsed)
  const toggleList = useCallback(() => {
    setListCollapsed(prev => {
      const next = !prev
      try { window.localStorage.setItem(BOT_LIST_COLLAPSED_KEY, next ? '1' : '0') } catch { /* not saved; still toggles */ }
      return next
    })
  }, [])

  const [params, setParams] = useSearchParams()
  const promptParam = params.get('prompt')
  const promptFromUrl = useMemo(
    () => (promptParam && slug ? { slug, text: promptParam.slice(0, 2000) } : null),
    [promptParam, slug],
  )
  const [keptPrompt, setKeptPrompt] = useState<{ slug: string; text: string } | null>(promptFromUrl)
  useEffect(() => { if (promptFromUrl) setKeptPrompt(promptFromUrl) }, [promptFromUrl])
  const pendingPrompt = promptFromUrl ?? keptPrompt
  useEffect(() => {
    if (!params.has('prompt')) return
    setParams(p => {
      const next = new URLSearchParams(p)
      next.delete('prompt')
      return next
    }, { replace: true })
  }, [params, setParams])

  const { user } = useAuth()
  const isAdmin = user?.role === 'admin'
  setChatCacheScope(user ? String(user.id) : null)
  const bots = useCached<AgentsResponse>(AGENTS_KEY, fetchAgents, 'Could not load agents')
  const data = bots.data ?? null
  const load = bots.reload
  const error = bots.error
  const [newBotOpen, setNewBotOpen] = useState(false)
  const sidebar = useBotSidebar()
  const activeWs = singleWorkspace(workspace)
  const { status: liveStatus } = useBotStatus(activeWs)
  const { summary: allLoops, enabled: loopsEnabled } = useLoopsSummary({ workspace: activeWs })
  const loopsByOwner = loopsEnabled === true ? allLoops?.by_owner ?? null : null

  const legacy = useMemo(() => legacyBotChatParams(params), [params])
  const canonical = legacy ?? params
  const view = botViewFromParams(canonical)
  const threadSel = threadFromParams(canonical)
  const replySel = replyFromParams(canonical)
  useEffect(() => {
    if (legacy) setParams(legacy, { replace: true, state: location.state })
  }, [legacy, setParams, location.state])

  const setPanel = useCallback((next: PanelRequest, opts?: { replace?: boolean }) => {
    const st = (location.state as { fromList?: boolean; panel?: boolean } | null) ?? {}
    const hasPanel = canonical.has(VIEW_PARAM) || canonical.has(THREAD_PARAM)
    if (next === null) {
      if (!hasPanel) return
      if (st.panel && !opts?.replace) {
        navigate(-1)
        return
      }
      setParams(p => {
        const n = new URLSearchParams(legacyBotChatParams(p) ?? p)
        n.delete(VIEW_PARAM)
        n.delete(THREAD_PARAM)
        return n
      }, { replace: true, state: { ...st, panel: false } })
      return
    }
    const replace = !!opts?.replace || hasPanel
    setParams(p => {
      const n = new URLSearchParams(legacyBotChatParams(p) ?? p)
      n.delete(VIEW_PARAM)
      n.delete(THREAD_PARAM)
      // One pane at a time: opening Work or a side thread closes an open reply thread.
      n.delete(REPLY_PARAM)
      if (next.view && next.view !== 'chat') n.set(VIEW_PARAM, next.view)
      if (next.thread !== undefined && next.thread !== null) n.set(THREAD_PARAM, String(next.thread))
      return n
    }, { replace, state: replace ? st : { ...st, panel: true } })
  }, [canonical, location.state, navigate, setParams])

  /**
   * obj 902802 (L-27 C4): the open reply thread's parent message id lives in
   * `?reply=<id>`, same push/replace discipline as setPanel, so browser/mobile
   * Back from a reply thread lands back on Main, and a reload reopens it.
   */
  const setReplyParam = useCallback((id: number | null, opts?: { replace?: boolean }) => {
    const st = (location.state as { fromList?: boolean; panel?: boolean } | null) ?? {}
    const hasReply = canonical.has(REPLY_PARAM)
    if (id === null) {
      if (!hasReply) return
      if (st.panel && !opts?.replace) {
        navigate(-1)
        return
      }
      setParams(p => {
        const n = new URLSearchParams(legacyBotChatParams(p) ?? p)
        n.delete(REPLY_PARAM)
        return n
      }, { replace: true, state: { ...st, panel: false } })
      return
    }
    const replace = !!opts?.replace || hasReply
    setParams(p => {
      const n = new URLSearchParams(legacyBotChatParams(p) ?? p)
      n.delete(VIEW_PARAM)
      n.delete(THREAD_PARAM)
      n.set(REPLY_PARAM, String(id))
      return n
    }, { replace, state: replace ? st : { ...st, panel: true } })
  }, [canonical, location.state, navigate, setParams])

  const active = data?.agents.find(a => a.slug === slug) ?? null
  useEffect(() => {
    if (active && !promptFromUrl && keptPrompt?.slug === active.slug) setKeptPrompt(null)
  }, [active, promptFromUrl, keptPrompt])

  const pick = (s: string, search = '') => navigate(`/chat/${s}${search}`, { state: { fromList: !active } })
  const back = () => {
    if (fromList) navigate(-1)
    else navigate('/chat', { replace: true })
  }

  const { markRead, setActive } = sidebar
  const activeSlug = active?.slug ?? null
  useEffect(() => {
    setActive(activeSlug)
    return () => setActive(null)
  }, [activeSlug, setActive])

  const mergeAgent = (a: ChatAgentInfo) => {
    const d = readCache<AgentsResponse>(AGENTS_KEY)
    if (d) writeCache<AgentsResponse>(AGENTS_KEY, { ...d, agents: d.agents.map(x => (x.slug === a.slug ? { ...x, ...a } : x)) })
  }

  const sidebarBots = sidebar.state?.bots
  const warmOrder = useMemo(() => {
    const entries = sidebarBots ?? {}
    const pinned = Object.entries(entries)
      .filter(([, b]) => b.pinned && !b.hidden)
      .sort(([sa, a], [sb, b]) => a.pin_position - b.pin_position || sa.localeCompare(sb))
      .map(([s]) => s)
    const listed = (data?.agents ?? []).map(a => a.slug)
    const known = new Set(listed)
    return [...new Set([...pinned, ...listed])]
      .filter(s => known.has(s) && !entries[s]?.hidden)
      .slice(0, IDLE_PREFETCH_BOTS)
      .join('\n')
  }, [sidebarBots, data?.agents])

  useEffect(() => {
    if (!warmOrder) return
    const run = () => warmOrder.split('\n').forEach(prefetchBot)
    const w = window as Window & { requestIdleCallback?: (cb: () => void, o?: { timeout: number }) => number; cancelIdleCallback?: (id: number) => void }
    if (w.requestIdleCallback) {
      const id = w.requestIdleCallback(run, { timeout: 2000 })
      return () => w.cancelIdleCallback?.(id)
    }
    const t = setTimeout(run, 300)
    return () => clearTimeout(t)
  }, [warmOrder])

  if (error && !data) {
    return <div className="p-6"><Alert tone="alarm">{error}</Alert></div>
  }
  if (!data) {
    return (
      <div className={CHAT_PAGE_ROOT_CLASS} aria-busy="true" aria-label="Loading agents">
        <div className={cn('h-full w-full shrink-0 space-y-2 border-line bg-surface-1 p-4 split:w-[300px] split:border-r', slug ? 'hidden split:block' : 'block')}>
          {[0, 1, 2].map(i => <Skeleton key={i} className="h-14 w-full rounded-lg" />)}
        </div>
        <div className={cn('h-full min-w-0 flex-1', slug ? 'block' : 'hidden split:block')}>
          <ConversationSkeleton />
        </div>
      </div>
    )
  }

  if (data.agents.length === 0) {
    return (
      <div className="flex h-full items-center justify-center px-4">
        <EmptyState
          icon={<span className={cn('grid h-full w-full place-items-center rounded-lg border font-display text-sm font-semibold', COLOUR_CLASSES.green.tile)}>AI</span>}
          title="No agents yet"
          description={
            isAdmin
              ? 'An agent is an assistant you talk to here. Tell it the outcome you want and it hands bigger jobs to the board. Press New agent to add one.'
              : 'Your administrator has not added any agents yet.'
          }
          action={
            isAdmin ? (
              <div className="flex flex-wrap justify-center gap-2">
                <Button variant="primary" onClick={() => setNewBotOpen(true)}>New agent</Button>
              </div>
            ) : undefined
          }
        />
        {newBotOpen && <NewBotDialog devBotName={null} onClose={() => setNewBotOpen(false)} />}
      </div>
    )
  }

  return (
    <div className={CHAT_PAGE_ROOT_CLASS} data-testid="chat-page">
      <aside
        data-testid="bots-list"
        className={cn('relative h-full w-full shrink-0 border-line bg-surface-1 split:w-[300px] split:border-r', active ? (listCollapsed ? 'hidden' : 'hidden split:block') : 'block')}
      >
        <BotSidebar
          data={data}
          active={active?.slug ?? null}
          onPick={pick}
          onPrefetch={prefetchBot}
          isAdmin={isAdmin}
          sidebar={sidebar}
          liveStatus={liveStatus}
          loopsByOwner={loopsByOwner}
          workspace={workspace}
          onAgentChanged={mergeAgent}
          onAgentDeleted={gone => {
            if (gone === active?.slug) navigate('/chat')
            void load()
          }}
        />
      </aside>
      <section data-testid="bots-detail" className={cn('relative h-full min-w-0 flex-1', active ? 'block' : 'hidden split:block')}>
        {active ? (
          <Conversation
            key={active.slug}
            agent={active}
            onBack={back}
            listCollapsed={listCollapsed}
            onToggleList={toggleList}
            initialText={pendingPrompt?.slug === active.slug ? pendingPrompt.text : ''}
            meta={data}
            isAdmin={isAdmin}
            onAgentChanged={mergeAgent}
            onActivity={() => void markRead(active.slug)}
            view={view}
            thread={threadSel}
            onPanel={setPanel}
            replyParam={replySel}
            onReplyParam={setReplyParam}
            live={liveStatus?.bots[active.slug]}
            workspace={workspace}
          />
        ) : (
          <div className="flex h-full items-center justify-center px-6">
            <EmptyState
              title={slug ? `No agent called "${slug}"` : 'Pick an agent'}
              description="Each agent keeps one ongoing conversation with you — opening an agent reopens that conversation, it does not create a new agent. History is stored on this server only."
              compact
            />
          </div>
        )}
      </section>
    </div>
  )
}
