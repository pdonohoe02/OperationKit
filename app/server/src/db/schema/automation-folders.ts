/**
 * Folders for the Workflows page (obj 902559). Organization only: a folder never
 * changes whether an automation runs, and nothing reads these tables to decide
 * that. Deliberately NOT `thread_folders` (that one belongs to the chat sidebar).
 *
 *   automation_folders       one row per folder (workspace NULL = a server-wide folder)
 *   automation_folder_items  which folder an automation id is filed in (one folder max)
 *
 * Additive only: CREATE TABLE / INDEX IF NOT EXISTS, nothing else, so a second
 * boot issues no DDL (db/boot-idempotency.test.ts) and no existing table changes.
 */
import type Database from 'better-sqlite3'

export function initAutomationFoldersSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS automation_folders (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      workspace   TEXT,
      name        TEXT NOT NULL,
      sort_order  INTEGER NOT NULL DEFAULT 0,
      created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      updated_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    );
    CREATE TABLE IF NOT EXISTS automation_folder_items (
      automation_id TEXT NOT NULL UNIQUE,
      folder_id     INTEGER NOT NULL REFERENCES automation_folders(id),
      sort_order    INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_automation_folder_items_folder ON automation_folder_items(folder_id);
  `)
}
