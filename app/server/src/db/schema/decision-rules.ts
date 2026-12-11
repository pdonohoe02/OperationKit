/**
 * Saved answers for decisions (obj 902656): "apply this to similar ones".
 *
 * When the person answers a decision with "apply this to similar ones" on (the
 * default for anything but money and legal), the answer is saved here for the
 * workspace. A later ask with the same question is not put in front of the
 * person again: the worker follows the saved answer (services/decision-raise-policy.ts)
 * and every worker / bot prompt lists the workspace's saved answers. People
 * edit or switch them off on the Needs you page ("Saved answers").
 *
 * Additive table, no CHECK a later change would have to rebuild.
 */
import type Database from 'better-sqlite3'

export function initDecisionRulesSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS decision_rules (
      id                 INTEGER PRIMARY KEY AUTOINCREMENT,
      workspace          TEXT    NOT NULL DEFAULT '',
      question           TEXT    NOT NULL,
      answer             TEXT    NOT NULL,
      kind               TEXT,
      source_decision_id INTEGER,
      created_by         TEXT,
      enabled            INTEGER NOT NULL DEFAULT 1,
      used_count         INTEGER NOT NULL DEFAULT 0,
      last_used_at       TEXT,
      created_at         TEXT    NOT NULL DEFAULT (datetime('now')),
      updated_at         TEXT    NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_decision_rules_workspace ON decision_rules(workspace, enabled);
  `)
}
