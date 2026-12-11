/**
 * Close a routine fire's history row when what it dispatched has ended (obj 902559).
 *
 * A fire that files a card (AI routine) or queues a flow run is written to
 * `routine_runs` as `dispatched` and nothing ever closed it: on the live server
 * 542 rows sat at `dispatched` for weeks, all pointing at cards that were done or
 * cancelled. This module is the missing writer:
 *
 *   - `closeEndedRoutineRuns(db, { objectiveId })` closes the rows of ONE card,
 *     called from the card-ended hook (every done/cancelled broadcast);
 *   - `closeEndedRoutineRuns(db)` with no card is the sweep: it closes every
 *     dispatched row whose card / flow run already ended. Run once at boot (this
 *     is the backfill for the rows already stuck) and from the routine-scheduler
 *     tick as the backstop for a missed event.
 *
 * It only ever writes `routine_runs.status`, `ended_at`, `duration_ms` and
 * `reason` on rows that are still `dispatched`. It reads the card / flow run and
 * never writes them, and it never touches `routines` (enabled, pause state,
 * schedule) or any setting. Idempotent: a closed row is never written again.
 *
 * Mapping (the table's CHECK allows running|dispatched|succeeded|alert|failed|skipped):
 *   card done                        → succeeded
 *   card done + needs_review         → alert
 *   card cancelled                   → failed   (reason "card cancelled")
 *   flow run succeeded (goal met)    → succeeded
 *   flow run succeeded, goal missed  → failed   (reason "goal not met")
 *   flow run failed / cancelled      → failed
 * The Executions view keeps reading the card's live status for an AI row
 * (services/routine-runs.ts), so a closed row still shows "cancelled" there.
 */
import type Database from 'better-sqlite3'
import { getDb } from '../db/index.js'
import { onObjectiveEnded } from '../ws/index.js'
import { initRoutineRunsSchema } from '../db/schema/routine-runs.js'

type Row = {
  id: number
  started_at: string
  obj_status: string | null
  job_disposition: string | null
  obj_updated_at: string | null
  flow_status: string | null
  goal_met: number | null
  flow_ended_at: string | null
}

/** Zone-less SQLite stamps are UTC. */
function toIso(v: string | null): string | null {
  if (!v) return null
  const s = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(v) && !/[zZ]|[+-]\d\d:?\d\d$/.test(v) ? `${v.replace(' ', 'T')}Z` : v
  const t = Date.parse(s)
  return Number.isNaN(t) ? null : new Date(t).toISOString()
}

export function closedStatusFor(r: Pick<Row, 'obj_status' | 'job_disposition' | 'flow_status' | 'goal_met'>): { status: 'succeeded' | 'alert' | 'failed'; reason: string | null } | null {
  if (r.obj_status === 'done') return r.job_disposition === 'needs_review' ? { status: 'alert', reason: 'card finished asking for review' } : { status: 'succeeded', reason: null }
  if (r.obj_status === 'cancelled') return { status: 'failed', reason: 'card cancelled' }
  if (r.flow_status === 'succeeded') return r.goal_met === 0 ? { status: 'failed', reason: 'goal not met' } : { status: 'succeeded', reason: null }
  if (r.flow_status === 'failed') return { status: 'failed', reason: 'workflow run failed' }
  if (r.flow_status === 'cancelled') return { status: 'failed', reason: 'workflow run cancelled' }
  return null
}

function hasTable(db: Database.Database, name: string): boolean {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name)
}

/** Close dispatched rows whose card / flow run ended. Returns how many rows were closed. Never throws. */
export function closeEndedRoutineRuns(db: Database.Database, opts: { objectiveId?: number } = {}): number {
  try {
    initRoutineRunsSchema(db)
    const flows = hasTable(db, 'flow_runs')
    const sql = `
      SELECT rr.id, rr.started_at,
             o.status AS obj_status, o.job_disposition, o.updated_at AS obj_updated_at,
             ${flows ? 'fr.status AS flow_status, fr.goal_met, fr.ended_at AS flow_ended_at' : 'NULL AS flow_status, NULL AS goal_met, NULL AS flow_ended_at'}
        FROM routine_runs rr
        LEFT JOIN objectives o ON o.id = rr.objective_id
        ${flows ? 'LEFT JOIN flow_runs fr ON fr.id = rr.flow_run_id' : ''}
       WHERE rr.status = 'dispatched'
         ${opts.objectiveId != null ? 'AND rr.objective_id = ?' : ''}
         AND (o.status IN ('done', 'cancelled')${flows ? " OR fr.status IN ('succeeded', 'failed', 'cancelled')" : ''})`
    const rows = (opts.objectiveId != null ? db.prepare(sql).all(opts.objectiveId) : db.prepare(sql).all()) as Row[]
    if (!rows.length) return 0
    const upd = db.prepare(
      "UPDATE routine_runs SET status = ?, reason = COALESCE(reason, ?), ended_at = ?, duration_ms = ? WHERE id = ? AND status = 'dispatched'",
    )
    let n = 0
    db.transaction(() => {
      for (const r of rows) {
        const closed = closedStatusFor(r)
        if (!closed) continue
        const ended = toIso(r.obj_status ? r.obj_updated_at : r.flow_ended_at) ?? new Date().toISOString()
        const started = Date.parse(r.started_at)
        const duration = Number.isNaN(started) ? null : Math.max(0, Date.parse(ended) - started)
        n += upd.run(closed.status, closed.reason, ended, duration, r.id).changes
      }
    })()
    return n
  } catch (err) {
    console.warn('[routine-runs] close-out failed:', err instanceof Error ? err.message : String(err))
    return 0
  }
}

let stop: (() => void) | null = null
/** Close a card's fire row the moment the card ends, and sweep once now (the backfill). */
export function startRoutineRunCloseout(): void {
  if (stop) return
  const closed = closeEndedRoutineRuns(getDb())
  if (closed) console.log(`[routine-runs] closed ${closed} dispatched run(s) whose card or workflow run had already ended`)
  stop = onObjectiveEnded(id => { closeEndedRoutineRuns(getDb(), { objectiveId: id }) })
}
