import { useCallback, useEffect, useRef, useState } from 'react'
import type {
  LoopFeedPageResponse,
  PagedFeedItem,
  PinnedFeedItem,
} from '@operationkit/shared'
import { api } from '../../lib/api'
import { NEEDS_YOU_CHANGED_EVENT } from '../decisions/DecisionQA'
import { subscribeServerMessages } from '../../hooks/useWebSocket'
import {
  LOOPS_CHANGED_EVENT,
  fetchLoopsEnabled,
  isLoopsDisabled,
  loopsEnabledKnown,
} from '../loops/loops-api'

export type {
  FeedDecisionRef,
  FeedGroup,
  LoopFeedPageResponse,
  PagedFeedItem,
  PinnedFeedItem,
} from '@operationkit/shared'

/* The Feed page's data (obj 902316, Calm redesign 8/9). Wire shapes come from
   `@operationkit/shared` (app/shared/loops.ts), shared with
   GET /api/loops/feed (routes/loops.ts → services/loops/feed-page.ts):

     pinned        loops that need a decision (first page only)
     pinned_total  how many need one, even past the pinned cap
     decisions     obj 902670: the Needs you badge's decisions, split into the
                   ones on those loops and the ones on no open loop (first page only)
     loops         every other loop: open, then ready for review, then closed,
                   each by last worked on, one page at a time
     next_cursor   the next page; null = the end

   Only the first page is fetched on load. More pages come as the person
   scrolls (useLoadMoreSentinel), never everything at once. */

/** Rows per page. The server allows 1-50 and defaults to 20. */
export const FEED_PAGE_SIZE = 20

export interface FeedQuery {
  workspace?: string
  ownerBot?: string
  /** A user id, or 'me'. */
  requestedBy?: number | 'me'
}

/** The query string of GET /api/loops/feed. Only the params the route accepts (it 400s on any other). */
export function feedPagePath(q: FeedQuery, cursor?: string | null, limit: number = FEED_PAGE_SIZE): string {
  const p = new URLSearchParams()
  if (q.workspace) p.set('workspace', q.workspace)
  if (q.ownerBot) p.set('owner_bot', q.ownerBot)
  if (q.requestedBy != null) p.set('requested_by', String(q.requestedBy))
  if (cursor) p.set('cursor', cursor)
  p.set('limit', String(limit))
  return `/loops/feed?${p.toString()}`
}

/**
 * Appends a page to what is already shown, dropping any loop already there
 * (pinned or an earlier page). A loop can come round twice when it changes
 * group mid-scroll (open → closed); the first copy stays.
 */
export function appendPage<T extends { id: number }>(shown: T[], page: T[], also: Array<{ id: number }> = []): T[] {
  const seen = new Set<number>([...shown.map(l => l.id), ...also.map(l => l.id)])
  const fresh: T[] = []
  for (const l of page) {
    if (seen.has(l.id)) continue
    seen.add(l.id)
    fresh.push(l)
  }
  return fresh.length ? [...shown, ...fresh] : shown
}

/** Whether loops are switched on: asks the always-200 status route once. null = not known yet. */
export function useLoopsEnabled(): boolean | null {
  const [enabled, setEnabled] = useState<boolean | null>(loopsEnabledKnown())
  useEffect(() => {
    let live = true
    void fetchLoopsEnabled().then(on => { if (live && on !== null) setEnabled(on) })
    return () => { live = false }
  }, [])
  return enabled
}

/** The first page's `decisions.outside`, as ids; [] from an older server or on anything malformed. */
export function outsideIdsOf(page: Pick<LoopFeedPageResponse, 'decisions'>): number[] {
  const ids = page.decisions?.outside
  return Array.isArray(ids) ? ids.filter((x): x is number => Number.isSafeInteger(x)) : []
}

export interface LoopFeedPages {
  pinned: PinnedFeedItem[]
  pinnedTotal: number
  /**
   * obj 902670: ids of the decisions on the Needs you badge that no loop row
   * here shows (a card in no loop, or in a closed or dropped loop). Empty when
   * there are none or the server did not say.
   */
  outsideDecisionIds: number[]
  loops: PagedFeedItem[]
  /** The first page is on its way (nothing to show yet). */
  loading: boolean
  /** The first page failed: a plain sentence. */
  error: string | null
  /** The server says loops are switched off. */
  disabled: boolean
  hasMore: boolean
  loadingMore: boolean
  /** A later page failed: a plain sentence; `loadMore` retries it. */
  moreError: string | null
  loadMore: () => void
  reload: () => void
}

function message(e: unknown, fallback: string): string {
  return e instanceof Error && e.message ? e.message : fallback
}

/**
 * The Feed, page by page. `query = null` fetches nothing (loops not known to be
 * on yet). Changing the query starts over from the first page. `loadMore` is
 * safe to call repeatedly: one page is in flight at a time.
 */
export function useLoopFeedPages(query: FeedQuery | null, pageSize: number = FEED_PAGE_SIZE): LoopFeedPages {
  const [pinned, setPinned] = useState<PinnedFeedItem[]>([])
  const [pinnedTotal, setPinnedTotal] = useState(0)
  const [outsideDecisionIds, setOutsideDecisionIds] = useState<number[]>([])
  const [loops, setLoops] = useState<PagedFeedItem[]>([])
  const [next, setNext] = useState<string | null>(null)
  const [loading, setLoading] = useState(query !== null)
  const [error, setError] = useState<string | null>(null)
  const [disabled, setDisabled] = useState(false)
  const [loadingMore, setLoadingMore] = useState(false)
  const [moreError, setMoreError] = useState<string | null>(null)

  const key = query ? feedPagePath(query, null, pageSize) : null
  const queryRef = useRef(query)
  queryRef.current = query
  // Bumped on every reload, so an answer for an older query or an older reload is dropped.
  const gen = useRef(0)
  const busy = useRef(false)
  const pinnedRef = useRef<PinnedFeedItem[]>([])
  const nextRef = useRef<string | null>(null)

  const reload = useCallback(() => {
    const q = queryRef.current
    const my = ++gen.current
    busy.current = false
    setLoadingMore(false)
    setMoreError(null)
    if (!q || !key) {
      setLoading(false)
      return
    }
    setLoading(true)
    setError(null)
    api.get<LoopFeedPageResponse>(feedPagePath(q, null, pageSize))
      .then(page => {
        if (gen.current !== my) return
        if (!page || !Array.isArray(page.loops)) throw new Error('Could not load the feed')
        const pins = page.pinned ?? []
        pinnedRef.current = pins
        nextRef.current = page.next_cursor
        setPinned(pins)
        setPinnedTotal(page.pinned_total ?? pins.length)
        setOutsideDecisionIds(outsideIdsOf(page))
        setLoops(appendPage([], page.loops, pins))
        setNext(page.next_cursor)
        setDisabled(false)
      })
      .catch(e => {
        if (gen.current !== my) return
        if (isLoopsDisabled(e)) setDisabled(true)
        else setError(message(e, 'Could not load the feed'))
      })
      .finally(() => { if (gen.current === my) setLoading(false) })
  }, [key, pageSize])

  const loadMore = useCallback(() => {
    const q = queryRef.current
    const cursor = nextRef.current
    if (!q || !cursor || busy.current) return
    busy.current = true
    const my = gen.current
    setLoadingMore(true)
    setMoreError(null)
    api.get<LoopFeedPageResponse>(feedPagePath(q, cursor, pageSize))
      .then(page => {
        if (gen.current !== my) return
        if (!page || !Array.isArray(page.loops)) throw new Error('Could not load more loops')
        nextRef.current = page.next_cursor
        setLoops(prev => appendPage(prev, page.loops, pinnedRef.current))
        setNext(page.next_cursor)
      })
      .catch(e => {
        if (gen.current !== my) return
        if (isLoopsDisabled(e)) setDisabled(true)
        else setMoreError(message(e, 'Could not load more loops'))
      })
      .finally(() => {
        if (gen.current !== my) return
        busy.current = false
        setLoadingMore(false)
      })
  }, [pageSize])

  useEffect(() => {
    pinnedRef.current = []
    nextRef.current = null
    setPinned([])
    setPinnedTotal(0)
    setOutsideDecisionIds([])
    setLoops([])
    setNext(null)
    reload()
  }, [reload])

  // A person changed a loop in this tab (closed it, sent it back), or answered a decision
  // (obj 902452: inline in a row or in the pane): start over from the top, so a loop with no
  // decision left drops out of "Needs a decision" on the server's word.
  useEffect(() => {
    const onChange = () => reload()
    window.addEventListener(LOOPS_CHANGED_EVENT, onChange)
    window.addEventListener(NEEDS_YOU_CHANGED_EVENT, onChange)
    const offWs = subscribeServerMessages(msg => {
      if ((msg as { type?: string }).type === 'decisions_changed') reload()
    })
    return () => {
      window.removeEventListener(LOOPS_CHANGED_EVENT, onChange)
      window.removeEventListener(NEEDS_YOU_CHANGED_EVENT, onChange)
      offWs()
    }
  }, [reload])

  return { pinned, pinnedTotal, outsideDecisionIds, loops, loading, error, disabled, hasMore: !!next, loadingMore, moreError, loadMore, reload }
}

/** Whether this browser can watch the end of the list (jsdom and very old browsers cannot). */
export function canObserve(): boolean {
  return typeof window !== 'undefined' && typeof window.IntersectionObserver === 'function'
}

/** The nearest ancestor that scrolls (PageContainer's scroller), so the margin reads ahead in it; null = the viewport. */
function scrollParent(el: Element): Element | null {
  for (let p = el.parentElement; p; p = p.parentElement) {
    const o = window.getComputedStyle(p).overflowY
    if (o === 'auto' || o === 'scroll') return p
  }
  return null
}

/**
 * Infinite scroll: a ref for a sentinel element at the end of the list. When it
 * comes within `rootMargin` of the viewport, `onVisible` runs. The observer is
 * re-made whenever `watchKey` changes (pass the row count), so a page that is
 * too short to scroll still asks for the next one.
 */
export function useLoadMoreSentinel(onVisible: () => void, active: boolean, watchKey: unknown, rootMargin = '600px'): (el: Element | null) => void {
  const [el, setEl] = useState<Element | null>(null)
  const cb = useRef(onVisible)
  cb.current = onVisible
  useEffect(() => {
    if (!el || !active || !canObserve()) return
    const io = new window.IntersectionObserver(entries => {
      if (entries.some(e => e.isIntersecting)) cb.current()
    }, { root: scrollParent(el), rootMargin })
    io.observe(el)
    return () => io.disconnect()
  }, [el, active, watchKey, rootMargin])
  return setEl
}
