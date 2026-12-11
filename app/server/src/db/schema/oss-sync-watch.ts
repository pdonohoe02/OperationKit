/**
 * OSS sync watcher (obj 902568). Additive CREATE TABLEs only.
 *
 * `oss_sync_watch_state` — one row per public repo: the sync PR the watcher last
 * saw, its head SHA, when that head was first seen (the 15-minute clock after a
 * refresh starts there), the last full check and its outcome.
 *
 * `oss_sync_blocker_cards` — the dedupe ledger. One row per distinct blocker key
 * (sha256 of open alert numbers + rule ids + failing check names + mergeable
 * state). The PRIMARY KEY is what makes "at most one card per key" hold even if
 * two ticks race: the second INSERT is ignored and files nothing.
 *
 * `oss_sync_thread_resolutions` — the log of every review thread the watcher
 * resolved: thread id, alert number, the alert / instance states it saw, and the
 * head SHA. Nothing else ever resolves a thread from here.
 */
import type Database from 'better-sqlite3'

export function initOssSyncWatchSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS oss_sync_watch_state (
      repo TEXT PRIMARY KEY COLLATE NOCASE,
      pr_number INTEGER,
      head_sha TEXT,
      head_seen_at INTEGER,
      last_check_at INTEGER,
      last_outcome TEXT,
      last_detail TEXT,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS oss_sync_blocker_cards (
      blocker_key TEXT PRIMARY KEY,
      repo TEXT NOT NULL,
      pr_number INTEGER NOT NULL,
      head_sha TEXT NOT NULL,
      objective_id INTEGER,
      summary TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS oss_sync_thread_resolutions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      repo TEXT NOT NULL,
      pr_number INTEGER NOT NULL,
      thread_id TEXT NOT NULL,
      alert_number INTEGER NOT NULL,
      alert_state TEXT NOT NULL,
      instance_states TEXT,
      reason TEXT NOT NULL,
      head_sha TEXT NOT NULL,
      resolved_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `)
}
