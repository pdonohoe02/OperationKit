import { useCallback, useEffect, useState } from 'react'
import { api, ApiError } from '../lib/api'

// Enriched routine definition as returned by GET /api/admin/routines.
// Workspace/title/cadence/next_run_at are derived server-side (workspace lives
// in the routine's objective_template, not a column).
export interface RoutineSummary {
  id: number
  name: string
  cron_expr: string
  cadence: string
  enabled: boolean
  max_queue_depth: number
  last_run_at: string | null
  next_run_at: string | null
  created_at: string
  title: string
  workspace: string
  agent_context: string
  project: string | null
  category: string
  /** Cards really running now (obj 902559: never cancelled / review; a paused task counts only live sessions). */
  pending: number
  /** When the schedule matches next, also while paused (obj 902559; older servers omit it). */
  schedule_next_at?: string | null
  // obj 2384 — the owning Strategy of an OLD routine (strategies are no longer
  // created, obj 902559), null when the routine is standalone.
  strategy_objective_id: number | null
  strategy_title: string | null
  // obj 64 Part B — script routines + auto-pause. Optional so an older server
  // response (no such fields) still renders.
  kind?: 'ai' | 'script' | 'flow'
  /** obj 900640 (B4) — kind 'flow': the workflow whose published cron this routine carries. */
  flow_id?: number | null
  script_command?: string | null
  alert_marker?: string | null
  /** Result of the last script run: 'ok' | 'alert' | 'failed' (null for AI / never run). */
  last_run_status?: 'ok' | 'alert' | 'failed' | null
  last_exit_code?: number | null
  last_output_tail?: string | null
  last_error?: string | null
  consecutive_failures?: number
  /** Effective K (per-routine override → env → settings → 5). 0 = never auto-pause. */
  auto_pause_threshold?: number
  auto_paused_at?: string | null
  /** e.g. "auto-paused: 5 failures, last error exit 1" — set while auto-paused. */
  auto_pause_reason?: string | null
}

/** True while a routine is disabled by the K-consecutive-failure auto-pause. */
export function isAutoPaused(r: Pick<RoutineSummary, 'enabled' | 'auto_paused_at'>): boolean {
  return !r.enabled && !!r.auto_paused_at
}

/**
 * Payload for "New scheduled task" (POST /api/admin/strategy-jobs). Hour, minute
 * and days are on the ROUTINE CLOCK (`routineClockTz`); the dialog converts the
 * viewer's local time first. No strategy fields: strategies are obsolete for
 * scheduling (obj 902559); the API still accepts them from old callers.
 */
export interface StrategyJobInput {
  workspace: string
  job_title: string
  job_prompt: string
  agent_context?: string
  cadence: 'daily' | 'weekdays' | 'weekly' | 'monthly' | 'hourly'
  hour?: number
  minute?: number
  day_of_week?: number
  day_of_month?: number
  /** weekdays only, when the local evening hour lands on other days on the routine clock. */
  days_of_week?: number[]
  enabled?: boolean
}

interface UseRoutinesResult {
  routines: RoutineSummary[]
  routinesEnabled: boolean
  /** The zone routine crons are read in (the server process zone; 'UTC' when an older server does not say). */
  routineClockTz: string
  loading: boolean
  error: string | null
  refresh: () => Promise<void>
  runNow: (id: number) => Promise<{ ok: boolean; reason?: string; objective_id?: number }>
  createStrategyJob: (input: StrategyJobInput) => Promise<{ ok: boolean; error?: string }>
  /** One-click resume of an auto-paused routine (POST /api/admin/routines/:id/resume). */
  resume: (id: number) => Promise<{ ok: boolean; error?: string }>
  /**
   * Pause (turn off) or turn on a routine (obj 902604): POST
   * /api/admin/routines/:id/pause | /enable. A paused routine never fires and
   * never raises a "stopped firing" alert.
   */
  setEnabled: (id: number, enabled: boolean) => Promise<{ ok: boolean; error?: string }>
}

function errorBody<T extends object>(e: unknown): Partial<T> {
  if (e instanceof ApiError && e.body && typeof e.body === 'object') return e.body as Partial<T>
  return {}
}

/**
 * Fetches the scheduled-routine definitions for the Jobs tab (admin-only).
 * Read-mostly; refresh() re-pulls so next-run / last-run stay current and
 * run-now results reflect immediately.
 */
export function useRoutines(): UseRoutinesResult {
  const [routines, setRoutines] = useState<RoutineSummary[]>([])
  const [routinesEnabled, setRoutinesEnabled] = useState(true)
  const [routineClockTz, setRoutineClockTz] = useState('UTC')
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  const refresh = useCallback(async () => {
    try {
      const data = await api.get<{ routines_enabled: boolean; routine_clock_tz?: string; routines: RoutineSummary[] }>('/admin/routines')
      setRoutines(Array.isArray(data.routines) ? data.routines : [])
      setRoutinesEnabled(!!data.routines_enabled)
      setRoutineClockTz(typeof data.routine_clock_tz === 'string' && data.routine_clock_tz ? data.routine_clock_tz : 'UTC')
      setError(null)
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not load scheduled tasks')
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void refresh()
  }, [refresh])

  const runNow = useCallback(async (id: number) => {
    try {
      const body = await api.post<{ ok?: boolean; reason?: string; error?: string; objective_id?: number }>(
        `/admin/routines/${id}/run-now`,
      )
      // run-now returns 201 ok / 409 guard-blocked / 4xx-5xx error. Re-pull so the
      // pending count + next-run reflect the new run.
      void refresh()
      return { ok: body.ok !== false, reason: body.reason || body.error, objective_id: body.objective_id }
    } catch (e) {
      if (e instanceof ApiError) {
        const body = errorBody<{ reason?: string; error?: string; objective_id?: number }>(e)
        void refresh()
        return { ok: false, reason: body.reason || body.error || e.message, objective_id: body.objective_id }
      }
      return { ok: false, reason: e instanceof Error ? e.message : 'Run failed' }
    }
  }, [refresh])

  const createStrategyJob = useCallback(async (input: StrategyJobInput) => {
    try {
      await api.post('/admin/strategy-jobs', input)
      void refresh()
      return { ok: true }
    } catch (e) {
      if (e instanceof ApiError) {
        const body = errorBody<{ error?: string }>(e)
        void refresh()
        return { ok: false, error: body.error || e.message }
      }
      return { ok: false, error: e instanceof Error ? e.message : 'Could not create the scheduled task' }
    }
  }, [refresh])

  const resume = useCallback(async (id: number) => {
    try {
      await api.post(`/admin/routines/${id}/resume`)
      void refresh()
      return { ok: true }
    } catch (e) {
      if (e instanceof ApiError) {
        const body = errorBody<{ error?: string }>(e)
        void refresh()
        return { ok: false, error: body.error || e.message }
      }
      return { ok: false, error: e instanceof Error ? e.message : 'Could not resume the scheduled task' }
    }
  }, [refresh])

  const setEnabled = useCallback(async (id: number, enabled: boolean) => {
    try {
      await api.post(`/admin/routines/${id}/${enabled ? 'enable' : 'pause'}`)
      void refresh()
      return { ok: true }
    } catch (e) {
      if (e instanceof ApiError) {
        const body = errorBody<{ error?: string }>(e)
        void refresh()
        return { ok: false, error: body.error || e.message }
      }
      return { ok: false, error: e instanceof Error ? e.message : 'Could not change the scheduled task' }
    }
  }, [refresh])

  return { routines, routinesEnabled, routineClockTz, loading, error, refresh, runNow, createStrategyJob, resume, setEnabled }
}
