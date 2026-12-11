/**
 * Every real automation on an install, as one list (obj 902559).
 *
 * The Workflows page used to list only `flow_definitions`, so an install whose
 * automations are all scheduled tasks, host cron jobs and background services
 * read "No workflows yet". `GET /api/admin/automations` (services/automations/)
 * returns this one list instead; the page, its counts and its folders all read it.
 *
 * Shared by the server (builder) and the client (page, counts, map).
 */

export const AUTOMATION_KINDS = [
  'scheduled-task',
  'script-task',
  'workflow',
  'host-cron',
  'systemd-timer',
  'background-service',
] as const
export type AutomationKind = (typeof AUTOMATION_KINDS)[number]

export const AUTOMATION_STATUSES = ['active', 'paused', 'disabled', 'auto-paused'] as const
export type AutomationStatus = (typeof AUTOMATION_STATUSES)[number]

/** Plain words for each kind (badges, the map's eyebrow). */
export const AUTOMATION_KIND_LABEL: Record<AutomationKind, string> = {
  'scheduled-task': 'Scheduled task',
  'script-task': 'Script task',
  workflow: 'Workflow',
  'host-cron': 'Server cron job',
  'systemd-timer': 'Server timer',
  'background-service': 'Background service',
}

export const AUTOMATION_STATUS_LABEL: Record<AutomationStatus, string> = {
  active: 'Active',
  paused: 'Paused',
  disabled: 'Off',
  'auto-paused': 'Auto-paused',
}

export interface AutomationSchedule {
  /** 5-field cron when the automation has one, else null. */
  cron: string | null
  /** The clock `cron` is read in: 'UTC' for routines; a host cron.d / timer may name another zone. */
  cron_tz: string | null
  /** Interval in ms for an in-process loop, else null. */
  interval_ms: number | null
  /** The schedule as the source wrote it (a systemd OnCalendar, "every 60 s", …), for display. */
  text: string
  /** Next instant the schedule matches, even while paused (lets the page say the time in the viewer's zone). */
  next_fire_at: string | null
}

export interface AutomationLastRun {
  at: string
  /** succeeded | failed | needs_review | running | cancelled | skipped | alert | unknown */
  outcome: string
}

export interface AutomationItem {
  /** Stable id: `routine:900553`, `flow:12`, `host-cron:operationkit-backup`, `systemd:b2-backup`, `service:routine-scheduler`. */
  id: string
  kind: AutomationKind
  name: string
  /** One plain-language sentence: what it does. */
  description: string
  /** null = server-wide (host jobs and background services). */
  workspace: string | null
  schedule: AutomationSchedule
  next_run_at: string | null
  status: AutomationStatus
  /** Why it is not active, in words ("paused by an admin", "switched off: kitchen_loop_enabled"). */
  status_reason: string | null
  last_run: AutomationLastRun | null
  /** Cards of this automation that are really running now (0 for anything that files no cards). */
  in_flight: number
  /** Where the row came from: routines | flow_definitions | /etc/cron.d/<file> | systemd | registry. */
  source: string
  /** The folder it is filed in (organization only), null = unfiled. */
  folder_id: number | null
  /** What a fire does, for the read-only map. */
  action: {
    /** card = files a card an agent works; script = runs a command; workflow = runs a workflow; command = a host command; service = an in-process loop. */
    type: 'card' | 'script' | 'workflow' | 'command' | 'service'
    /** Short command / agent / workflow text (no secrets: host commands are summarised by the host refresher). */
    detail: string | null
    agent?: string | null
    project?: string | null
    flow_id?: number | null
    /** The settings key that gates a background service (read, never written). */
    setting_key?: string | null
    log?: string | null
    user?: string | null
  }
  /** routine id for scheduled/script tasks (opens Runs), flow id for workflows. */
  routine_id: number | null
  flow_id: number | null
}

export interface AutomationFolder {
  id: number
  workspace: string | null
  name: string
  sort_order: number
  created_at: string
  updated_at: string
}

export interface AutomationSourceState {
  source: 'routines' | 'workflows' | 'host-schedules' | 'background-services'
  available: boolean
  /** Why a source is not available, or how fresh it is ("read 3 minutes ago"). */
  note: string | null
}

export interface AutomationsResponse {
  items: AutomationItem[]
  folders: AutomationFolder[]
  sources: AutomationSourceState[]
  /** Whether the routine scheduler itself is on (`routines_enabled`). */
  routines_enabled: boolean
  /** The clock routine crons are read in (the server process time zone, usually UTC). */
  routine_clock_tz: string
  generated_at: string
}

/** Active = it runs on its own right now. Everything else counts as paused in the header. */
export function isActiveAutomation(a: Pick<AutomationItem, 'status'>): boolean {
  return a.status === 'active'
}

/** The one header count: "X automations · Y active · Z paused" (Z = everything not active). */
export function countAutomations(items: ReadonlyArray<Pick<AutomationItem, 'status'>>): { total: number; active: number; paused: number } {
  const active = items.filter(isActiveAutomation).length
  return { total: items.length, active, paused: items.length - active }
}

export function automationsHeaderLine(items: ReadonlyArray<Pick<AutomationItem, 'status'>>): string {
  const c = countAutomations(items)
  // A switched-off service or a disabled host timer is not "paused" by anyone: say "or off" when there are some.
  const off = items.some(i => i.status === 'disabled')
  return `${c.total} ${c.total === 1 ? 'automation' : 'automations'} · ${c.active} active · ${c.paused} ${off ? 'paused or off' : 'paused'}`
}

/** Active first, then paused / off; inside a group by name. */
export function sortAutomations<T extends Pick<AutomationItem, 'status' | 'name'>>(items: ReadonlyArray<T>): T[] {
  return [...items].sort((a, b) => {
    const d = Number(!isActiveAutomation(a)) - Number(!isActiveAutomation(b))
    return d !== 0 ? d : a.name.localeCompare(b.name)
  })
}

/**
 * Card statuses that are real running work. `review` (waiting on a person),
 * `done` and `cancelled` are never in flight (obj 902559: a paused task used to
 * read "8 in flight" from 6 cancelled cards and 2 in review).
 */
export const IN_FLIGHT_CARD_STATUSES = ['planning', 'queue', 'working', 'ai_review'] as const
/** A PAUSED task counts only a card whose session is live. */
export const LIVE_SESSION_CARD_STATUSES = ['working'] as const

/** Ids are `<prefix>:<key>`; an automation id is at most 200 chars of [A-Za-z0-9:._@-]. */
export const AUTOMATION_ID_RE = /^(routine|flow|host-cron|systemd|service):[A-Za-z0-9._@-]{1,180}$/
