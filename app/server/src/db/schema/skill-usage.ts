/**
 * `skill_usage_events` — one row per time a skill was loaded or used (obj 902574).
 *
 * Before this table the only signals were a per-session SET of slugs
 * (`session_intel.skills_used`, no time per load) and lifetime counters in
 * `skills/registry.json`. Neither could say "used 3 times this week, last on
 * Tuesday, by these bots", so nobody could tell which skills were ignored.
 *
 * What a row holds is IDs ONLY: the skill slug, the bot, the workspace, the card
 * id, the session id, when, and how the load was seen (`via`). Never the skill's
 * text, the prompt, a command line or anything a client wrote.
 *
 * `via`:
 *   read        a card worker's Read of `skills/<slug>/SKILL.md` (transcript event time)
 *   skill_tool  a card worker's Skill tool call (transcript event time)
 *   shell       a card worker's shell read (`cat`/`head`/…) of a SKILL.md (transcript event time)
 *   chat_read   a chat bot's read_file of a SKILL.md in its knowledge folders (time of the call)
 *   backfill    copied once from an older `session_intel.skills_used` row
 *
 * `time_basis` says how good `used_at` is:
 *   exact        the moment of the load
 *   session_end  only known to fall inside a session; `used_at` is that session's
 *                END (a backfilled row). Never presented as the load time.
 *
 * Additive only: CREATE TABLE / INDEX IF NOT EXISTS. Idempotent; called from
 * initDb() and lazily by services/skill-usage.ts.
 */
import type Database from 'better-sqlite3'

export const SKILL_USAGE_VIA = ['read', 'skill_tool', 'shell', 'chat_read', 'backfill'] as const
export type SkillUsageVia = (typeof SKILL_USAGE_VIA)[number]

export const SKILL_USAGE_TIME_BASIS = ['exact', 'session_end'] as const
export type SkillUsageTimeBasis = (typeof SKILL_USAGE_TIME_BASIS)[number]

const inList = (xs: readonly string[]) => xs.map((x) => `'${x}'`).join(', ')

export function initSkillUsageSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS skill_usage_events (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      skill         TEXT NOT NULL,
      bot           TEXT,
      workspace     TEXT,
      objective_id  INTEGER,
      session_id    TEXT,
      used_at       TEXT NOT NULL,
      via           TEXT NOT NULL CHECK(via IN (${inList(SKILL_USAGE_VIA)})),
      time_basis    TEXT NOT NULL DEFAULT 'exact' CHECK(time_basis IN (${inList(SKILL_USAGE_TIME_BASIS)})),
      created_at    TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `)
  db.exec('CREATE INDEX IF NOT EXISTS idx_skill_usage_skill_time ON skill_usage_events(skill, used_at)')
  db.exec('CREATE INDEX IF NOT EXISTS idx_skill_usage_used_at ON skill_usage_events(used_at)')
  db.exec('CREATE INDEX IF NOT EXISTS idx_skill_usage_session ON skill_usage_events(session_id) WHERE session_id IS NOT NULL')
  db.exec('CREATE INDEX IF NOT EXISTS idx_skill_usage_objective ON skill_usage_events(objective_id) WHERE objective_id IS NOT NULL')
}
