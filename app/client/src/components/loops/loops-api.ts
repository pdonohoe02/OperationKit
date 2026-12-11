import { useCallback, useEffect, useRef, useState } from 'react'
import type {
  BotLoopCounts,
  LoopFeedItem,
  LoopsFeedPage,
  LoopsSummary,
  LoopStatusFilter,
} from '@operationkit/shared'
import { api, ApiError } from '../../lib/api'
import { subscribeServerMessages } from '../../hooks/useWebSocket'
import { NEEDS_YOU_CHANGED_EVENT } from '../decisions/DecisionQA'

export type { BotLoopCounts, LoopFeedItem, LoopsFeedPage, LoopsSummary } from '@operationkit/shared'

/* Loops UI wire types and data hooks (obj 902222, card 6 of docs/design/LOOPS.md).
   Wire shapes come from `@operationkit/shared` (app/shared/loops.ts), shared
   with GET /api/loops and GET /api/loops/summary (routes/loops.ts, card 2).
   Every display status comes from the server's loopDisplayStatus(); nothing
   here re-decides it.

   Kill switch: until settings.loops_enabled='1' every /api/loops call answers
   403 `loops_disabled`, except GET /api/loops/status (always 200 `{enabled}`).
   The hooks ask that first and fetch nothing else while loops are off, so no
   ordinary page logs a 403. They report it as `enabled: false`, and the nav
   entry, the badge and the bot Loops tab stay hidden. */

/**
 * The bot list's loop label (Operator's comment 2, obj 902315; L-27 A5+C4(A)):
 * loop counts instead of "Working".
 *   - `tone: 'needs'`   = orange needs-you chip (true human blockers)
 *   - `tone: 'review'`  = quiet violet Ready to close chip when blockers = 0
 *   - `tone: 'neutral'` = plain loop count / All loops closed / No loops yet
 */
export function botLoopLabel(c: BotLoopCounts | undefined): { text: string; tone: 'needs' | 'review' | 'neutral' } {
  if (c && c.needs_you > 0) return { text: `${c.needs_you} needs you`, tone: 'needs' }
  const ready = c ? (c.closable_review ?? c.review) : 0
  if (ready > 0) return { text: `${ready} ready to close`, tone: 'review' }
  if (c && c.active > 0) return { text: `${c.active} ${c.active === 1 ? 'loop' : 'loops'}`, tone: 'neutral' }
  if (c && c.closed > 0) return { text: 'All loops closed', tone: 'neutral' }
  return { text: 'No loops yet', tone: 'neutral' }
}

/** The chat header's subtitle: "3 loops · 1 needs you" (obj 902315). */
export function botLoopSubtitle(c: BotLoopCounts | undefined): string {
  if (!c || (c.active === 0 && c.closed === 0)) return 'No loops yet'
  if (c.active === 0) return 'All loops closed'
  const parts = [`${c.active} ${c.active === 1 ? 'loop' : 'loops'}`]
  if (c.needs_you > 0) parts.push(`${c.needs_you} needs you`)
  if (c.review > 0) parts.push(`${c.review} ready for review`)
  return parts.join(' · ')
}

export const LOOPS_DISABLED_CODE = 'loops_disabled'

/** True for the server's "loops are switched off" answer (403 loops_disabled). */
export function isLoopsDisabled(e: unknown): boolean {
  if (!(e instanceof ApiError) || e.status !== 403) return false
  const body = e.body as { code?: unknown } | null
  return !!body && body.code === LOOPS_DISABLED_CODE
}

/** A workspace slug the feed may be scoped to, or undefined for "every workspace I can see". */
export function singleWorkspace(workspace: string | null | undefined): string | undefined {
  return workspace && workspace !== 'all' ? workspace : undefined
}

export interface LoopFeedQuery {
  workspace?: string
  ownerBot?: string
  helperBot?: string
  status?: LoopStatusFilter[]
  /** A user id, or 'me'. */
  requestedBy?: number | 'me'
  before?: string | null
  limit?: number
}

/** The query string of GET /api/loops. Only the params the route accepts (it 400s on any other). */
export function loopFeedPath(q: LoopFeedQuery): string {
  const p = new URLSearchParams()
  if (q.workspace) p.set('workspace', q.workspace)
  if (q.ownerBot) p.set('owner_bot', q.ownerBot)
  if (q.helperBot) p.set('helper_bot', q.helperBot)
  if (q.status && q.status.length) p.set('status', q.status.join(','))
  if (q.requestedBy != null) p.set('requested_by', String(q.requestedBy))
  if (q.before) p.set('before', q.before)
  if (q.limit) p.set('limit', String(q.limit))
  const s = p.toString()
  return s ? `/loops?${s}` : '/loops'
}

export function loopSummaryPath(workspace?: string, ownerBot?: string): string {
  const p = new URLSearchParams()
  if (workspace) p.set('workspace', workspace)
  if (ownerBot) p.set('owner_bot', ownerBot)
  const s = p.toString()
  return s ? `/loops/summary?${s}` : '/loops/summary'
}

/**
 * Whether loops are on, as last seen by any hook in this tab. Shared so the nav
 * and a page agree without a second request; `null` = not asked yet.
 */
let lastKnownEnabled: boolean | null = null
export function loopsEnabledKnown(): boolean | null {
  return lastKnownEnabled
}
/** Test seam. */
export function resetLoopsEnabledForTest(): void {
  lastKnownEnabled = null
  statusInFlight = null
}

/** The kill-switch probe: GET /api/loops/status → `{ enabled }`. */
export const LOOPS_STATUS_PATH = '/loops/status'

let statusInFlight: Promise<boolean | null> | null = null
/**
 * Whether loops are on, from the always-200 status route. Concurrent callers (the nav and a
 * page mounting together) share one request. `null` = could not tell.
 */
export function fetchLoopsEnabled(): Promise<boolean | null> {
  if (!statusInFlight) {
    statusInFlight = api.get<{ enabled?: unknown }>(LOOPS_STATUS_PATH)
      .then(r => (r && typeof r === 'object' && typeof r.enabled === 'boolean' ? r.enabled : null))
      .catch(() => null)
      .finally(() => { statusInFlight = null })
  }
  return statusInFlight
}

/** Fired after a person changes a loop in this tab, so badges and strips refresh at once. */
export const LOOPS_CHANGED_EVENT = 'cc:loops-changed'

/** Tell this tab's Feed, nav badge and loop strips that a loop just changed. */
export function notifyLoopsChanged(): void {
  try {
    window.dispatchEvent(new Event(LOOPS_CHANGED_EVENT))
  } catch {
    /* non-browser */
  }
}

export const LOOPS_POLL_MS = 30_000

/**
 * Counts per display status (the nav badge and the status strips). Polls while
 * loops are on; once the server says they are off it stops polling and only
 * re-asks when the window regains focus, so a switched-off install costs one
 * request per focus, not one per 30 s.
 */
export function useLoopsSummary({
  workspace,
  ownerBot,
  pollMs = LOOPS_POLL_MS,
}: { workspace?: string; ownerBot?: string; pollMs?: number } = {}): {
  summary: LoopsSummary | null
  enabled: boolean | null
  refresh: () => Promise<void>
} {
  const [summary, setSummary] = useState<LoopsSummary | null>(null)
  const [enabled, setEnabled] = useState<boolean | null>(lastKnownEnabled)
  const enabledRef = useRef(enabled)
  const path = loopSummaryPath(workspace, ownerBot)
  const refresh = useCallback(async () => {
    // Not known to be on: ask the switch first (always a 200), so an install with loops off
    // never requests the summary and no ordinary page logs a 403 (e2e expectClean).
    if (enabledRef.current !== true) {
      const on = await fetchLoopsEnabled()
      if (on === null) return /* unknown (old server, network): ask again on the next focus */
      if (!on) {
        lastKnownEnabled = false
        enabledRef.current = false
        setEnabled(false)
        setSummary(null)
        return
      }
    }
    try {
      const s = await api.get<LoopsSummary>(path)
      // Anything but a summary (an old server, a stub) says nothing about the switch.
      if (!s || typeof s !== 'object' || !s.counts) return
      lastKnownEnabled = true
      enabledRef.current = true
      setEnabled(true)
      setSummary(s)
    } catch (e) {
      if (isLoopsDisabled(e)) {
        lastKnownEnabled = false
        enabledRef.current = false
        setEnabled(false)
        setSummary(null)
      }
      /* any other failure: keep the last answer; the next tick retries */
    }
  }, [path])
  useEffect(() => {
    void refresh()
    const t = setInterval(() => {
      if (enabledRef.current !== false) void refresh()
    }, pollMs)
    const onFocus = () => void refresh()
    window.addEventListener('focus', onFocus)
    window.addEventListener(LOOPS_CHANGED_EVENT, onFocus)
    window.addEventListener(NEEDS_YOU_CHANGED_EVENT, onFocus)
    const offWs = subscribeServerMessages(msg => {
      if ((msg as { type?: string }).type === 'decisions_changed' && enabledRef.current !== false) void refresh()
    })
    return () => {
      clearInterval(t)
      window.removeEventListener('focus', onFocus)
      window.removeEventListener(LOOPS_CHANGED_EVENT, onFocus)
      window.removeEventListener(NEEDS_YOU_CHANGED_EVENT, onFocus)
      offWs()
    }
  }, [refresh, pollMs])
  return { summary, enabled, refresh }
}

/**
 * One feed, paged with `next_before`. Changing the query starts over. `error`
 * is a plain sentence; `disabled` is the kill switch.
 */
export function useLoopFeed(query: LoopFeedQuery | null): {
  loops: LoopFeedItem[]
  loading: boolean
  loadingMore: boolean
  error: string | null
  disabled: boolean
  hasMore: boolean
  loadMore: () => Promise<void>
  reload: () => Promise<void>
} {
  const [loops, setLoops] = useState<LoopFeedItem[]>([])
  const [next, setNext] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadingMore, setLoadingMore] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [disabled, setDisabled] = useState(false)
  const key = query ? loopFeedPath({ ...query, before: null }) : null
  const keyRef = useRef(key)
  keyRef.current = key

  const fail = (e: unknown) => {
    if (isLoopsDisabled(e)) {
      lastKnownEnabled = false
      setDisabled(true)
      setError(null)
    } else {
      setError(e instanceof Error ? e.message : 'Could not load loops')
    }
  }

  const reload = useCallback(async () => {
    if (!query || !key) return
    const asked = key
    setLoading(true)
    try {
      const page = await api.get<LoopsFeedPage>(loopFeedPath(query))
      if (keyRef.current !== asked) return
      if (!page || !Array.isArray(page.loops)) throw new Error('Could not load loops')
      lastKnownEnabled = true
      setDisabled(false)
      setLoops(page.loops)
      setNext(page.next_before)
      setError(null)
    } catch (e) {
      if (keyRef.current === asked) fail(e)
    } finally {
      if (keyRef.current === asked) setLoading(false)
    }
    // `query` is captured through `key`, which serialises every field.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key])

  const loadMore = useCallback(async () => {
    if (!query || !key || !next) return
    const asked = key
    setLoadingMore(true)
    try {
      const page = await api.get<LoopsFeedPage>(loopFeedPath({ ...query, before: next }))
      if (keyRef.current !== asked) return
      setLoops(prev => {
        const seen = new Set(prev.map(l => l.id))
        return [...prev, ...page.loops.filter(l => !seen.has(l.id))]
      })
      setNext(page.next_before)
    } catch (e) {
      if (keyRef.current === asked) fail(e)
    } finally {
      if (keyRef.current === asked) setLoadingMore(false)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, next])

  useEffect(() => {
    setLoops([])
    setNext(null)
    void reload()
  }, [reload])

  useEffect(() => {
    const onChange = () => void reload()
    window.addEventListener(LOOPS_CHANGED_EVENT, onChange)
    window.addEventListener(NEEDS_YOU_CHANGED_EVENT, onChange)
    const offWs = subscribeServerMessages(msg => {
      if ((msg as { type?: string }).type === 'decisions_changed') void reload()
    })
    return () => {
      window.removeEventListener(LOOPS_CHANGED_EVENT, onChange)
      window.removeEventListener(NEEDS_YOU_CHANGED_EVENT, onChange)
      offWs()
    }
  }, [reload])

  return { loops, loading, loadingMore, error, disabled, hasMore: !!next, loadMore, reload }
}
