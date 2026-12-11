/**
 * obj 902606 — two things a fresh worker start hands the worker on top of
 * buildPrompt(), both owned by startSession:
 *
 *  1. Notes left on a WAITING card (client issue #13). A plain message to a card
 *     in `queue` / `planning` no longer wakes it (POST /api/objectives/:id/message
 *     without `wake: true`); it is parked in `followup_queue`. The next real start
 *     claims every parked note and puts it in the prompt. A failed spawn puts
 *     them back (releaseFollowUps), so a note is never lost.
 *  2. The base commit the worktree branched from (client issue #12): one prompt
 *     line, a session-log line and an activity_log row, with a stale-base warning
 *     when the fetch before branching failed.
 */
import type Database from 'better-sqlite3'
import type { MessageSender } from '@operationkit/shared'
import { systemSender } from '../lib/message-provenance.js'
import { stampAndFrameForSession } from '../lib/relay-framing.js'
import { verifiedSenderStampsEnabled } from '../lib/session-trust.js'
import { combineQueuedFollowUps, releaseFollowUps, takePendingFollowUps, type QueuedFollowUp } from './followup-queue.js'
import { worktreeBasePromptLine, type WorktreeBaseInfo } from './session-worktree.js'

/** Same stamp + untrusted frame a follow-up gets (session-followup.ts followUpSessionText; not imported to avoid the facade cycle). */
function stampNote(message: string, sender?: MessageSender): string {
  return verifiedSenderStampsEnabled()
    ? stampAndFrameForSession(sender ?? systemSender('Command Center (unattributed)'), message)
    : message
}

/** Pure: the prompt block for notes left while the card waited. Empty string for none. */
export function queuedNotesPromptBlock(items: Pick<QueuedFollowUp, 'message' | 'sender'>[], stamp = stampNote): string {
  if (items.length === 0) return ''
  return [
    '## Messages left on this card while it waited',
    '',
    'These arrived while the card was queued and did NOT start it. Read them before you begin; each keeps its own sender stamp.',
    '',
    combineQueuedFollowUps(items, stamp),
  ].join('\n')
}

/** Claim every parked note for this start. Pair with releaseStartNotes on a failed spawn. */
export function claimStartNotes(db: Database.Database, objectiveId: number): QueuedFollowUp[] {
  try { return takePendingFollowUps(db, objectiveId) } catch { return [] }
}

export function releaseStartNotes(db: Database.Database, items: QueuedFollowUp[]): void {
  if (items.length === 0) return
  try { releaseFollowUps(db, items.map(i => i.id)) } catch { /* best effort */ }
}

/** Pure: the prompt block naming the base commit. */
export function worktreeBasePromptBlock(info: WorktreeBaseInfo): string {
  return `## Base commit\n\n${worktreeBasePromptLine(info)}`
}

/** Session-log header line (one line, no secrets: refs and shas only). */
export function worktreeBaseLogLine(info: WorktreeBaseInfo): string {
  return `Base: ${info.base_ref} @ ${info.base_sha ?? 'unknown'} (${info.branch_existed ? 'existing branch reattached; ' : ''}fetch ${info.fetched ? `ok at ${info.fetched_at}` : 'FAILED — base may be stale'})`
}

/** activity_log row `metadata.kind='worktree_base'`. Never throws. */
export function recordWorktreeBase(
  db: Database.Database,
  objective: { id: number; project?: string | null; workspace: string },
  sessionId: string,
  info: WorktreeBaseInfo,
): void {
  try {
    db.prepare(
      `INSERT INTO activity_log (project, workspace, objective_id, session_id, event_type, title, detail, metadata)
       VALUES (?, ?, ?, ?, 'milestone', ?, ?, ?)`,
    ).run(
      objective.project || 'unknown',
      objective.workspace,
      objective.id,
      sessionId,
      info.fetched ? 'worktree_base' : 'worktree_base_stale',
      worktreeBasePromptLine(info),
      JSON.stringify({ kind: 'worktree_base', ...info }),
    )
  } catch (err) {
    console.warn(`[session-manager] could not record worktree base for objective ${objective.id}:`, (err as Error).message)
  }
}
