/**
 * Notifications panel (the bell). UI only — obj 900495 cleaned up layout,
 * grouping, read/unread, empty state and copy. Delivery (email/Slack, #900368)
 * is untouched; this reads the same endpoints as before:
 *
 *   GET  /api/alerts?unacked=true&limit=50   unread
 *   GET  /api/alerts?limit=50                all (read = acked)
 *   POST /api/alerts/:id/ack                 mark read
 *   POST /api/alerts/ack-all                 mark all read
 */
import { useState, useRef, useMemo } from 'react'
import { Bell, BellOff } from 'lucide-react'
import { Popover, PopoverContent, PopoverTrigger } from '@ui-sdk/react/popover'
import type { Alert } from '@operationkit/shared'
import { useAlertsFeed, type AlertsFilter } from '../hooks/useAlertsFeed'
import { formatAbsoluteTime, formatDateTime, humanize } from '../lib/format'
import { cn } from './ui/cn'
import { Tabs } from './ui/Tabs'

type Filter = AlertsFilter

const FILTER_TABS: { key: Filter; label: string }[] = [
  { key: 'unread', label: 'Unread' },
  { key: 'all', label: 'All' },
]

/** Only severities that change what you do get a label; "normal" stays quiet. */
const SEVERITY: Record<Alert['severity'], { label: string | null; text: string; dot: string }> = {
  normal:    { label: null,     text: 'text-fg-0',          dot: 'bg-accent' },
  high:      { label: 'High',   text: 'text-warning',  dot: 'bg-warning' },
  emergency: { label: 'Urgent', text: 'text-danger',  dot: 'bg-danger' },
}

/** Alert timestamps are SQLite UTC without a zone suffix. */
function parseTs(iso: string): number {
  return new Date(/[zZ]|[+-]\d\d:?\d\d$/.test(iso) ? iso : iso.replace(' ', 'T') + 'Z').getTime()
}

export type DayGroup = 'Today' | 'Yesterday' | 'Earlier'

/** Bucket by the viewer's local calendar day. */
export function dayGroup(iso: string, now = new Date()): DayGroup {
  const t = new Date(parseTs(iso))
  const startToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
  if (t.getTime() >= startToday) return 'Today'
  if (t.getTime() >= startToday - 86_400_000) return 'Yesterday'
  return 'Earlier'
}

export function groupByDay(alerts: Alert[], now = new Date()): { label: DayGroup; items: Alert[] }[] {
  const order: DayGroup[] = ['Today', 'Yesterday', 'Earlier']
  const map = new Map<DayGroup, Alert[]>()
  for (const a of alerts) {
    const g = dayGroup(a.created_at, now)
    map.set(g, [...(map.get(g) ?? []), a])
  }
  return order.filter(g => map.has(g)).map(g => ({ label: g, items: map.get(g)! }))
}

export function AlertBell({
  side = 'bottom',
  align = 'end',
  showLabel = false,
  className,
}: {
  /** Where the panel opens: under the bell (phone bar) or to its right (the sidebar, obj 902359). */
  side?: 'bottom' | 'right' | 'top'
  align?: 'start' | 'center' | 'end'
  /** Show "Notifications" beside the bell (the expanded sidebar). */
  showLabel?: boolean
  className?: string
} = {}) {
  const [open, setOpen] = useState(false)
  // obj 902477 (F13): the data lives in ONE feed (Layout's provider), shared by
  // the sidebar bell and the phone-bar bell, so /api/alerts is polled once.
  const { filter, alerts, unreadCount, loaded, refresh, setFilter, markRead: ackOne, markAllRead: ackAll } = useAlertsFeed()
  const panelRef = useRef<HTMLDivElement>(null)

  // A Mark read button that is about to disappear holds focus: park it on the
  // panel so focus stays in the popover instead of falling to the page.
  const parkFocus = () => {
    if (panelRef.current?.contains(document.activeElement)) panelRef.current.focus()
  }

  const markRead = async (id: number) => {
    if (await ackOne(id)) parkFocus()
  }

  const markAllRead = async () => {
    if (await ackAll()) parkFocus()
  }

  const onOpenChange = (next: boolean) => {
    setOpen(next)
    if (next) void refresh()
  }

  // The filter change itself re-reads the list (one request, from the feed).
  const changeFilter = (f: Filter) => setFilter(f)

  const groups = useMemo(() => groupByDay(alerts), [alerts])

  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverTrigger
        type="button"
        className={cn('relative flex items-center rounded-md p-1.5 text-fg-2 outline-none transition-colors duration-fast ease-out hover:bg-surface-3 hover:text-fg-0 focus-visible:ring-2 focus-visible:ring-accent/60', showLabel ? 'gap-2.5' : 'justify-center', className)}
        aria-label={unreadCount > 0 ? `Notifications, ${unreadCount} unread` : 'Notifications'}
        title={showLabel ? undefined : 'Notifications'}
      >
        <Bell aria-hidden="true" className={showLabel ? 'h-4 w-4' : 'h-5 w-5'} />
        {showLabel && <span aria-hidden="true" className="text-label">Notifications</span>}
        {unreadCount > 0 && (
          <span className={cn('absolute -top-0.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-[var(--t-alarm)] px-1 font-mono text-xs font-medium leading-none text-surface-0', showLabel ? 'left-4' : '-right-0.5')}>
            {unreadCount > 99 ? '99+' : unreadCount}
          </span>
        )}
      </PopoverTrigger>

      {/* UI SDK popover (obj 900819): the trigger toggles it, Escape and an
          outside press close it, focus moves in and returns to the bell. On a
          390px phone the panel is viewport-wide minus 8px a side (the bell is
          not at the screen edge, so a fixed-width panel used to run off it). */}
      <PopoverContent
        ref={panelRef}
        aria-label="Notifications"
        side={side}
        align={align}
        sideOffset={6}
        collisionPadding={8}
        data-testid="notifications-panel"
        className="z-50 m-0 flex max-h-[75dvh] w-[calc(100vw-1rem)] flex-col overflow-hidden rounded-lg border border-line bg-surface-1 p-0 text-fg-1 shadow-float outline-none cc-pop-in sm:w-96"
      >
        <div className="flex items-center justify-between gap-2 border-b border-line px-3 py-2">
          <div className="flex items-baseline gap-2">
            <span className="text-base font-semibold text-fg-0">Notifications</span>
            {unreadCount > 0 && <span className="font-mono text-xs text-fg-3">{unreadCount} unread</span>}
          </div>
          {unreadCount > 0 && (
            <button
              type="button"
              onClick={markAllRead}
              className="rounded px-1.5 py-1 text-xs font-medium text-accent-hover outline-none transition-colors duration-fast ease-out hover:text-accent focus-visible:ring-2 focus-visible:ring-accent/60"
            >
              Mark all read
            </button>
          )}
        </div>

        <Tabs
          items={FILTER_TABS}
          value={filter}
          onChange={k => changeFilter(k as Filter)}
          label="Filter notifications"
          rootClassName="flex min-h-0 flex-1 flex-col"
          // obj 902493: the strip is a fixed-height row that never scrolls or
          // shrinks. ui/Tabs' default overflow-x-auto made it a scroll box (a 1px
          // vertical scrollbar from the tabs' -mb-px) and, as a flex child with
          // overflow, let it shrink to a sliver once the All list grew. Only the
          // panel below scrolls. No rule of its own: the selected underline sits on
          // the panel's full-width top border instead of a short second line.
          className="mx-3 mt-1 h-9 shrink-0 self-start border-b-0 overflow-x-visible overflow-y-visible"
          panelClassName="min-h-0 flex-1 overflow-y-auto border-t border-line-soft"
        >
          {loaded && alerts.length === 0 ? (
            <div data-testid="notifications-empty" className="flex flex-col items-center gap-2 px-6 py-10 text-center">
              <BellOff className="h-5 w-5 text-fg-3" aria-hidden />
              <div className="text-base font-medium text-fg-1">
                {filter === 'unread' ? 'You’re all caught up' : 'No notifications yet'}
              </div>
              <p className="max-w-[16rem] text-xs leading-snug text-fg-3">
                Problems the platform spots on its own — failed jobs, deploy drift, low disk — show up here.
              </p>
            </div>
          ) : (
            groups.map(group => (
              <section key={group.label} aria-label={group.label}>
                <h4 className="sticky top-0 z-[1] bg-surface-1 px-3 pb-1 pt-2.5 text-xs uppercase tracking-eyebrow text-fg-3 font-semibold">
                  {group.label}
                </h4>
                <ul>
                  {group.items.map(alert => (
                    <NotificationRow key={alert.id} alert={alert} onMarkRead={markRead} />
                  ))}
                </ul>
              </section>
            ))
          )}
        </Tabs>
      </PopoverContent>
    </Popover>
  )
}

function NotificationRow({ alert, onMarkRead }: { alert: Alert; onMarkRead: (id: number) => void }) {
  const unread = !alert.acked_at
  const sev = SEVERITY[alert.severity] ?? SEVERITY.normal
  return (
    <li
      data-testid="notification"
      data-unread={unread ? 'true' : 'false'}
      className="border-t border-line-soft first:border-t-0"
    >
      <div className={cn('flex items-start gap-2.5 px-3 py-2.5 transition-colors duration-fast ease-out hover:bg-surface-3', !unread && 'opacity-70')}>
        <span
          aria-label={unread ? 'Unread' : 'Read'}
          className={cn('mt-1.5 h-2 w-2 shrink-0 rounded-full', unread ? sev.dot : 'bg-transparent ring-1 ring-line-strong')}
        />
        <div className="min-w-0 flex-1">
          <div className="flex items-start justify-between gap-2">
            <div className={cn('min-w-0 text-base leading-snug', unread ? 'font-semibold' : 'font-normal', unread ? sev.text : 'text-fg-1')}>
              {sev.label && (
                <span className="mr-1.5 text-xs uppercase tracking-eyebrow font-semibold">{sev.label}</span>
              )}
              <span className="break-words">{alert.title}</span>
            </div>
            <span className="shrink-0 text-xs text-fg-3" title={formatDateTime(alert.created_at).title}>
              {formatDateTime(alert.created_at).label}
            </span>
          </div>
          {alert.message && (
            <p className="mt-0.5 line-clamp-2 whitespace-pre-wrap break-words text-xs leading-snug text-fg-2">{alert.message}</p>
          )}
          <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
            <span className="text-fg-3" title={alert.source}>{humanize(alert.source)}</span>
            {alert.email_sent_at && <span className="text-fg-3" title={`Emailed ${formatAbsoluteTime(alert.email_sent_at)}`}>emailed</span>}
            <span className="ml-auto flex items-center gap-3">
              {alert.url && (
                <a
                  href={alert.url}
                  target="_blank"
                  rel="noreferrer"
                  className="font-medium text-accent-hover transition-colors duration-fast ease-out hover:text-accent hover:underline"
                >
                  Open
                </a>
              )}
              {unread && (
                <button
                  onClick={() => onMarkRead(alert.id)}
                  className="font-medium text-fg-2 transition-colors duration-fast ease-out hover:text-fg-0"
                >
                  Mark read
                </button>
              )}
            </span>
          </div>
        </div>
      </div>
    </li>
  )
}

