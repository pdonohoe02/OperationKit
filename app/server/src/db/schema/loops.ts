/**
 * Loops (obj 902217, card 1 of docs/design/LOOPS.md §3). Additive tables only;
 * no existing table is altered.
 *
 *   loops        — one row per loop: ONE workspace, ONE goal, ONE owner bot.
 *   loop_cards   — which cards belong to which loop. `objective_id` is the
 *                  PRIMARY KEY, so a card is in at most one loop by construction.
 *                  A join table, not a column on `objectives` (that table is
 *                  large and has a rebuild history).
 *   loop_bots    — helper bots. The owner is NOT in here (`loops.owner_bot` is
 *                  the single owner); a removed helper keeps its row.
 *   loop_events  — the timeline. APPEND-ONLY: two triggers abort every UPDATE
 *                  and DELETE, and `loop-events.guard.test.ts` checks that only
 *                  `services/loops/events.ts` inserts into it.
 *
 * `loops` and `loop_events` hold free text a person or bot typed (goal,
 * context, origin excerpt, update bodies), so both are in SCRUBBED_TABLES: a
 * key pasted into a loop is redacted on write.
 *
 * Settings seeded here (read at point of use, `services/loops/settings.ts`):
 *   loops_enabled            '0'  — kill switch for tools, wakes, sweep, nav. Stays
 *                                   OFF until the UI cards (6, 7) are merged AND deployed.
 *   loops_stuck_after_hours  '48' — no progress this long = stuck (owner-approved default).
 *   loops_idle_nudge_hours   '12' — High Agency idle nudge (used by the sweep, card 5).
 *   loops_wake_post_to_chat  '0'  — a loop wake writes to the loop only (owner-approved default).
 * `INSERT OR IGNORE`: an operator's existing row is never overwritten.
 */
import type Database from 'better-sqlite3'
import { tableExists } from '../../lib/sqlite-util.js'

export const LOOP_SETTING_DEFAULTS: Readonly<Record<string, string>> = {
  loops_enabled: '0',
  loops_stuck_after_hours: '48',
  loops_idle_nudge_hours: '12',
  loops_wake_post_to_chat: '0',
  // obj 902832 (L-27 C3 option A): clean read-only loop cards close themselves. ON; '0' = off.
  loops_auto_close_readonly_cards: '1',
}

/**
 * obj 902669: where a stuck loop is on the unstick path. `unstick_stage` is one
 * of LOOP_UNSTICK_STAGES (shared/loops.ts) or NULL; `unstick_reason` is the plain
 * reason the loop needs a person; `unstick_event_id` is the `loop_events` row the
 * current attempt started at; `unstick_wake_id` is its `bot_card_wakes` row.
 */
export const LOOP_UNSTICK_COLUMNS: ReadonlyArray<readonly [string, string]> = [
  ['unstick_stage', 'TEXT'],
  ['unstick_reason', 'TEXT'],
  ['unstick_event_id', 'INTEGER'],
  ['unstick_wake_id', 'INTEGER'],
]

/** obj 902832: `completion_kind` = 'fyi' on a loop completed as FYI, else NULL. Additive, nullable. */
export const LOOP_COMPLETION_COLUMNS: ReadonlyArray<readonly [string, string]> = [['completion_kind', 'TEXT']]

export function initLoopsSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS loops (
      id                   INTEGER PRIMARY KEY AUTOINCREMENT,
      workspace            TEXT NOT NULL,
      title                TEXT NOT NULL,
      goal                 TEXT NOT NULL,
      context              TEXT,
      state                TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'review', 'closed', 'dropped')),
      owner_bot            TEXT NOT NULL,
      requested_by_user_id INTEGER,
      origin_kind          TEXT NOT NULL CHECK (origin_kind IN ('chat', 'card', 'decision', 'wake', 'api', 'manual', 'import')),
      origin_ref           TEXT,
      origin_excerpt       TEXT,
      origin_why           TEXT,
      completed_at         TEXT,
      completion_summary   TEXT,
      completion_outcomes  TEXT,
      closed_at            TEXT,
      closed_by_user_id    INTEGER,
      close_note           TEXT,
      sent_back_count      INTEGER NOT NULL DEFAULT 0,
      last_bot_activity_at TEXT,
      last_activity_at     TEXT,
      health               TEXT NOT NULL DEFAULT 'ok' CHECK (health IN ('ok', 'stuck')),
      stuck_reason         TEXT,
      stuck_since          TEXT,
      created_at           TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      updated_at           TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    );
    CREATE INDEX IF NOT EXISTS idx_loops_ws_state_activity ON loops(workspace, state, last_activity_at);
    CREATE INDEX IF NOT EXISTS idx_loops_owner_state_bot_activity ON loops(owner_bot, state, last_bot_activity_at);
    CREATE INDEX IF NOT EXISTS idx_loops_requested_by ON loops(requested_by_user_id);
    -- The Feed page's keyset order (obj 902316): state group, then last worked on, then id.
    CREATE INDEX IF NOT EXISTS idx_loops_feed_order ON loops(state, COALESCE(last_activity_at, created_at), id);

    CREATE TABLE IF NOT EXISTS loop_cards (
      objective_id   INTEGER PRIMARY KEY,
      loop_id        INTEGER NOT NULL,
      linked_by      TEXT,
      inherited_from INTEGER,
      linked_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    );
    CREATE INDEX IF NOT EXISTS idx_loop_cards_loop ON loop_cards(loop_id);

    CREATE TABLE IF NOT EXISTS loop_bots (
      loop_id    INTEGER NOT NULL,
      bot_slug   TEXT NOT NULL,
      added_by   TEXT,
      added_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      removed_at TEXT,
      PRIMARY KEY (loop_id, bot_slug)
    );
    -- obj 902488 (audit F24): "loops this bot helps on" looks up by bot_slug.
    CREATE INDEX IF NOT EXISTS idx_loop_bots_bot ON loop_bots(bot_slug);

    CREATE TABLE IF NOT EXISTS loop_events (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      loop_id      INTEGER NOT NULL,
      at           TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      actor_type   TEXT NOT NULL CHECK (actor_type IN ('person', 'bot', 'system')),
      actor        TEXT NOT NULL,
      kind         TEXT NOT NULL,
      body         TEXT,
      objective_id INTEGER,
      decision_id  INTEGER,
      pr_url       TEXT,
      meta         TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_loop_events_loop ON loop_events(loop_id, id);
    -- obj 902488 (audit F24): find a card's loop events without a full scan.
    CREATE INDEX IF NOT EXISTS idx_loop_events_objective ON loop_events(objective_id);

    CREATE TRIGGER IF NOT EXISTS trg_loop_events_no_update BEFORE UPDATE ON loop_events
      BEGIN SELECT RAISE(ABORT, 'loop_events is append-only'); END;
    CREATE TRIGGER IF NOT EXISTS trg_loop_events_no_delete BEFORE DELETE ON loop_events
      BEGIN SELECT RAISE(ABORT, 'loop_events is append-only'); END;
  `)

  // obj 902669: the unstick path. Additive, nullable columns only (no rebuild).
  const loopCols = new Set((db.prepare('PRAGMA table_info(loops)').all() as Array<{ name: string }>).map(c => c.name))
  for (const [name, type] of [...LOOP_UNSTICK_COLUMNS, ...LOOP_COMPLETION_COLUMNS]) {
    if (!loopCols.has(name)) db.exec(`ALTER TABLE loops ADD COLUMN ${name} ${type}`)
  }

  if (tableExists(db, 'settings')) {
    const seed = db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)')
    for (const [k, v] of Object.entries(LOOP_SETTING_DEFAULTS)) seed.run(k, v)
  }
}
