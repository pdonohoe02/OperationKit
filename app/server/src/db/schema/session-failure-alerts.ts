import type Database from 'better-sqlite3'

/**
 * obj 902840 — `session_failure_alerts`: ONE row per (card, failure type).
 *
 * A card whose session keeps failing the same way (usage limit, no output,
 * crash, stall, disk full) used to send a fresh alert / Telegram line / bot wake
 * every time. The first failure of a type now alerts the card's owner bot once;
 * every later one only bumps `occurrences` and `last_at` here (and writes the
 * card's own activity line), so the owner hears about it exactly once.
 *
 * Additive only: CREATE TABLE IF NOT EXISTS. Idempotent; called from initDb()
 * and lazily by services/session-failure-alerts.ts.
 */
export function initSessionFailureAlertSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS session_failure_alerts (
      objective_id INTEGER NOT NULL,
      failure_type TEXT NOT NULL,
      first_at     TEXT NOT NULL,
      last_at      TEXT NOT NULL,
      occurrences  INTEGER NOT NULL DEFAULT 1,
      delivered_to TEXT,
      last_reason  TEXT,
      PRIMARY KEY (objective_id, failure_type)
    )
  `)
}
