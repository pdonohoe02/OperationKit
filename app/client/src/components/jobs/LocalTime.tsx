import { formatLocalTime } from '../../lib/format'

/**
 * A server time in the viewer's own zone, UTC (and how long ago / until) in the
 * tooltip (obj 902559). The one time display on the Workflows page.
 */
export function LocalTime({ at, className, timeZone }: { at: string | null | undefined; className?: string; timeZone?: string }) {
  const t = formatLocalTime(at, { timeZone })
  return <span className={className} title={t.title || undefined}>{t.label}</span>
}
