/**
 * obj 902605 — why a card's session stopped early.
 *
 * `session_end_reasons` holds ONE row per session that ended without finishing
 * (the poller's `dead` branch, or the runner's own ceiling stop), keyed by the
 * session id, so every earlier run of a card keeps its reason next to its log.
 * `objectives.last_end_*` mirrors the newest one so the card, get_objective and
 * the next run's prompt read it without a per-card query; a session that ends
 * cleanly clears them. Additive only: CREATE TABLE IF NOT EXISTS and
 * column-checked ALTERs, so a second boot runs no DDL.
 *
 *   reason      oom | time_limit | budget | usage_limit | crash | startup_failure | no_output
 *   sentence    the plain line the card shows ("Stopped: ran out of memory (cap 12g).")
 *   detail      JSON of the evidence (docker state, ceiling text, counts); never transcript text
 */
import type Database from 'better-sqlite3'

export const SESSION_END_REASONS = [
  'oom',
  'time_limit',
  'budget',
  'usage_limit',
  'crash',
  'startup_failure',
  'no_output',
] as const

export function initSessionEndReasonsSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS session_end_reasons (
      session_id   TEXT PRIMARY KEY,
      objective_id INTEGER NOT NULL,
      reason       TEXT NOT NULL,
      sentence     TEXT NOT NULL,
      detail       TEXT,
      created_at   TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_session_end_reasons_obj ON session_end_reasons(objective_id, created_at);
  `)
  const cols = new Set(
    (db.prepare('PRAGMA table_info(objectives)').all() as { name: string }[]).map((c) => c.name),
  )
  if (cols.size === 0) return
  if (!cols.has('last_end_reason')) db.exec('ALTER TABLE objectives ADD COLUMN last_end_reason TEXT')
  if (!cols.has('last_end_sentence')) db.exec('ALTER TABLE objectives ADD COLUMN last_end_sentence TEXT')
  if (!cols.has('last_end_session_id')) db.exec('ALTER TABLE objectives ADD COLUMN last_end_session_id TEXT')
  if (!cols.has('last_end_at')) db.exec('ALTER TABLE objectives ADD COLUMN last_end_at TEXT')
}
