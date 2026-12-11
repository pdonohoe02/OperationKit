/**
 * Operation Kit Dev operator tools (obj 901424). Additive CREATE TABLEs only.
 *
 * `agent_chat_dev_ops` is the ONE admin switch. Only the `operation-kit-dev`
 * chat bot is ever eligible (services/dev-ops/switch.ts); for it, NO ROW = ON,
 * so the owner's approval needs no setup. A row with enabled = 0 turns every
 * dev-ops tool off for that bot. A row for any other slug is ignored.
 *
 * `dev_ops_audit` is the audit trail: one row for EVERY dev-ops tool call,
 * allowed or refused, plus one per background step (branch update, merge on
 * green, deploy settled). `detail` is redacted before it is written.
 *
 * `dev_ops_pending_merges` holds a merge waiting for CI on a branch the tool
 * just updated from its base (GitHub update-branch). The background tick merges
 * it, pinned to the new head, once CI on that head is green.
 *
 * `dev_ops_repo_grants` (obj 901492) is the per-repo "GitHub repo rights" grant:
 * one row per repo an admin switched on for the Dev bot. No row = OFF. A revoke
 * stamps `revoked_at`; rows are kept for the audit trail.
 *
 * `dev_ops_repo_pending` (obj 901492) is the repo-and-number twin of
 * `dev_ops_pending_merges`: a PR whose branch the tool just updated. `mode`
 * says what the tick does when CI on the new head is green: `merge` it, or
 * `ci_only` (just make sure CI really started, then stop).
 *
 * Since obj 901463 the `waiting` rows of one repo are an ordered merge queue
 * (lowest id = head). Two additive columns: `stage` (`queued` = the branch has
 * not been touched since the merge was asked for; `updated` = update-branch was
 * called and the update commit is expected; rows from before the queue are
 * `updated`) and `head_at` (when the row became the head; NULL = only queued so
 * far). `updates` counts branch updates, which only ever happen at the head.
 *
 * `dev_ops_deploys` is one row per update.sh deploy started from chat. The host
 * runner writes the outcome to a file; the tick settles it into this row.
 *
 * obj 902811 (L-27 A3): four additive columns record where a chat-started
 * deploy came from, so `settleDeploys` can post the outcome back once it
 * settles — `workspace`, `loop_id` (an open loop to post an update on) and
 * `thread_id` (a chat thread to post in; NULL = the bot's main lane) are set
 * at insert time from the chat turn that called `dev_deploy`; `notified_at`
 * is the idempotency marker (`claimDeployNotify` in deploy.ts) so a settled
 * deploy is reported exactly once, even across a restart. Rows with no
 * `workspace`/`loop_id`/`thread_id` (every pre-existing row, and every
 * delivery-loop deploy, which already reports through `services/delivery-loop/sweep.ts`)
 * are left alone: there is nothing to post.
 */
import type Database from 'better-sqlite3'
import { rebuildTableWithOverrides } from '../table-rebuild.js'

export function initDevOpsSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS agent_chat_dev_ops (
      slug TEXT PRIMARY KEY COLLATE NOCASE,
      enabled INTEGER NOT NULL DEFAULT 1,
      updated_by INTEGER,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS dev_ops_audit (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      at TEXT NOT NULL DEFAULT (datetime('now')),
      bot_slug TEXT NOT NULL,
      user_id INTEGER,
      username TEXT,
      action TEXT NOT NULL,
      target TEXT,
      objective_id INTEGER,
      outcome TEXT NOT NULL,
      code TEXT,
      detail TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_dev_ops_audit_at ON dev_ops_audit(at);
    CREATE INDEX IF NOT EXISTS idx_dev_ops_audit_obj ON dev_ops_audit(objective_id);

    CREATE TABLE IF NOT EXISTS dev_ops_pending_merges (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      objective_id INTEGER NOT NULL,
      repo TEXT NOT NULL,
      pr_number INTEGER NOT NULL,
      previous_head_sha TEXT NOT NULL,
      bot_slug TEXT NOT NULL,
      user_id INTEGER,
      username TEXT,
      status TEXT NOT NULL DEFAULT 'waiting' CHECK (status IN ('waiting', 'merged', 'failed', 'expired')),
      updates INTEGER NOT NULL DEFAULT 1,
      last_reason TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      finished_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_dev_ops_pending_merges_status ON dev_ops_pending_merges(status);

    CREATE TABLE IF NOT EXISTS dev_ops_repo_grants (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      bot_slug TEXT NOT NULL COLLATE NOCASE,
      repo TEXT NOT NULL COLLATE NOCASE,
      granted_by INTEGER,
      granted_by_username TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      revoked_at TEXT,
      revoked_by INTEGER
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_dev_ops_repo_grants_active
      ON dev_ops_repo_grants(bot_slug, repo) WHERE revoked_at IS NULL;

    CREATE TABLE IF NOT EXISTS dev_ops_repo_pending (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      repo TEXT NOT NULL,
      pr_number INTEGER NOT NULL,
      mode TEXT NOT NULL DEFAULT 'merge' CHECK (mode IN ('merge', 'ci_only')),
      previous_head_sha TEXT NOT NULL,
      bot_slug TEXT NOT NULL,
      user_id INTEGER,
      username TEXT,
      workspace TEXT,
      status TEXT NOT NULL DEFAULT 'waiting' CHECK (status IN ('waiting', 'merged', 'ci_started', 'failed', 'expired')),
      updates INTEGER NOT NULL DEFAULT 1,
      ci_kicks INTEGER NOT NULL DEFAULT 0,
      last_reason TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      finished_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_dev_ops_repo_pending_status ON dev_ops_repo_pending(status);

    CREATE TABLE IF NOT EXISTS dev_ops_deploys (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      bot_slug TEXT NOT NULL,
      user_id INTEGER,
      username TEXT,
      status TEXT NOT NULL DEFAULT 'started' CHECK (status IN ('started', 'deployed', 'unchanged', 'rolled_back', 'rollback_failed', 'failed')),
      step TEXT,
      from_sha TEXT,
      to_sha TEXT,
      backup_dir TEXT,
      detail TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      finished_at TEXT
    );
  `)
  // obj 901463: merge queue columns (additive; old rows read as already-updated).
  const cols = new Set((db.prepare('PRAGMA table_info(dev_ops_pending_merges)').all() as Array<{ name: string }>).map(c => c.name))
  if (!cols.has('stage')) db.exec("ALTER TABLE dev_ops_pending_merges ADD COLUMN stage TEXT NOT NULL DEFAULT 'updated'")
  if (!cols.has('head_at')) db.exec('ALTER TABLE dev_ops_pending_merges ADD COLUMN head_at TEXT')
  db.exec('CREATE INDEX IF NOT EXISTS idx_dev_ops_pending_merges_repo ON dev_ops_pending_merges(repo, status)')
  widenDeployStatus(db)
  // obj 902811: deploy origin + notify-once marker (additive; old rows are all NULL).
  const deployCols = new Set((db.prepare('PRAGMA table_info(dev_ops_deploys)').all() as Array<{ name: string }>).map(c => c.name))
  if (!deployCols.has('workspace')) db.exec('ALTER TABLE dev_ops_deploys ADD COLUMN workspace TEXT')
  if (!deployCols.has('loop_id')) db.exec('ALTER TABLE dev_ops_deploys ADD COLUMN loop_id INTEGER')
  if (!deployCols.has('thread_id')) db.exec('ALTER TABLE dev_ops_deploys ADD COLUMN thread_id INTEGER')
  if (!deployCols.has('notified_at')) db.exec('ALTER TABLE dev_ops_deploys ADD COLUMN notified_at TEXT')
}

/**
 * obj 901479: `unchanged` = the deploy ran but the code source had nothing newer
 * (same commit before and after). SQLite cannot alter a CHECK, so a table made
 * before this status existed is rebuilt once, rows and ids kept.
 */
function widenDeployStatus(db: Database.Database): void {
  const sql = (db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'dev_ops_deploys'").get() as { sql: string } | undefined)?.sql ?? ''
  if (!sql || sql.includes("'unchanged'")) return
  // obj 902488: the shared safe rebuild (foreign keys off, stored constraints,
  // indexes, triggers and the id counter kept).
  rebuildTableWithOverrides(db, 'dev_ops_deploys', {
    overrides: {
      status: "status TEXT NOT NULL DEFAULT 'started' CHECK (status IN ('started', 'deployed', 'unchanged', 'rolled_back', 'rollback_failed', 'failed'))",
    },
  })
}
