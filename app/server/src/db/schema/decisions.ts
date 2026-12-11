/**
 * Decision briefings + their Q&A threads (obj 901059).
 *
 * `decisions` is the queryable learning log: every decision a bot or worker
 * raised, with its briefing (context / question / options with pros and cons /
 * recommendation), the choice the person made, and what that choice actually
 * did to the card (`outcome` + the one-line `outcome_text` they were shown).
 *
 * `decision_messages` is the per-decision Q&A thread: the person's questions
 * and the raising bot's answers. Recent human questions are fed back into the
 * briefing prompts so future briefings answer them up front.
 *
 * Loops (obj 902219, docs/design/LOOPS.md §7): a decision may be about a LOOP
 * as a whole, with no card. `objective_id` is therefore nullable, `loop_id` is
 * new, and `CHECK (objective_id IS NOT NULL OR loop_id IS NOT NULL)` keeps every
 * row attached to something. A decision on a card that is in a loop carries
 * both (the server fills `loop_id` at raise time). SQLite cannot drop a NOT NULL
 * in place, so an older table is rebuilt ONCE (`rebuildDecisionsForLoops`,
 * the objectives-rebuild pattern): every row and column copied, indexes and the
 * `decision_changes` triggers (obj 902190) re-created, `decision_messages`
 * (FK ON DELETE CASCADE) left untouched because foreign keys are off for the copy.
 */
import type Database from 'better-sqlite3'
import { initDecisionChangesSchema } from './decision-changes.js'
import { initDecisionRulesSchema } from './decision-rules.js'

export function initDecisionSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS decisions (
      id               INTEGER PRIMARY KEY AUTOINCREMENT,
      objective_id     INTEGER,
      loop_id          INTEGER,
      workspace        TEXT    NOT NULL DEFAULT '',
      agent_slug       TEXT,
      source           TEXT    NOT NULL CHECK (source IN ('worker', 'bot', 'job_disposition', 'owner')),
      state            TEXT    NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'decided', 'withdrawn')),
      incomplete       INTEGER NOT NULL DEFAULT 0,
      flags            TEXT,
      context          TEXT    NOT NULL DEFAULT '',
      question         TEXT    NOT NULL DEFAULT '',
      options          TEXT    NOT NULL DEFAULT '[]',
      recommended      TEXT,
      recommended_why  TEXT,
      raw_note         TEXT,
      chosen           TEXT,
      decided_by       TEXT,
      decided_at       TEXT,
      decision_note    TEXT,
      outcome          TEXT,
      outcome_text     TEXT,
      withdrawn_reason TEXT,
      created_at       TEXT    NOT NULL DEFAULT (datetime('now')),
      updated_at       TEXT    NOT NULL DEFAULT (datetime('now')),
      CHECK (objective_id IS NOT NULL OR loop_id IS NOT NULL)
    );

    CREATE TABLE IF NOT EXISTS decision_messages (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      decision_id  INTEGER NOT NULL REFERENCES decisions(id) ON DELETE CASCADE,
      role         TEXT    NOT NULL CHECK (role IN ('human', 'bot', 'system')),
      author       TEXT,
      body         TEXT    NOT NULL,
      status       TEXT    CHECK (status IS NULL OR status IN ('pending', 'answered', 'failed')),
      in_reply_to  INTEGER,
      created_at   TEXT    NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_decision_messages_decision ON decision_messages(decision_id, id);
  `)
  // obj 901151 — an answer on a finished bot card is DELIVERED to the bot that
  // owns it (its chat + its next session) instead of dead-ending in "Reopen and
  // apply". Additive columns: who it went to, and when a session picked it up.
  const cols = new Set((db.prepare('PRAGMA table_info(decisions)').all() as { name: string }[]).map(c => c.name))
  const add = (name: string, type: string) => {
    if (!cols.has(name)) db.exec(`ALTER TABLE decisions ADD COLUMN ${name} ${type}`)
  }
  add('delivered_to', 'TEXT')
  add('delivered_user_id', 'INTEGER')
  add('delivered_at', 'TEXT')
  add('delivered_consumed_at', 'TEXT')
  add('delivered_consumed_by', 'INTEGER')
  // A session that RENDERED a delivered answer into its prompt claims it; the
  // claim becomes `delivered_consumed_*` only once that session really started
  // (a failed spawn's claim is released or lapses, so the answer is not lost).
  add('delivered_claimed_by', 'INTEGER')
  add('delivered_claimed_at', 'TEXT')
  // obj 902688: optional required-secret metadata supplied when raising the
  // decision ({name, label, instructions, scope, kind, fields, saved_at?, tail?, saved_scope?}).
  // Never holds a secret value.
  add('secret_request', 'TEXT')
  // obj 902219: an older table (objective_id NOT NULL, no loop_id) is rebuilt once.
  if (decisionsNeedLoopRebuild(db)) rebuildDecisionsForLoops(db)
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_decisions_objective ON decisions(objective_id, state);
    CREATE INDEX IF NOT EXISTS idx_decisions_workspace ON decisions(workspace, created_at);
    CREATE INDEX IF NOT EXISTS idx_decisions_delivered ON decisions(delivered_to, delivered_consumed_at);
  `)
  if (decisionColumns(db).has('loop_id')) db.exec('CREATE INDEX IF NOT EXISTS idx_decisions_loop ON decisions(loop_id, state)')
  // obj 902190 — an append-only change feed for the event log (triggers on this table).
  initDecisionChangesSchema(db)
  // obj 902656 — saved answers ("apply this to similar ones").
  initDecisionRulesSchema(db)
}

interface ColumnInfo {
  name: string
  type: string
  notnull: number
  dflt_value: string | null
}

function decisionColumns(db: Database.Database): Set<string> {
  return new Set((db.prepare('PRAGMA table_info(decisions)').all() as { name: string }[]).map(c => c.name))
}

/** True for a table from before loops: `objective_id` NOT NULL, or no `loop_id`. */
export function decisionsNeedLoopRebuild(db: Database.Database): boolean {
  const cols = db.prepare('PRAGMA table_info(decisions)').all() as ColumnInfo[]
  if (!cols.length) return false
  const obj = cols.find(c => c.name === 'objective_id')
  return !cols.some(c => c.name === 'loop_id') || !!obj?.notnull
}

/**
 * The loops shape of `decisions`. Every column the table has ever had is
 * named here so its CHECK (source, state) survives the copy; PRAGMA
 * table_info would drop column CHECKs. A column this list does not know (a
 * later additive column) is carried over from PRAGMA as-is.
 */
const LOOP_SHAPE: ReadonlyArray<[string, string]> = [
  ['id', 'id INTEGER PRIMARY KEY AUTOINCREMENT'],
  ['objective_id', 'objective_id INTEGER'],
  ['loop_id', 'loop_id INTEGER'],
  ['workspace', "workspace TEXT NOT NULL DEFAULT ''"],
  ['agent_slug', 'agent_slug TEXT'],
  ['source', "source TEXT NOT NULL CHECK (source IN ('worker', 'bot', 'job_disposition', 'owner'))"],
  ['state', "state TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'decided', 'withdrawn'))"],
  ['incomplete', 'incomplete INTEGER NOT NULL DEFAULT 0'],
  ['flags', 'flags TEXT'],
  ['context', "context TEXT NOT NULL DEFAULT ''"],
  ['question', "question TEXT NOT NULL DEFAULT ''"],
  ['options', "options TEXT NOT NULL DEFAULT '[]'"],
  ['recommended', 'recommended TEXT'],
  ['recommended_why', 'recommended_why TEXT'],
  ['raw_note', 'raw_note TEXT'],
  ['chosen', 'chosen TEXT'],
  ['decided_by', 'decided_by TEXT'],
  ['decided_at', 'decided_at TEXT'],
  ['decision_note', 'decision_note TEXT'],
  ['outcome', 'outcome TEXT'],
  ['outcome_text', 'outcome_text TEXT'],
  ['withdrawn_reason', 'withdrawn_reason TEXT'],
  ['created_at', "created_at TEXT NOT NULL DEFAULT (datetime('now'))"],
  ['updated_at', "updated_at TEXT NOT NULL DEFAULT (datetime('now'))"],
  ['delivered_to', 'delivered_to TEXT'],
  ['delivered_user_id', 'delivered_user_id INTEGER'],
  ['delivered_at', 'delivered_at TEXT'],
  ['delivered_consumed_at', 'delivered_consumed_at TEXT'],
  ['delivered_consumed_by', 'delivered_consumed_by INTEGER'],
  ['delivered_claimed_by', 'delivered_claimed_by INTEGER'],
  ['delivered_claimed_at', 'delivered_claimed_at TEXT'],
  ['secret_request', 'secret_request TEXT'],
]

function passThroughDef(c: ColumnInfo): string {
  let dflt = ''
  if (c.dflt_value !== null) {
    const v = String(c.dflt_value)
    const literal = /^'.*'$/.test(v) || /^-?\d+(\.\d+)?$/.test(v) || /^(NULL|CURRENT_TIMESTAMP|CURRENT_DATE|CURRENT_TIME)$/i.test(v)
    dflt = literal ? ` DEFAULT ${v}` : ` DEFAULT (${v})`
  }
  return `${c.name} ${c.type}${c.notnull ? ' NOT NULL' : ''}${dflt}`
}

/**
 * Rebuild `decisions` into the loops shape, keeping every row, id and column.
 * Returns false (and changes nothing) when it cannot run safely: foreign keys
 * are on and a transaction is already open, so they cannot be switched off and
 * the DROP would cascade into `decision_messages`. initDb runs it at boot,
 * outside any transaction.
 */
export function rebuildDecisionsForLoops(db: Database.Database): boolean {
  const fkOn = Number(db.pragma('foreign_keys', { simple: true })) === 1
  if (fkOn && db.inTransaction) {
    console.warn('[decisions] loop rebuild skipped: called inside a transaction with foreign keys on; it runs at the next boot')
    return false
  }
  const existing = db.prepare('PRAGMA table_info(decisions)').all() as ColumnInfo[]
  const known = new Set(LOOP_SHAPE.map(([n]) => n))
  const defs = [
    ...LOOP_SHAPE.map(([, def]) => def),
    ...existing.filter(c => !known.has(c.name)).map(passThroughDef),
  ]
  const have = new Set(existing.map(c => c.name))
  const copy = [...LOOP_SHAPE.map(([n]) => n), ...existing.filter(c => !known.has(c.name)).map(c => c.name)].filter(n => have.has(n))
  // Indexes and triggers go with the DROP. Capture them first; the
  // decision_changes triggers are re-created by initDecisionChangesSchema (with
  // the loop_id snapshot), anything else verbatim.
  const indexes = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'decisions' AND sql IS NOT NULL")
    .all() as { sql: string }[]
  const triggers = db
    .prepare("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'decisions' AND sql IS NOT NULL")
    .all() as { name: string; sql: string }[]
  if (fkOn) db.pragma('foreign_keys = OFF')
  try {
    db.transaction(() => {
      db.exec('DROP TABLE IF EXISTS decisions_loop_rebuild')
      db.exec(`CREATE TABLE decisions_loop_rebuild (\n  ${defs.join(',\n  ')},\n  CHECK (objective_id IS NOT NULL OR loop_id IS NOT NULL)\n)`)
      db.exec(`INSERT INTO decisions_loop_rebuild (${copy.join(', ')}) SELECT ${copy.join(', ')} FROM decisions`)
      db.exec('DROP TABLE decisions')
      db.exec('ALTER TABLE decisions_loop_rebuild RENAME TO decisions')
      for (const i of indexes) db.exec(i.sql.replace(/^CREATE (UNIQUE )?INDEX (IF NOT EXISTS )?/i, (_m, u) => `CREATE ${u || ''}INDEX IF NOT EXISTS `))
      for (const t of triggers) {
        if (t.name.startsWith('trg_decision_changes_')) continue
        db.exec(t.sql)
      }
      const broken = db.prepare('PRAGMA foreign_key_check(decision_messages)').all()
      if (broken.length) throw new Error(`decisions rebuild left ${broken.length} decision_messages rows without a decision`)
    })()
  } finally {
    if (fkOn) db.pragma('foreign_keys = ON')
  }
  // The decision_changes triggers (obj 902190) went with the old table.
  initDecisionChangesSchema(db)
  return true
}
