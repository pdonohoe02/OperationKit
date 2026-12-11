/**
 * obj 902811 (L-27 A3): post a settled `dev_deploy` outcome back to where it
 * was asked for — the originating loop's timeline and/or the originating chat
 * thread — exactly once.
 *
 * A deploy row carries its origin (`workspace` / `loop_id` / `thread_id`,
 * written at `startDevDeploy` time) only when it was started from a chat turn
 * that gave one; a row with none of those (every pre-902811 row, and every
 * delivery-loop deploy, which already reports through
 * `services/delivery-loop/sweep.ts`) has nothing to post and is just claimed.
 *
 * `claimDeployNotify` is the idempotency gate: the `notified_at` UPDATE only
 * ever succeeds once per row, so a tick that crashes between the claim and the
 * post never retries (never a duplicate), and two ticks racing on the same row
 * never both post.
 */
import type Database from 'better-sqlite3'
import { addMessage } from '../agent-chat/engine.js'
import { getThread, MAIN_LANE, touchThread } from '../agent-chat/threads.js'
import { postLoopUpdate } from '../loops/updates.js'
import type { DeployRow } from './deploy.js'

type Db = Database.Database

/** Claims the row for notification (sets `notified_at`). Returns null if already claimed, running, or gone. */
export function claimDeployNotify(db: Db, id: number): DeployRow | null {
  const claimed = db
    .prepare("UPDATE dev_ops_deploys SET notified_at = datetime('now') WHERE id = ? AND notified_at IS NULL AND status <> 'started'")
    .run(id).changes
  if (!claimed) return null
  return (db.prepare('SELECT * FROM dev_ops_deploys WHERE id = ?').get(id) as DeployRow | undefined) ?? null
}

function deployMessage(row: DeployRow, outcome: string): string {
  const detail = row.detail ? row.detail.split('\n--- log tail ---')[0].trim().slice(0, 500) : ''
  return `Deploy #${row.id}: ${outcome}${detail && !outcome.includes(detail) ? ` ${detail}` : ''}`.trim()
}

/**
 * Post the outcome of a just-settled deploy to its loop and/or chat thread.
 * Claims the row first, so this is safe to call more than once for the same
 * id (a retry, a second tick) — only the first claim ever posts. Never throws.
 */
export function notifyDeploySettled(db: Db, row: DeployRow, outcome: string): void {
  const claimed = claimDeployNotify(db, row.id)
  if (!claimed) return
  const text = deployMessage(claimed, outcome)
  if (claimed.loop_id != null) {
    try {
      postLoopUpdate(db, claimed.loop_id, { actor: { type: 'system', job: 'dev-ops-deploy' }, body: text })
    } catch (err) {
      console.warn(`[dev-ops] deploy #${row.id}: could not post to loop L-${claimed.loop_id}:`, (err as Error).message)
    }
  }
  if (claimed.user_id != null) {
    try {
      const lane = claimed.thread_id != null && getThread(claimed.user_id, claimed.bot_slug, claimed.thread_id) ? { kind: 'thread' as const, id: claimed.thread_id } : MAIN_LANE
      addMessage(claimed.user_id, claimed.bot_slug, {
        role: 'assistant', content: text, provider: null, model: null, tool_name: null,
        meta: { kind: 'dev_deploy_settled', deploy_id: claimed.id, status: claimed.status },
      }, [], lane)
      touchThread(lane)
    } catch (err) {
      console.warn(`[dev-ops] deploy #${row.id}: could not post to chat:`, (err as Error).message)
    }
  }
}
