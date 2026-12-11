/**
 * Plain-language formatters (polish F7, obj 900808).
 *
 * One place that turns machine values into words a person reads: timestamps,
 * money, durations, byte counts, cron schedules, enum/status codes and errors.
 * Rule of thumb for every screen: never render an ISO/UTC string, a raw cron
 * expression, a snake_case enum, a config key or an "HTTP 500" to a user — run
 * it through one of these. Machine detail may still go in a `title` tooltip or a
 * collapsed "Details" block, never in the main text.
 *
 * All time output uses the BROWSER's time zone (no hard-coded zone).
 */

// ── Time ────────────────────────────────────────────────────────────────────

type DateInput = string | number | Date | null | undefined

/**
 * Epoch ms for a server timestamp; null for a missing/bad value. A zone-less
 * SQLite stamp ("2026-11-12 06:03:12") is read as UTC, never as local time.
 */
export function serverTimeMs(v: DateInput): number | null {
  return toMs(v)
}

function toMs(v: DateInput): number | null {
  if (v == null || v === '') return null
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v.getTime()
  if (typeof v === 'number') return Number.isFinite(v) ? v : null
  // SQLite `datetime('now')` gives "2026-11-12 06:03:12" (UTC, no zone). Treat a
  // zone-less stamp as UTC, which is what the server writes.
  const s = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(v) ? `${v.replace(' ', 'T')}Z` : v
  const t = Date.parse(s)
  return Number.isNaN(t) ? null : t
}

/** "Nov 12, 2026, 6:03 AM" in the viewer's own time zone. "" for a missing/bad value. */
export function formatAbsoluteTime(v: DateInput): string {
  const t = toMs(v)
  if (t == null) return ''
  return new Date(t).toLocaleString(undefined, {
    year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
  })
}

/** "Nov 12, 2026" in the viewer's own time zone. */
export function formatDate(v: DateInput): string {
  const t = toMs(v)
  if (t == null) return ''
  return new Date(t).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' })
}

/**
 * Relative time in words: "just now", "5 minutes ago", "in 3 hours",
 * "yesterday", and past a week the absolute date ("Nov 2, 2026").
 */
export function formatRelativeTime(v: DateInput, now: number = Date.now()): string {
  const t = toMs(v)
  if (t == null) return ''
  const diff = t - now
  const abs = Math.abs(diff)
  const future = diff > 0
  const s = Math.round(abs / 1000)
  if (s < 45) return future ? 'in a few seconds' : 'just now'
  const unit = (n: number, word: string) => {
    const w = `${n} ${word}${n === 1 ? '' : 's'}`
    return future ? `in ${w}` : `${w} ago`
  }
  const m = Math.round(s / 60)
  if (m < 60) return unit(Math.max(1, m), 'minute')
  const h = Math.round(m / 60)
  if (h < 24) return unit(h, 'hour')
  const d = Math.round(h / 24)
  if (d === 1) return future ? 'tomorrow' : 'yesterday'
  if (d < 7) return unit(d, 'day')
  return formatDate(t)
}

/**
 * The shortest relative time, for a one-line card footer (obj 902553):
 * "now", "12m", "3h", "2d", and past a week the short date ("Nov 2").
 * Pair it with formatAbsoluteTime in a `title`. Empty for a missing time.
 */
export function formatShortAgo(v: DateInput, now: number = Date.now()): string {
  const t = toMs(v)
  if (t == null) return ''
  const s = Math.round(Math.abs(t - now) / 1000)
  if (s < 45) return 'now'
  const m = Math.round(s / 60)
  if (m < 60) return `${Math.max(1, m)}m`
  const h = Math.round(m / 60)
  if (h < 24) return `${h}h`
  const d = Math.round(h / 24)
  if (d < 7) return `${d}d`
  return new Date(t).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
}

/**
 * The one time formatter for UI text: a relative label plus the absolute local
 * time for a `title` tooltip. Usage: `<span title={x.title}>{x.label}</span>`.
 */
export function formatDateTime(v: DateInput, now: number = Date.now()): { label: string; title: string } {
  const label = formatRelativeTime(v, now)
  if (!label) return { label: '—', title: '' }
  return { label, title: formatAbsoluteTime(v) }
}

// ── Money, duration, size ───────────────────────────────────────────────────

/**
 * US dollars for people: "$1.24", "$1,204.50", "<$0.01" for a non-zero
 * sub-cent amount, "$0.00" for zero. Never four decimals.
 */
export function formatCost(usd: number | string | null | undefined): string {
  const n = Number(usd)
  if (usd == null || usd === '' || !Number.isFinite(n)) return '—'
  if (n !== 0 && Math.abs(n) < 0.01) return n < 0 ? '-<$0.01' : '<$0.01'
  return n.toLocaleString('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 2 })
}

/** "450 ms", "12 s", "4 min 5 s", "2 h 10 min", "3 d 4 h". "—" for missing. */
export function formatDuration(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms) || ms < 0) return '—'
  if (ms < 1000) return `${Math.round(ms)} ms`
  const s = Math.round(ms / 1000)
  if (s < 60) return `${s} s`
  const m = Math.floor(s / 60)
  if (m < 60) return s % 60 ? `${m} min ${s % 60} s` : `${m} min`
  const h = Math.floor(m / 60)
  if (h < 24) return m % 60 ? `${h} h ${m % 60} min` : `${h} h`
  const d = Math.floor(h / 24)
  return h % 24 ? `${d} d ${h % 24} h` : `${d} d`
}

/** "512 bytes", "4.2 KB", "1.3 MB". */
export function formatBytes(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n) || n < 0) return '—'
  if (n < 1024) return `${n} ${n === 1 ? 'byte' : 'bytes'}`
  const units = ['KB', 'MB', 'GB', 'TB']
  let v = n / 1024
  let i = 0
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++ }
  return `${v < 10 ? v.toFixed(1) : Math.round(v)} ${units[i]}`
}

// ── Enums / codes ───────────────────────────────────────────────────────────

/** Words that keep their capitals when an enum is humanized. */
const ACRONYMS: Record<string, string> = {
  ai: 'AI', api: 'API', pr: 'PR', ci: 'CI', id: 'ID', url: 'URL', mcp: 'MCP', llm: 'LLM',
  ui: 'UI', sms: 'SMS', http: 'HTTP', ssh: 'SSH', json: 'JSON', csv: 'CSV', kb: 'KB', usd: 'USD',
}

/**
 * Turn a machine code into a sentence-case label: `ai_review` → "AI review",
 * `needs-review` → "Needs review", `flowRun` → "Flow run". Pass `labels` to
 * override specific values with hand-written copy.
 */
export function humanize(value: string | null | undefined, labels?: Record<string, string>): string {
  if (value == null || value === '') return ''
  if (labels && Object.prototype.hasOwnProperty.call(labels, value)) return labels[value]
  const words = String(value)
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .split(/[\s_\-.:/]+/)
    .filter(Boolean)
    .map(w => w.toLowerCase())
  return words
    .map((w, i) => ACRONYMS[w] ?? (i === 0 ? w.charAt(0).toUpperCase() + w.slice(1) : w))
    .join(' ')
}

// ── Cron ────────────────────────────────────────────────────────────────────

const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']

function clock(h: number, m: number): string {
  const d = new Date(2000, 0, 1, h, m)
  return d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })
}

function isInt(s: string): boolean { return /^\d+$/.test(s) }

/**
 * A cron expression in words: "0 6 * * *" → "Every day at 6:00 AM",
 * "*\/15 * * * *" → "Every 15 minutes", "0 9 * * 1-5" → "Weekdays at 9:00 AM".
 * Times are the cron's own clock (labelled `(UTC)` when `utc` is set). Shapes
 * it cannot read come back as "Custom schedule" — never the raw string.
 */
export function describeCron(expr: string | null | undefined, opts: { utc?: boolean } = {}): string {
  if (!expr || !expr.trim()) return 'No schedule'
  const parts = expr.trim().split(/\s+/)
  if (parts.length !== 5) return 'Custom schedule'
  const [min, hour, dom, mon, dow] = parts
  const tz = opts.utc ? ' (UTC)' : ''
  const anyDay = dom === '*' && mon === '*'
  if (anyDay && dow === '*') {
    if (min === '*' && hour === '*') return 'Every minute'
    const everyMin = /^\*\/(\d+)$/.exec(min)
    if (everyMin && hour === '*') return `Every ${everyMin[1]} minutes`
    if (isInt(min) && hour === '*') return Number(min) === 0 ? 'Every hour' : `Every hour at :${min.padStart(2, '0')}`
    const everyHour = /^\*\/(\d+)$/.exec(hour)
    if (isInt(min) && everyHour) return `Every ${everyHour[1]} hours`
    if (isInt(min) && isInt(hour)) return `Every day at ${clock(+hour, +min)}${tz}`
    if (isInt(min) && /^\d+(,\d+)+$/.test(hour)) {
      const hs = hour.split(',').map(h => clock(+h, +min))
      return `Every day at ${hs.slice(0, -1).join(', ')} and ${hs[hs.length - 1]}${tz}`
    }
    return 'Custom schedule'
  }
  if (anyDay && isInt(min) && isInt(hour)) {
    const at = `${clock(+hour, +min)}${tz}`
    if (dow === '1-5') return `Weekdays at ${at}`
    if (dow === '0,6' || dow === '6,0') return `Weekends at ${at}`
    if (/^\d(,\d)*$/.test(dow)) {
      const names = dow.split(',').map(d => DAYS[+d % 7]).filter(Boolean)
      if (names.length === 1) return `Every ${names[0]} at ${at}`
      return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]} at ${at}`
    }
  }
  if (isInt(min) && isInt(hour) && isInt(dom) && mon === '*' && dow === '*') {
    return `Monthly on day ${dom} at ${clock(+hour, +min)}${tz}`
  }
  return 'Custom schedule'
}

// ── Errors ──────────────────────────────────────────────────────────────────

const STATUS_SENTENCES: Record<number, string> = {
  400: 'That request was not accepted. Check the details and try again.',
  401: 'Your session has expired. Sign in again to continue.',
  403: 'You do not have access to this.',
  404: 'We could not find that. It may have been moved or deleted.',
  408: 'That took too long. Try again.',
  409: 'That conflicts with something that already exists.',
  413: 'That file is too large.',
  415: 'That file type is not supported.',
  422: 'Some of the details are not valid. Check them and try again.',
  429: 'Too many requests right now. Wait a moment and try again.',
}

/** The browser's own words for "the request never reached the server" (Chrome, Firefox, Safari). */
const NETWORK_FAILURE = /failed to fetch|networkerror|network request failed|load failed/i
export const NETWORK_ERROR_MESSAGE = 'Could not reach the server. Check your connection and try again.'

/**
 * Extract the best human-readable error message from a thrown value (ApiError,
 * Error, or `{ body: { error } }`), falling back to `fallback` when empty.
 */
export function errText(err: unknown, fallback = 'Something went wrong'): string {
  if (err && typeof err === 'object') {
    const body = (err as { body?: unknown }).body
    if (body && typeof body === 'object') {
      const msg = (body as { error?: unknown }).error
      if (typeof msg === 'string' && msg) return msg
    }
  }
  if (err instanceof Error && err.message) return err.message
  return fallback
}

/**
 * The message to show for a failed action: a network failure (the browser's raw
 * "Failed to fetch") becomes the plain sentence above; anything else keeps its
 * own message, because a server's `error` text is usually the useful part;
 * no message at all gives `fallback`. Unlike `friendlyError`, it never swaps a
 * specific server message for a generic one.
 */
export function actionErrorMessage(err: unknown, fallback: string): string {
  const raw = err instanceof Error ? err.message : typeof err === 'string' ? err : ''
  if (raw && NETWORK_FAILURE.test(raw)) return NETWORK_ERROR_MESSAGE
  return raw || fallback
}

/**
 * The server's own reason for a refused request (obj 901196). A 4xx whose JSON
 * body carries `error` states a rule the person can act on ("Agent 'general' is
 * not in workspace 'x' pool …"), so a form shows it instead of a generic line.
 * Null for a 5xx, a network failure, or an error without server text.
 */
export function serverReason(err: unknown): string | null {
  if (!err || typeof err !== 'object') return null
  const status = (err as { status?: unknown }).status
  if (typeof status !== 'number' || status < 400 || status >= 500) return null
  const body = (err as { body?: unknown }).body
  const msg = body && typeof body === 'object' ? (body as { error?: unknown }).error : null
  return typeof msg === 'string' && msg.trim() ? msg.trim() : null
}

/**
 * A plain sentence for a failure, plus the technical detail to show collapsed.
 * `friendlyError(500)` → "Something went wrong on our side. Try again in a moment."
 * Accepts an HTTP status, an Error, a Response-like `{status}` or a string such
 * as "HTTP 502" / "Failed to fetch".
 */
export function friendlyError(err: unknown): { message: string; detail: string } {
  let status: number | null = null
  let detail = ''
  if (typeof err === 'number') status = err
  else if (typeof err === 'string') detail = err
  else if (err instanceof Error) detail = err.message
  // An ApiError (lib/api.ts) is BOTH an Error and `{status}`. Its message is
  // "Request failed: 502" or the server's own text, which the patterns below
  // do not read, so the status has to come from the object itself — before
  // obj 902560 every failed API call fell through to the vaguest sentence.
  if (err && typeof err === 'object' && 'status' in err) {
    const s = (err as { status: unknown }).status
    if (typeof s === 'number' && s >= 100) status = s
  }
  if (status == null) {
    const m = /\bHTTP\s*(\d{3})\b/i.exec(detail) ?? /^(\d{3})\b/.exec(detail)
    if (m) status = Number(m[1])
  }
  if (status == null && NETWORK_FAILURE.test(detail)) {
    return { message: NETWORK_ERROR_MESSAGE, detail }
  }
  if (status != null) {
    const message = STATUS_SENTENCES[status]
      ?? (status >= 500 ? 'Something went wrong on our side. Try again in a moment.' : 'That did not work. Try again.')
    return { message, detail: detail || `Status ${status}` }
  }
  return { message: 'Something went wrong. Try again in a moment.', detail }
}

// ── Local time with UTC noted (obj 902559) ──────────────────────────────────
//
// The ONE formatter for "when" on the Workflows page: the time in the viewer's
// own zone as the label, and UTC (plus the relative time) in the tooltip. The
// `timeZone` option exists for tests; the page passes nothing (browser zone).

interface ZoneParts { year: number; month: number; day: number; hour: number; minute: number; weekday: number }
const WEEKDAY_INDEX: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 }

function zoneParts(t: number, timeZone?: string): ZoneParts | null {
  try {
    const f = new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', weekday: 'short' })
    const p = Object.fromEntries(f.formatToParts(new Date(t)).map(x => [x.type, x.value]))
    return { year: +p.year, month: +p.month, day: +p.day, hour: +p.hour % 24, minute: +p.minute, weekday: WEEKDAY_INDEX[p.weekday] ?? 0 }
  } catch {
    return null
  }
}

const hhmm = (h: number, m: number) => `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`

/** The instant whose wall clock on `timeZone` reads y-m-d h:min (DST-safe to the minute). */
function instantAt(y: number, m: number, d: number, h: number, min: number, timeZone?: string): number | null {
  const guess = Date.UTC(y, m - 1, d, h, min)
  const p = zoneParts(guess, timeZone)
  if (!p) return null
  const offset = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute) - guess
  return guess - offset
}

/** "9:28 AM" for a wall-clock hour/minute. */
function clockWords(h: number, m: number): string { return clock(h, m) }

/**
 * A server time as the viewer's local time: label "Today, 9:28 AM",
 * "Tomorrow, 3:30 AM", "Dec 5, 9:28 AM" (year added when not this year);
 * title "Dec 7, 2026, 14:28 UTC · in 23 minutes". `{label:'—', title:''}` when missing.
 */
export function formatLocalTime(v: DateInput, opts: { now?: number; timeZone?: string } = {}): { label: string; title: string } {
  const t = toMs(v)
  if (t == null) return { label: '—', title: '' }
  const now = opts.now ?? Date.now()
  const p = zoneParts(t, opts.timeZone)
  const n = zoneParts(now, opts.timeZone)
  const u = zoneParts(t, 'UTC')
  if (!p || !n || !u) return { label: formatAbsoluteTime(t), title: '' }
  const dayNo = (x: ZoneParts) => Date.UTC(x.year, x.month - 1, x.day) / 86_400_000
  const diff = dayNo(p) - dayNo(n)
  const month = (x: ZoneParts) => new Date(Date.UTC(x.year, x.month - 1, 1)).toLocaleString('en-US', { month: 'short', timeZone: 'UTC' })
  const day = diff === 0 ? 'Today' : diff === 1 ? 'Tomorrow' : diff === -1 ? 'Yesterday' : `${month(p)} ${p.day}${p.year !== n.year ? `, ${p.year}` : ''}`
  const label = `${day}, ${clockWords(p.hour, p.minute)}`
  // The relative part only when it IS relative ("in 23 minutes", "3 days ago"); an old date already says its day.
  const rel = formatRelativeTime(t, now)
  const title = `${month(u)} ${u.day}, ${u.year}, ${hhmm(u.hour, u.minute)} UTC${/\bago\b|^in |now/i.test(rel) ? ` · ${rel}` : ''}`
  return { label, title }
}

/**
 * A cron as the viewer's local time with UTC noted: "Every day at 9:00 AM (your
 * time) / 14:00 UTC". The cron is read on `clockTz` (the server's routine clock,
 * usually UTC). `nextFireAt` (when the server says the cron next matches) pins the
 * conversion to a real instant, so daylight saving and day shifts are right.
 * Shapes with no fixed time ("Every 15 minutes") need no zone and read as is;
 * anything else falls back to the cron's own clock, labelled.
 */
export function describeCronLocal(
  expr: string | null | undefined,
  opts: { clockTz?: string | null; nextFireAt?: string | null; timeZone?: string; now?: number } = {},
): string {
  if (!expr || !expr.trim()) return 'No schedule'
  const parts = expr.trim().split(/\s+/)
  if (parts.length !== 5) return 'Custom schedule'
  const [min, hour, dom, mon, dow] = parts
  const clockTz = opts.clockTz || 'UTC'
  if (!isInt(min) || !isInt(hour) || mon !== '*') {
    // No fixed time of day ("Every hour at :07", "Every 15 minutes"): the same in
    // every whole-hour zone, so say it as is. A fixed hour in a month-limited cron
    // is said on its own clock, labelled.
    const s = describeCron(expr)
    return isInt(hour) && /\bat\b/.test(s) ? `${s} (${clockTz === 'UTC' ? 'UTC' : clockTz})` : s
  }
  // The instant this cron next fires: the server's, else today at that time on clockTz.
  let at = toMs(opts.nextFireAt ?? null)
  if (at == null) {
    const c = zoneParts(opts.now ?? Date.now(), clockTz)
    at = c ? instantAt(c.year, c.month, c.day, +hour, +min, clockTz) : null
    if (at == null) return describeCron(expr, { utc: clockTz === 'UTC' })
  }
  const local = zoneParts(at, opts.timeZone)
  const onClock = zoneParts(at, clockTz)
  const utc = zoneParts(at, 'UTC')
  if (!local || !onClock || !utc) return describeCron(expr, { utc: clockTz === 'UTC' })
  const dayNo = (x: ZoneParts) => Date.UTC(x.year, x.month - 1, x.day) / 86_400_000
  const shift = dayNo(local) - dayNo(onClock)
  let localDow = dow
  if (dow !== '*') {
    const days = expandDow(dow)
    if (!days) return describeCron(expr, { utc: clockTz === 'UTC' })
    localDow = days.map(d => (((d + shift) % 7) + 7) % 7).sort((a, b) => a - b).join(',')
    if (localDow === '1,2,3,4,5') localDow = '1-5'
  }
  let localDom = dom
  if (dom !== '*') {
    if (!isInt(dom)) return describeCron(expr, { utc: clockTz === 'UTC' })
    const d = +dom + shift
    if (d < 1 || d > 28) {
      // The local day would be the last of the month before (or a 29th+): keep the clock's day, say the local time beside it.
      return `${describeCron(expr, { utc: clockTz === 'UTC' })} · ${clockWords(local.hour, local.minute)} the day ${shift < 0 ? 'before' : 'after'}, your time`
    }
    localDom = String(d)
  }
  const words = describeCron(`${local.minute} ${local.hour} ${localDom} * ${localDow}`)
  return `${words} (your time) / ${hhmm(utc.hour, utc.minute)} UTC`
}

function expandDow(dow: string): number[] | null {
  const out = new Set<number>()
  for (const part of dow.split(',')) {
    const r = /^(\d)-(\d)$/.exec(part)
    if (r) { for (let d = +r[1]; d <= +r[2]; d++) out.add(d % 7); continue }
    if (!/^\d$/.test(part)) return null
    out.add(+part % 7)
  }
  return [...out]
}

/**
 * The viewer's local schedule (what the New scheduled task dialog asks for) on
 * the routine clock (`clockTz`, what the server stores): hour, minute and, when
 * the time crosses midnight there, the shifted day of week / day of month.
 */
export function localScheduleToClock(
  input: { cadence: 'daily' | 'weekdays' | 'weekly' | 'monthly' | 'hourly'; hour: number; minute: number; dayOfWeek: number; dayOfMonth: number },
  clockTz: string,
  opts: { timeZone?: string; now?: number } = {},
): { hour: number; minute: number; dayOfWeek: number; dayOfMonth: number; daysOfWeek?: number[] } {
  const now = opts.now ?? Date.now()
  const n = zoneParts(now, opts.timeZone)
  if (!n) return { hour: input.hour, minute: input.minute, dayOfWeek: input.dayOfWeek, dayOfMonth: input.dayOfMonth }
  // Today at the chosen local wall time, as an instant.
  const at = instantAt(n.year, n.month, n.day, input.hour, input.minute, opts.timeZone)
  if (at == null) return { hour: input.hour, minute: input.minute, dayOfWeek: input.dayOfWeek, dayOfMonth: input.dayOfMonth }
  const local = zoneParts(at, opts.timeZone)
  const clk = zoneParts(at, clockTz)
  if (!local || !clk) return { hour: input.hour, minute: input.minute, dayOfWeek: input.dayOfWeek, dayOfMonth: input.dayOfMonth }
  const shift = Date.UTC(clk.year, clk.month - 1, clk.day) / 86_400_000 - Date.UTC(local.year, local.month - 1, local.day) / 86_400_000
  const dayOfWeek = (((input.dayOfWeek + shift) % 7) + 7) % 7
  const shiftedDom = input.dayOfMonth + shift
  const dayOfMonth = shiftedDom >= 1 && shiftedDom <= 28 ? shiftedDom : input.dayOfMonth
  return {
    hour: clk.hour,
    minute: input.cadence === 'hourly' ? (((input.minute + (clk.minute - local.minute)) % 60) + 60) % 60 : clk.minute,
    dayOfWeek,
    dayOfMonth,
    ...(input.cadence === 'weekdays' && shift !== 0 ? { daysOfWeek: [1, 2, 3, 4, 5].map(d => (((d + shift) % 7) + 7) % 7) } : {}),
  }
}
