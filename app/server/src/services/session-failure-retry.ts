/**
 * Automatic retries for card sessions that stop early (obj 902840).
 *
 * Evidence (session_end_reasons, 2026-12-07..10): 22 `usage_limit` ends on 21
 * cards, 13 `no_output` (9 during the full disk on 12-10), 4 `crash`, and 28
 * stall-watchdog restarts. Each needed a person to restart or nudge the card.
 *
 *  - `no_output` on the DEAD path (no `result` event, nothing done): retried
 *    ONCE with the same context. Before, only the `working → review` transition
 *    path re-spawned a no-op session; a dead one went straight to review. The
 *    budget is the durable `noop_respawn` counter both paths already share, so a
 *    restart never hands the card a second free retry.
 *  - Any automatic retry (no output, a crash mid-turn, a usage-limit rotation)
 *    while the server disk is full does NOT spawn into the full disk: the card
 *    waits for space the same way #1178's internal-message route does — the retry
 *    note is kept for its next start (`followup_queue`), the card joins the
 *    disk-waiting list, and the host-disk tick starts it again once space is back.
 *
 * The owner hears about a failure once per card per type (session-failure-alerts.ts).
 */
import type Database from 'better-sqlite3'
import type { Objective } from '@operationkit/shared'
import { enqueueFollowUp } from './followup-queue.js'
import { noteDiskWaitingCard } from './host-disk-cleanup.js'
import { diskAction, readHostDisk } from '../lib/host-disk.js'
import { runMachineStatusUpdate } from '../lib/status-lock.js'
import { systemSender } from '../lib/message-provenance.js'
import { alertOwnerBotOnce, type FailureAlertDeps } from './session-failure-alerts.js'

export const NO_OUTPUT_RETRY_START_REASON = 'noop_respawn'

/** True when the server disk is too full to start a session (same rule as the message route). */
export function diskBlocksRestart(read: () => ReturnType<typeof readHostDisk> = () => readHostDisk()): boolean {
  try {
    const d = read()
    return !!d && diskAction(d) === 'block'
  } catch {
    return false
  }
}

function logActivity(db: Database.Database, o: Objective, title: string, detail: string, meta: Record<string, unknown>): void {
  try {
    db.prepare(
      "INSERT INTO activity_log (project, workspace, objective_id, session_id, event_type, title, detail, metadata) VALUES (?, ?, ?, ?, 'milestone', ?, ?, ?)",
    ).run(o.project || 'unknown', o.workspace, o.id, o.session_id, title, detail, JSON.stringify(meta))
  } catch { /* telemetry never blocks */ }
}

export interface DiskWaitDeps {
  db: Database.Database
  diskBlocked?: () => boolean
  alert?: FailureAlertDeps
  broadcast?: (objectiveId: number) => void
  /** Release the card's branch / identity leases so the later restart does a fresh spawn. */
  release?: (objective: Objective) => void
  log?: (msg: string) => void
}

/**
 * The retry would start a session on a full disk: park the card to wait for
 * space instead. Returns true when it parked the card (caller must not spawn).
 */
export function waitForDiskInsteadOfRetry(objective: Objective, retryMessage: string, what: string, deps: DiskWaitDeps): boolean {
  if (!(deps.diskBlocked ?? diskBlocksRestart)()) return false
  const db = deps.db
  try {
    enqueueFollowUp(db, objective.id, objective.session_id || '', retryMessage, systemSender('auto-retry'))
    noteDiskWaitingCard(db, objective.id)
    runMachineStatusUpdate(
      db,
      "UPDATE objectives SET status = 'review', session_id = NULL, updated_at = datetime('now') WHERE id = ?",
      objective.id,
    )
  } catch (err) {
    deps.log?.(`[session-retry] #${objective.id} could not park for disk: ${(err as Error)?.message ?? err}`)
    return false
  }
  try { deps.release?.(objective) } catch { /* a lease release must not undo the park */ }
  const reason = `the server disk is full, so the automatic ${what} waits for space; the card starts again by itself once space is back.`
  logActivity(db, objective, 'retry_waiting_for_disk', `Automatic ${what} deferred: ${reason}`, { kind: 'retry_waiting_for_disk', retry: what })
  alertOwnerBotOnce(db, objective, 'disk_full', reason, deps.alert)
  deps.broadcast?.(objective.id)
  deps.log?.(`[session-retry] #${objective.id} ${what} deferred — disk full, waiting for space`)
  return true
}

export function noOutputRetryMessage(attempt: number, max: number): string {
  return (
    `[auto-retry] Your previous session ended without producing any output (no tool call, no file change, no answer). ` +
    `This is automatic retry ${attempt}/${max}. Continue the card from where it stands: check \`git status\` / ` +
    `\`git log\` in your worktree first so you do not redo committed work.`
  )
}

export interface NoOutputRetryDeps extends DiskWaitDeps {
  /** Resume the SAME session with context (sendFollowUp in production). Throws on failure. */
  resume: (objective: Objective, message: string) => void | Promise<void>
  noteStartReason: (objectiveId: number, detail: string) => void
  /** Rest the seat the empty session ran on so the retry lands on another one. */
  restSeat?: (sessionId: string) => void
}

export type NoOutputRetryOutcome = 'retried' | 'waiting_for_disk' | 'failed'

/**
 * Retry a dead no-output session once (the caller has already counted the
 * attempt and checked it is under the budget). Never throws.
 */
export async function retryNoOutputDeath(
  objective: Objective,
  attempt: number,
  max: number,
  deps: NoOutputRetryDeps,
): Promise<NoOutputRetryOutcome> {
  const message = noOutputRetryMessage(attempt, max)
  if (waitForDiskInsteadOfRetry(objective, message, 'retry', deps)) return 'waiting_for_disk'
  const db = deps.db
  try {
    if (objective.session_id) deps.restSeat?.(objective.session_id)
    logActivity(db, objective, 'no_output_auto_retry',
      `Session ended with no output — automatic retry ${attempt}/${max} with the same context.`,
      { kind: 'no_output_auto_retry', attempt, max })
    deps.noteStartReason(objective.id, `no output from session ${objective.session_id ?? 'none'} — automatic retry ${attempt}/${max}`)
    runMachineStatusUpdate(db, "UPDATE objectives SET status = 'working', updated_at = datetime('now') WHERE id = ?", objective.id)
    await deps.resume(objective, message)
    deps.broadcast?.(objective.id)
    deps.log?.(`[session-retry] #${objective.id} ${objective.session_id} ended with no output — retried (${attempt}/${max})`)
    return 'retried'
  } catch (err) {
    deps.log?.(`[session-retry] #${objective.id} no-output retry failed: ${(err as Error)?.message?.split('\n')[0] ?? err}`)
    return 'failed'
  }
}
