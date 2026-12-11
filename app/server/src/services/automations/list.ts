/**
 * The unified automations list (obj 902559) behind GET /api/admin/automations and
 * the Workflows page: scheduled / script tasks (`routines`), workflows
 * (`flow_definitions`), this server's cron.d jobs and product systemd timers (the
 * host snapshot, host-schedules.ts) and the in-process background services (the
 * static registry, background-services.ts).
 *
 * READ-ONLY: this module selects from the database and reads one file. It never
 * writes a routine, a flow, a setting or anything on the host.
 */
import type Database from 'better-sqlite3'
import { clip } from '../../../../shared/text.js'
import type {
  AutomationFolder,
  AutomationItem,
  AutomationLastRun,
  AutomationsResponse,
  AutomationSourceState,
  AutomationStatus,
} from '../../../../shared/automations.js'
import { resolveWriteWorkspace } from '../workspaces.js'
import { nextRunAt, type RoutineRow } from '../routine-scheduler.js'
import { listRoutineExecutions } from '../routine-runs.js'
import { readSetting } from '../../lib/settings.js'
import { routineInFlight } from './in-flight.js'
import { BACKGROUND_SERVICES } from './background-services.js'
import { hostSchedulesPath, nextRunInZone, readHostSchedules, type HostSchedules } from './host-schedules.js'
import { folderIdsByAutomation, listFolders } from './folders.js'

/** The zone the server process reads routine crons in (cronMatches uses local getters). */
export function routineClockTz(): string {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC' } catch { return 'UTC' }
}

function tplOf(r: RoutineRow): Record<string, unknown> {
  try { return JSON.parse(r.objective_template) as Record<string, unknown> } catch { return {} }
}
const s = (v: unknown): string => (typeof v === 'string' ? v : '')
const oneLine = (v: string, max: number) => clip(v, max, { collapseWhitespace: true })

function hasTable(db: Database.Database, name: string): boolean {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name)
}

function routinesOn(db: Database.Database): boolean {
  const v = readSetting(db, 'routines_enabled')
  return v == null ? true : v === '1'
}

function lastRoutineRun(db: Database.Database, r: RoutineRow): AutomationLastRun | null {
  try {
    const last = listRoutineExecutions(db, r, 1)[0]
    if (last) return { at: last.started_at, outcome: last.status }
  } catch { /* history unreadable: fall back to the routine's own column */ }
  return r.last_run_at ? { at: r.last_run_at, outcome: r.last_run_status ?? 'unknown' } : null
}

function routineItems(db: Database.Database, now: Date, clockTz: string): { items: AutomationItem[]; flowRoutines: Map<number, RoutineRow> } {
  const rows = db.prepare('SELECT * FROM routines ORDER BY id').all() as RoutineRow[]
  const schedulerOn = routinesOn(db)
  const flowRoutines = new Map<number, RoutineRow>()
  const items: AutomationItem[] = []
  for (const r of rows) {
    if (r.kind === 'flow' && r.flow_id != null) { flowRoutines.set(r.flow_id, r); continue }
    const tpl = tplOf(r)
    const enabled = r.enabled === 1
    const status: AutomationStatus = !enabled ? (r.auto_paused_at ? 'auto-paused' : 'paused') : schedulerOn ? 'active' : 'paused'
    const reason = !enabled
      ? r.auto_paused_at ? `Auto-paused after repeated failures${r.auto_pause_reason ? `: ${oneLine(r.auto_pause_reason, 160)}` : ''}` : 'Paused'
      : schedulerOn ? null : 'The scheduler is off for this install (routines_enabled), so nothing runs on its schedule'
    const fire = nextRunAt(r.cron_expr, now)
    const kind = r.kind === 'script' ? 'script-task' : r.kind === 'flow' ? 'workflow' : 'scheduled-task'
    const agent = s(tpl.agent_context) || 'general'
    const brief = oneLine(s(tpl.description) || s(tpl.completion_goal), 160)
    const description = kind === 'script-task'
      ? 'Runs a command on its schedule and opens a card only when it fails or prints an alert.'
      : kind === 'workflow'
        ? 'Starts a workflow on its schedule.'
        : `Opens a card the ${agent} agent works, each time it runs.${brief ? ` ${brief}` : ''}`
    items.push({
      id: `routine:${r.id}`,
      kind,
      name: s(tpl.title) || r.name,
      description,
      workspace: resolveWriteWorkspace(s(tpl.workspace)),
      schedule: { cron: r.cron_expr, cron_tz: clockTz, interval_ms: null, text: r.cron_expr, next_fire_at: fire ? fire.toISOString() : null },
      next_run_at: status === 'active' && fire ? fire.toISOString() : null,
      status,
      status_reason: reason,
      last_run: lastRoutineRun(db, r),
      in_flight: routineInFlight(db, r.id, enabled),
      source: 'routines',
      folder_id: null,
      action: kind === 'script-task'
        ? { type: 'script', detail: r.script_command ? oneLine(r.script_command, 200) : null }
        : kind === 'workflow'
          ? { type: 'workflow', detail: null, flow_id: r.flow_id ?? null }
          : { type: 'card', detail: brief || null, agent, project: s(tpl.project) || null },
      routine_id: r.id,
      flow_id: r.flow_id ?? null,
    })
  }
  return { items, flowRoutines }
}

function workflowItems(db: Database.Database, now: Date, clockTz: string, flowRoutines: Map<number, RoutineRow>): AutomationItem[] {
  if (!hasTable(db, 'flow_definitions')) return []
  const flowsOn = readSetting(db, 'flows_enabled') === '1'
  const defs = db.prepare("SELECT id, slug, workspace, name, status, published_version FROM flow_definitions WHERE status != 'archived' ORDER BY id").all() as {
    id: number; slug: string; workspace: string; name: string; status: string; published_version: number | null
  }[]
  const lastRun = hasTable(db, 'flow_runs')
    ? db.prepare("SELECT status, goal_met, created_at FROM flow_runs WHERE flow_id = ? AND mode = 'live' ORDER BY id DESC LIMIT 1")
    : null
  return defs.map(f => {
    const r = flowRoutines.get(f.id)
    const status: AutomationStatus = f.status === 'active' && f.published_version != null
      ? (flowsOn && (!r || r.enabled === 1) ? 'active' : r?.auto_paused_at ? 'auto-paused' : 'paused')
      : f.status === 'paused' ? 'paused' : 'disabled'
    const reason = status === 'active' ? null
      : f.status === 'draft' || f.published_version == null ? 'A draft: not published yet'
        : !flowsOn ? 'Workflows are turned off for this install (flows_enabled)'
          : f.status === 'paused' ? 'Paused' : r?.auto_paused_at ? 'Auto-paused after repeated failures' : 'Its schedule is paused'
    const fire = r ? nextRunAt(r.cron_expr, now) : null
    const lr = lastRun?.get(f.id) as { status: string; goal_met: number | null; created_at: string } | undefined
    return {
      id: `flow:${f.id}`,
      kind: 'workflow' as const,
      name: f.name,
      description: r ? 'A chain of steps that runs on its schedule.' : 'A chain of steps started by its trigger or by hand.',
      workspace: f.workspace,
      schedule: r
        ? { cron: r.cron_expr, cron_tz: clockTz, interval_ms: null, text: r.cron_expr, next_fire_at: fire ? fire.toISOString() : null }
        : { cron: null, cron_tz: null, interval_ms: null, text: 'Started by its trigger or by hand', next_fire_at: null },
      next_run_at: status === 'active' && fire ? fire.toISOString() : null,
      status,
      status_reason: reason,
      last_run: lr ? { at: lr.created_at, outcome: lr.status === 'succeeded' && lr.goal_met === 0 ? 'failed' : lr.status } : null,
      in_flight: 0,
      source: 'flow_definitions',
      folder_id: null,
      action: { type: 'workflow', detail: f.slug, flow_id: f.id },
      routine_id: r?.id ?? null,
      flow_id: f.id,
    }
  })
}

const CRON_ALIASES: Record<string, string> = {
  '@hourly': '0 * * * *', '@daily': '0 0 * * *', '@midnight': '0 0 * * *', '@weekly': '0 0 * * 0',
  '@monthly': '0 0 1 * *', '@yearly': '0 0 1 1 *', '@annually': '0 0 1 1 *',
}
const idSafe = (v: string) => v.replace(/[^A-Za-z0-9._@-]/g, '-').slice(0, 160)
const SYSTEMD_TIME = /^\w{3} (\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})( UTC)?$/

function hostItems(host: HostSchedules, now: Date): AutomationItem[] {
  if (!host.available) return []
  const seen = new Map<string, number>()
  const out: AutomationItem[] = []
  for (const c of host.cron) {
    const base = idSafe(c.file)
    const n = (seen.get(base) ?? 0) + 1
    seen.set(base, n)
    const cron = CRON_ALIASES[c.schedule] ?? (c.schedule.startsWith('@') ? null : c.schedule)
    const fire = cron ? nextRunInZone(cron, c.tz || host.host_tz, now) : null
    out.push({
      id: `host-cron:${n === 1 ? base : `${base}.${n}`}`,
      kind: 'host-cron',
      name: c.file,
      description: `Runs on the server itself as ${c.user || 'root'} (from /etc/cron.d/${c.file}).`,
      workspace: null,
      schedule: { cron, cron_tz: c.tz || host.host_tz, interval_ms: null, text: c.schedule, next_fire_at: fire ? fire.toISOString() : null },
      next_run_at: fire ? fire.toISOString() : null,
      status: 'active',
      status_reason: null,
      last_run: null,
      in_flight: 0,
      source: `/etc/cron.d/${c.file}`,
      folder_id: null,
      action: { type: 'command', detail: c.command || null, log: c.log || null, user: c.user || null },
      routine_id: null,
      flow_id: null,
    })
  }
  for (const t of host.timers) {
    const on = t.enabled === 'enabled' && t.active === 'active'
    const m = SYSTEMD_TIME.exec(t.next)
    const next = on && m ? new Date(`${m[1].replace(' ', 'T')}Z`) : null
    const nextOk = next && !Number.isNaN(next.getTime()) && m?.[2] ? next.toISOString() : null
    out.push({
      id: `systemd:${idSafe(t.unit.replace(/\.timer$/, ''))}`,
      kind: 'systemd-timer',
      name: t.unit,
      description: t.description || 'A systemd timer on the server.',
      workspace: null,
      schedule: { cron: null, cron_tz: null, interval_ms: null, text: t.on_calendar || 'unknown', next_fire_at: nextOk },
      next_run_at: nextOk,
      status: on ? 'active' : 'disabled',
      status_reason: on ? null : `Off on the server (systemd: ${t.enabled || 'unknown'}, ${t.active || 'unknown'})`,
      last_run: null,
      in_flight: 0,
      source: 'systemd',
      folder_id: null,
      action: { type: 'command', detail: t.service || null },
      routine_id: null,
      flow_id: null,
    })
  }
  return out
}

function serviceItems(db: Database.Database, scratch: boolean, env: NodeJS.ProcessEnv): AutomationItem[] {
  return BACKGROUND_SERVICES.map(svc => {
    const setting = svc.setting ? readSetting(db, svc.setting) : null
    const on = svc.on ? svc.on({ setting, env: svc.env ? env[svc.env] : undefined }) : true
    const notHere = scratch && svc.host_only
    const status: AutomationStatus = notHere || !on ? 'disabled' : 'active'
    return {
      id: `service:${svc.id}`,
      kind: 'background-service' as const,
      name: svc.name,
      description: svc.purpose,
      workspace: null,
      schedule: { cron: null, cron_tz: null, interval_ms: svc.interval_ms, text: svc.every, next_fire_at: null },
      next_run_at: null,
      status,
      status_reason: notHere ? 'Not started on this copy of the server (a scratch instance)' : on ? null : `Switched off: ${svc.gate_text}`,
      last_run: null,
      in_flight: 0,
      source: 'registry',
      folder_id: null,
      action: { type: 'service', detail: svc.gate_text, setting_key: svc.setting ?? null },
      routine_id: null,
      flow_id: null,
    }
  })
}

export interface BuildAutomationsOptions {
  now?: Date
  /** This process is a scratch copy (host-only services are not running). */
  scratch?: boolean
  /** Host snapshot file (default: next to the DB, or $CC_HOST_SCHEDULES_FILE). */
  hostFile?: string | null
  env?: NodeJS.ProcessEnv
  clockTz?: string
}

export function buildAutomations(db: Database.Database, opts: BuildAutomationsOptions = {}): AutomationsResponse {
  const now = opts.now ?? new Date()
  const clockTz = opts.clockTz ?? routineClockTz()
  const sources: AutomationSourceState[] = []

  let routines: AutomationItem[] = []
  let flowRoutines = new Map<number, RoutineRow>()
  try {
    ;({ items: routines, flowRoutines } = routineItems(db, now, clockTz))
    sources.push({ source: 'routines', available: true, note: null })
  } catch (err) {
    sources.push({ source: 'routines', available: false, note: `Scheduled tasks could not be read: ${err instanceof Error ? err.message : String(err)}` })
  }
  let flows: AutomationItem[] = []
  try {
    flows = workflowItems(db, now, clockTz, flowRoutines)
    sources.push({ source: 'workflows', available: true, note: null })
  } catch (err) {
    sources.push({ source: 'workflows', available: false, note: `Workflows could not be read: ${err instanceof Error ? err.message : String(err)}` })
  }
  const host = readHostSchedules(opts.hostFile !== undefined ? opts.hostFile : hostSchedulesPath(db), now.getTime())
  sources.push({ source: 'host-schedules', available: host.available, note: host.note })
  const services = serviceItems(db, !!opts.scratch, opts.env ?? process.env)
  sources.push({ source: 'background-services', available: true, note: null })

  const folderOf = folderIdsByAutomation(db)
  const items = [...routines, ...flows, ...hostItems(host, now), ...services].map(i => ({ ...i, folder_id: folderOf.get(i.id) ?? null }))
  const folders: AutomationFolder[] = listFolders(db)
  return { items, folders, sources, routines_enabled: routinesOn(db), routine_clock_tz: clockTz, generated_at: now.toISOString() }
}
