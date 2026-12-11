/**
 * Delivery loop (obj 902598). Additive CREATE TABLE + INSERT OR IGNORE seeds only.
 *
 * The switch and its lists live in `settings` (seeded OFF here, never switched
 * on by code or migration):
 *   delivery_loop_enabled       '0'  — the ONE admin switch; unreadable = off
 *   delivery_loop_workspaces    'operationkit'
 *   delivery_loop_excluded_prs  PRs the loop never reviews-to-merge, merges or deploys
 *   delivery_loop_fk_known      foreign-key misses already known before the loop
 *                               (`table:count`), so only a NEW miss refuses a deploy
 *
 * delivery_loop_reviews — the independent review, one row per (repo, pr, head
 *   sha). A new push is a new head, so it has no row: the old verdict never
 *   carries to new code. `verdict` = pass | fail | error (error = the reviewer
 *   model could not answer; retried, never read as a pass).
 * delivery_loop_merges — one row per PR the loop squash-merged (the reviewed
 *   head and the merge commit on main). `deploy_id` is the dev_ops_deploys row
 *   that shipped it.
 * delivery_loop_deploys — one row per loop deploy: the target commit, the PRs
 *   it carried, and when its outcome was reported.
 * delivery_loop_audit — every switch change, refusal, merge, deploy and
 *   cleanup, allowed or refused.
 * delivery_loop_ride_along_holds — (obj 902739) one row per set of unaccounted
 *   commits on the deploy line, tied to ONE Needs-you decision (deploy anyway / hold).
 * delivery_loop_status — (obj 902616) the loop's latest decision per card,
 *   rewritten on every tick: outcome (merged / waiting / refused / skipped /
 *   updated / reviewed), code, the reason, and since when.
 */
import type Database from 'better-sqlite3'

export const DELIVERY_LOOP_DEFAULT_EXCLUDED =
  'your-org/operationkit#645,your-org/operationkit#961,Axia-Growth/OperationKit#176,Axia-Growth/OperationKit#179'

export function initDeliveryLoopSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS delivery_loop_reviews (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      repo TEXT NOT NULL,
      pr_number INTEGER NOT NULL,
      head_sha TEXT NOT NULL,
      objective_id INTEGER,
      guard_verdict TEXT NOT NULL CHECK (guard_verdict IN ('pass', 'fail', 'error')),
      guard_findings TEXT NOT NULL DEFAULT '[]',
      model_verdict TEXT CHECK (model_verdict IN ('pass', 'fail', 'error')),
      model_reasons TEXT,
      model TEXT,
      verdict TEXT NOT NULL CHECK (verdict IN ('pass', 'fail', 'error')),
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE (repo, pr_number, head_sha)
    );
    CREATE INDEX IF NOT EXISTS idx_delivery_loop_reviews_pr ON delivery_loop_reviews(repo, pr_number);

    CREATE TABLE IF NOT EXISTS delivery_loop_merges (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      repo TEXT NOT NULL,
      pr_number INTEGER NOT NULL,
      objective_id INTEGER,
      head_sha TEXT NOT NULL,
      merge_sha TEXT,
      deploy_id INTEGER,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE (repo, pr_number)
    );
    CREATE INDEX IF NOT EXISTS idx_delivery_loop_merges_deploy ON delivery_loop_merges(deploy_id);

    CREATE TABLE IF NOT EXISTS delivery_loop_deploys (
      deploy_id INTEGER PRIMARY KEY,
      target_sha TEXT NOT NULL,
      prs_json TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      reported_at TEXT
    );

    CREATE TABLE IF NOT EXISTS delivery_loop_audit (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      action TEXT NOT NULL,
      outcome TEXT NOT NULL,
      code TEXT,
      actor TEXT,
      user_id INTEGER,
      objective_id INTEGER,
      repo TEXT,
      pr_number INTEGER,
      head_sha TEXT,
      key TEXT,
      detail TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_delivery_loop_audit_created ON delivery_loop_audit(created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_delivery_loop_audit_key ON delivery_loop_audit(key);

    -- obj 902616: what the loop last decided for each card it looked at, rewritten
    -- every tick (one row per card). since = when this outcome/code started.
    CREATE TABLE IF NOT EXISTS delivery_loop_status (
      objective_id INTEGER PRIMARY KEY,
      repo TEXT,
      pr_number INTEGER,
      head_sha TEXT,
      outcome TEXT NOT NULL,
      code TEXT NOT NULL,
      detail TEXT,
      since TEXT NOT NULL DEFAULT (datetime('now')),
      checked_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    -- obj 902739: commits on the deploy line no loop merge, independent PASS or
    -- admin Dev merge accounts for. ONE Needs-you decision per set ("deploy anyway"
    -- / "hold") instead of a ride_along refusal every 30 minutes. commits_json is
    -- the sorted sha list; answer = 'deploy' | 'hold' | NULL (still open).
    CREATE TABLE IF NOT EXISTS delivery_loop_ride_along_holds (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      repo TEXT NOT NULL,
      target_sha TEXT NOT NULL,
      commits_json TEXT NOT NULL,
      objective_id INTEGER,
      decision_id INTEGER,
      answer TEXT,
      answered_by TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      answered_at TEXT
    );
  `)
  // OFF by default. Never switched on here: only an admin in the browser does that.
  const seed = db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)')
  seed.run('delivery_loop_enabled', '0')
  seed.run('delivery_loop_workspaces', 'operationkit')
  seed.run('delivery_loop_excluded_prs', DELIVERY_LOOP_DEFAULT_EXCLUDED)
  seed.run('delivery_loop_fk_known', 'secret_versions:57')
}
