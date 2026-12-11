/**
 * This server's own scheduled jobs (obj 902559), read from the snapshot that
 * `install/host-schedules.sh` writes on the host (as root, every 15 minutes)
 * into the app's data folder. The app container has no crontab, no systemctl
 * and no /etc, so this file is the only window: READ here, never written.
 *
 * Missing file = "not available on this install", said in words on the page,
 * never an empty success. A stale file (older than an hour) is still shown,
 * with how old it is.
 */
import fs from 'fs'
import path from 'path'
import type Database from 'better-sqlite3'
import { cronMatches, validateCronExpr } from '../routine-scheduler.js'

export interface HostCronEntry { file: string; schedule: string; tz: string; user: string; command: string; log: string }
export interface HostTimerEntry { unit: string; description: string; on_calendar: string; enabled: string; active: string; next: string; last: string; service: string }
export interface HostSchedules {
  available: boolean
  /** Why it is not available, or how fresh it is. */
  note: string
  generated_at: string | null
  host_tz: string
  cron: HostCronEntry[]
  timers: HostTimerEntry[]
}

export const HOST_SCHEDULES_FILE_NAME = 'host-schedules.json'
const STALE_MS = 60 * 60 * 1000
const MAX_BYTES = 256 * 1024
const MAX_ITEMS = 100

/** Where the snapshot lives: $CC_HOST_SCHEDULES_FILE, else next to the database file. */
export function hostSchedulesPath(db: Database.Database): string | null {
  const env = process.env.CC_HOST_SCHEDULES_FILE?.trim()
  if (env) return env
  const name = (db as unknown as { name?: string }).name
  if (!name || name === ':memory:' || !path.isAbsolute(name)) return null
  return path.join(path.dirname(name), HOST_SCHEDULES_FILE_NAME)
}

const str = (v: unknown, max = 400): string => (typeof v === 'string' ? v.slice(0, max) : '')

const UNAVAILABLE = (note: string): HostSchedules => ({ available: false, note, generated_at: null, host_tz: 'UTC', cron: [], timers: [] })

export function readHostSchedules(file: string | null, now = Date.now()): HostSchedules {
  if (!file) return UNAVAILABLE('Not available on this install: the server schedules list is written on the host by install/host-schedules.sh, and this install has no data folder for it.')
  let raw: string
  try {
    const st = fs.statSync(file)
    if (!st.isFile() || st.size > MAX_BYTES) return UNAVAILABLE('Not available on this install: the server schedules file is not readable.')
    raw = fs.readFileSync(file, 'utf8')
  } catch {
    return UNAVAILABLE('Not available on this install: no server schedules list yet. The installer writes it (install/host-schedules.sh); re-run the update to add it.')
  }
  let j: Record<string, unknown>
  try {
    j = JSON.parse(raw) as Record<string, unknown>
  } catch {
    return UNAVAILABLE('Not available: the server schedules file could not be read (not valid JSON).')
  }
  const cron = (Array.isArray(j.cron) ? j.cron : []).slice(0, MAX_ITEMS).map((c: Record<string, unknown>) => ({
    file: str(c.file, 120), schedule: str(c.schedule, 80), tz: str(c.tz, 60) || 'UTC', user: str(c.user, 40), command: str(c.command, 300), log: str(c.log, 300),
  })).filter(c => c.file && c.schedule)
  const timers = (Array.isArray(j.timers) ? j.timers : []).slice(0, MAX_ITEMS).map((t: Record<string, unknown>) => ({
    unit: str(t.unit, 120), description: str(t.description, 200), on_calendar: str(t.on_calendar, 120), enabled: str(t.enabled, 40),
    active: str(t.active, 40), next: str(t.next, 80), last: str(t.last, 80), service: str(t.service, 120),
  })).filter(t => t.unit)
  const generated = str(j.generated_at, 40) || null
  const age = generated ? now - Date.parse(generated) : NaN
  const note = !generated || Number.isNaN(age)
    ? 'Read from the host snapshot (time unknown).'
    : age > STALE_MS
      ? `Read from the host snapshot written ${Math.round(age / 60000)} minutes ago; it is refreshed every 15 minutes, so the host refresher may have stopped.`
      : 'Read from the host snapshot (refreshed every 15 minutes).'
  return { available: true, note, generated_at: generated, host_tz: str(j.host_tz, 60) || 'UTC', cron, timers }
}

// ── Next run of a cron in a named time zone ────────────────────────────────

function offsetMs(tz: string, at: number): number | null {
  try {
    const f = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })
    const p = Object.fromEntries(f.formatToParts(new Date(at)).map(x => [x.type, x.value]))
    const wall = Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), Number(p.hour) % 24, Number(p.minute), Number(p.second))
    return wall - Math.floor(at / 1000) * 1000
  } catch {
    return null
  }
}

/** Next instant after `from` at which `expr` fires on the `tz` wall clock (null when unknown). */
export function nextRunInZone(expr: string, tz: string, from: Date = new Date()): Date | null {
  if (validateCronExpr(expr) !== null) return null
  if (offsetMs(tz, from.getTime()) == null) return null
  let t = Math.floor(from.getTime() / 60000) * 60000 + 60000
  let hourKey = -1
  let off = 0
  for (let i = 0; i < 366 * 24 * 60; i++, t += 60000) {
    const hk = Math.floor(t / 3600000)
    if (hk !== hourKey) { hourKey = hk; off = offsetMs(tz, t) ?? 0 }
    const w = new Date(t + off)
    const zoned = { getMinutes: () => w.getUTCMinutes(), getHours: () => w.getUTCHours(), getMonth: () => w.getUTCMonth(), getDay: () => w.getUTCDay(), getDate: () => w.getUTCDate() } as unknown as Date
    if (cronMatches(expr, zoned)) return new Date(t)
  }
  return null
}
