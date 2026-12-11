/**
 * Is a decision briefing about the server's disk space? (obj 902830)
 *
 * The host cleans the disk by itself and raises ONE Needs-you decision when it
 * is still too full (services/host-disk-cleanup.ts). A worker's or bot's own ask
 * about disk space folds into that one (decision-raise-policy.ts `planRaise`).
 * No imports: both of those modules use it, and one imports the other.
 */
import type Database from 'better-sqlite3'

const DISK_ASK = /\b(disk|storage)\b[^.?!]{0,60}\b(full|space|free|100%)|no space left|\bENOSPC\b|\bdisk_full\b/i

/** The server card that holds the one disk decision (objectives.origin). */
export const HOST_DISK_ORIGIN = 'host-disk'

export function isDiskSpaceAsk(b: { question: string; context: string }): boolean {
  return DISK_ASK.test(`${b.question}\n${b.context}`)
}

/** The open host-disk decision in this workspace a disk-space ask folds into (null = none). */
export function openHostDiskDecisionIn(db: Database.Database, workspace: string): number | null {
  try {
    const r = db.prepare(
      `SELECT d.id FROM decisions d JOIN objectives o ON o.id = d.objective_id
        WHERE d.state = 'open' AND d.workspace = ? AND o.origin = ? ORDER BY d.id DESC LIMIT 1`,
    ).get(workspace, HOST_DISK_ORIGIN) as { id: number } | undefined
    return r?.id ?? null
  } catch {
    return null
  }
}
