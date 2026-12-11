/**
 * Dashboard module: total cost over a selectable time window. Backed by
 * GET /api/costs/range, which buckets days against an IANA timezone (the
 * viewer's own browser zone) so day boundaries are real local days, not UTC.
 */
import { useState, useEffect, useCallback, useRef } from 'react'
import { ArrowRight } from 'lucide-react'
import { api } from '../lib/api'
import { Card, CardHeader, CardBody, SegmentedControl, Alert, Button, EmptyState, Skeleton, type TabItem } from './ui'
import { CircleDollarSign } from 'lucide-react'
import { formatCost, formatDate, friendlyError } from '../lib/format'

const TZ = (() => {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC' } catch { return 'UTC' }
})()

interface RangeResp {
  start: string
  end: string
  tz: string
  today: string
  totals: { cost_usd: number; tokens: number; sessions: number }
  all_time_usd: number
  by_account: Array<{ account_id: string; cost_usd: number; tokens: number; sessions: number }>
}

type Period = 'today' | '7d' | 'month' | 'lastMonth' | 'custom'

const PERIODS: Array<{ id: Period; label: string }> = [
  { id: 'today', label: 'Today' },
  { id: '7d', label: 'Last 7 days' },
  { id: 'month', label: 'This month' },
  { id: 'lastMonth', label: 'Last month' },
  { id: 'custom', label: 'Custom' },
]

const PERIOD_TABS: TabItem[] = PERIODS.map(p => ({ key: p.id, label: p.label }))

const ACCT_LABELS: Record<string, string> = {
  a: 'Account 1', b: 'Account 2', c: 'Account 3', d: 'Account 4', codex: 'Codex', unknown: 'Untracked',
}

// Local "YYYY-MM-DD" for an instant, in the viewer's own time zone.
function eKey(d: Date): string {
  return new Intl.DateTimeFormat('en-CA', { year: 'numeric', month: '2-digit', day: '2-digit' }).format(d)
}

// "Nov 12, 2026" for a YYYY-MM-DD day key (local noon avoids DST edges).
function dayLabel(key: string): string {
  return formatDate(`${key}T12:00:00`) || key
}
// Shift a YYYY-MM-DD key by N days (noon-UTC anchor dodges DST edges).
function shiftKey(key: string, days: number): string {
  const d = new Date(`${key}T12:00:00Z`)
  d.setUTCDate(d.getUTCDate() + days)
  return d.toISOString().slice(0, 10)
}

function rangeFor(period: Period, cs: string, ce: string): { start: string; end: string } {
  const today = eKey(new Date())
  const [y, m] = today.split('-').map(Number)
  switch (period) {
    case 'today': return { start: today, end: today }
    case '7d': return { start: shiftKey(today, -6), end: today }
    case 'month': return { start: `${today.slice(0, 7)}-01`, end: today }
    case 'lastMonth': {
      const pm = m === 1 ? 12 : m - 1
      const py = m === 1 ? y - 1 : y
      const last = new Date(Date.UTC(py, pm, 0)).getUTCDate()
      const mm = String(pm).padStart(2, '0')
      return { start: `${py}-${mm}-01`, end: `${py}-${mm}-${String(last).padStart(2, '0')}` }
    }
    default: return { start: cs || today, end: ce || today }
  }
}

function fmtTokens(t: number): string {
  if (t >= 1_000_000) return `${(t / 1_000_000).toFixed(1)}M`
  if (t >= 1_000) return `${(t / 1_000).toFixed(1)}K`
  return `${t}`
}

/* obj 902560: the card used to fetch ONCE. A single failed request (the ~5 s
   backend restart of a deploy, a proxy 502, a phone waking up offline) left
   "Something went wrong" on screen for good, while the tiles above it, which
   poll every 5 s, recovered on their own. Now a failure that can pass is
   retried after these waits, the card refreshes itself every minute, and a
   failed refresh never hides numbers it already has. */
export const COST_RETRY_DELAYS_MS = [2_000, 5_000, 15_000]
export const COST_REFRESH_MS = 60_000

/** Worth retrying: no answer at all, a timeout, a rate limit or a server/proxy error. */
function isTransient(err: unknown): boolean {
  const status = err && typeof err === 'object' && 'status' in err ? (err as { status: unknown }).status : undefined
  if (typeof status !== 'number' || status === 0) return true
  return status === 408 || status === 429 || status >= 500
}

export function CostModule() {
  const [period, setPeriod] = useState<Period>('today')
  const [customStart, setCustomStart] = useState('')
  const [customEnd, setCustomEnd] = useState('')
  const [data, setData] = useState<RangeResp | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  // Only the newest request may write state: a slow answer for the previous
  // period (or a retry that raced a period change) is dropped.
  const seq = useRef(0)
  const retryTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  const clearRetry = () => {
    if (retryTimer.current) clearTimeout(retryTimer.current)
    retryTimer.current = null
  }
  /** Any answer still in flight belongs to a window we left. */
  const dropInFlight = () => { seq.current += 1 }

  const load = useCallback(async (attempt = 0) => {
    const { start, end } = rangeFor(period, customStart, customEnd)
    const id = ++seq.current
    clearRetry()
    setLoading(true)
    if (attempt === 0) setError('')
    try {
      const d = await api.get<RangeResp>(`/costs/range?tz=${encodeURIComponent(TZ)}&start=${start}&end=${end}`)
      if (id !== seq.current) return
      setData(d)
      setError('')
      setLoading(false)
    } catch (err) {
      if (id !== seq.current) return
      if (isTransient(err) && attempt < COST_RETRY_DELAYS_MS.length) {
        // Stay in "loading" (skeleton, or the last numbers) while it retries.
        retryTimer.current = setTimeout(() => { void load(attempt + 1) }, COST_RETRY_DELAYS_MS[attempt])
        return
      }
      setError(friendlyError(err).message)
      setLoading(false)
    }
  }, [period, customStart, customEnd])

  useEffect(() => {
    // For custom, wait until both ends are picked.
    if (period === 'custom' && (!customStart || !customEnd)) return
    void load()
    const refresh = setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
      if (!retryTimer.current) void load()
    }, COST_REFRESH_MS)
    return () => {
      clearInterval(refresh)
      clearRetry()
      dropInFlight()
    }
  }, [load, period, customStart, customEnd])

  const dateInputCls =
    'min-h-[36px] rounded-md border border-line bg-surface-2 px-2.5 text-sm text-fg-1 ' +
    'transition-colors duration-fast hover:border-line-strong focus:border-[color:var(--accent-line)] focus:outline-none focus:ring-2 focus:ring-accent/40'

  return (
    <Card inset>
      <CardHeader
        title="Estimated cost"
        eyebrow="Usage cost"
        actions={
          <SegmentedControl
            items={PERIOD_TABS}
            value={period}
            onChange={k => setPeriod(k as Period)}
            label="Period"
          />
        }
      />
      <CardBody>
        {period === 'custom' && (
          <div className="mb-4 flex flex-wrap items-center gap-2">
            <input
              type="date"
              value={customStart}
              max={customEnd || undefined}
              onChange={e => setCustomStart(e.target.value)}
              className={dateInputCls}
            />
            <ArrowRight aria-label="to" className="h-3.5 w-3.5 shrink-0 text-fg-3" />
            <input
              type="date"
              value={customEnd}
              min={customStart || undefined}
              onChange={e => setCustomEnd(e.target.value)}
              className={dateInputCls}
            />
          </div>
        )}

        {error && (
          <Alert
            tone="alarm"
            className="mb-3"
            action={<Button size="sm" variant="secondary" onClick={() => void load()}>Try again</Button>}
          >
            {data ? `${error} Showing the last numbers loaded.` : error}
          </Alert>
        )}

        {data ? (
          <>
            <div className="flex flex-wrap items-end gap-x-6 gap-y-1">
              <div>
                <div className="text-2xl font-semibold tabular-nums text-fg-0">{formatCost(data.totals.cost_usd)}</div>
                <div className="mt-1 text-xs text-fg-3">
                  {data.start === data.end ? dayLabel(data.start) : `${dayLabel(data.start)} → ${dayLabel(data.end)}`}
                </div>
              </div>
              <div className="pb-1 text-sm text-fg-2">
                {fmtTokens(data.totals.tokens)} tokens · {data.totals.sessions} sessions
              </div>
            </div>

            {data.by_account.length > 0 && (
              <div className="mt-4 border-t border-line-soft pt-3">
                <div className="mb-2 text-xs uppercase tracking-eyebrow text-fg-3 font-semibold">By account</div>
                <div className="flex flex-wrap gap-x-6 gap-y-1 text-sm">
                  {data.by_account.map(a => (
                    <div key={a.account_id} className="text-fg-2">
                      <span className="text-fg-1">{ACCT_LABELS[a.account_id] || a.account_id}</span>
                      {': '}<span className="tabular-nums">{formatCost(a.cost_usd)}</span>
                      <span className="text-fg-3"> · {fmtTokens(a.tokens)}</span>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </>
        ) : loading ? (
          // Skeleton mirrors the loaded layout (big mono total + meta line) so the
          // card holds its height and content cross-fades in instead of hard-swapping.
          <div className="flex flex-wrap items-end gap-x-6 gap-y-1">
            <div>
              <Skeleton className="h-9 w-32" />
              <Skeleton className="mt-2 h-3 w-40" />
            </div>
            <Skeleton className="mb-1 h-3.5 w-36" />
          </div>
        ) : error ? null : (
          // A failed load is not "no spend": the error above says what happened.
          <EmptyState
            compact
            icon={<CircleDollarSign className="h-5 w-5" aria-hidden="true" />}
            title="No spend recorded"
            description="Nothing was spent in this window. Costs show up here as sessions run."
          />
        )}
      </CardBody>
    </Card>
  )
}
