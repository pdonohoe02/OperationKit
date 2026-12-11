/**
 * Skill usage RECORDING (obj 902574). The writing half of services/skill-usage.ts,
 * kept free of the roster / chat-agent imports so db/index.ts can run the
 * one-time backfill at boot without an import cycle. See skill-usage.ts for the
 * whole picture. Rows carry ids only.
 */
import type Database from 'better-sqlite3'
import { initSkillUsageSchema, type SkillUsageVia } from '../db/schema/skill-usage.js'
import { runOnce } from '../db/table-rebuild.js'

/** Any timestamp the DB holds (ISO, or SQLite's `YYYY-MM-DD HH:MM:SS` UTC) → epoch ms, or null. */
export function timeMs(v: unknown): number | null {
  if (typeof v !== 'string' || !v.trim()) return null
  const s = v.trim()
  const sqlite = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d+)?$/.test(s) ? `${s.replace(' ', 'T')}Z` : s
  const ms = Date.parse(sqlite)
  return Number.isFinite(ms) ? ms : null
}

function toIso(v: unknown): string | null {
  const ms = timeMs(v)
  return ms === null ? null : new Date(ms).toISOString()
}

// ── recording ────────────────────────────────────────────────────────────────

let schemaReady = new WeakSet<Database.Database>()
export function ensureSkillUsageSchema(db: Database.Database): void {
  if (schemaReady.has(db)) return
  initSkillUsageSchema(db)
  schemaReady.add(db)
}
/** Tests that swap databases reset the lazy-init memo. */
export function _resetSkillUsageSchemaMemo(): void { schemaReady = new WeakSet() }

interface CardRef { bot: string | null; workspace: string | null }

function cardRef(db: Database.Database, objectiveId: number | null | undefined): CardRef {
  if (!objectiveId) return { bot: null, workspace: null }
  try {
    const row = db.prepare(
      "SELECT COALESCE(NULLIF(TRIM(owner_bot), ''), NULLIF(TRIM(agent_context), '')) AS bot, workspace FROM objectives WHERE id = ?",
    ).get(objectiveId) as { bot: string | null; workspace: string | null } | undefined
    return { bot: row?.bot ?? null, workspace: row?.workspace ?? null }
  } catch {
    // An old DB without owner_bot: fall back to agent_context alone.
    const row = db.prepare('SELECT agent_context AS bot, workspace FROM objectives WHERE id = ?').get(objectiveId) as CardRef | undefined
    return { bot: row?.bot ?? null, workspace: row?.workspace ?? null }
  }
}

export interface SessionSkillLoad { skill: string; at: string; via: Extract<SkillUsageVia, 'read' | 'skill_tool' | 'shell'> }

/**
 * Replace a card session's recorded loads with the ones in its transcript.
 * A load with no usable event time falls back to the session's end, marked
 * `session_end`. Old backfill rows for the session go too: exact rows win.
 * Returns how many rows were written.
 */
export function replaceSessionSkillLoads(
  db: Database.Database,
  input: { sessionId: string; objectiveId: number; loads: SessionSkillLoad[]; sessionEndedAt: string },
): number {
  ensureSkillUsageSchema(db)
  const { bot, workspace } = cardRef(db, input.objectiveId)
  const fallback = toIso(input.sessionEndedAt) ?? new Date().toISOString()
  const ins = db.prepare(`
    INSERT INTO skill_usage_events (skill, bot, workspace, objective_id, session_id, used_at, via, time_basis)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `)
  let n = 0
  db.transaction(() => {
    db.prepare("DELETE FROM skill_usage_events WHERE session_id = ? AND via IN ('read','skill_tool','shell','backfill')").run(input.sessionId)
    for (const l of input.loads) {
      if (!l.skill) continue
      const exact = toIso(l.at)
      ins.run(l.skill, bot, workspace, input.objectiveId, input.sessionId, exact ?? fallback, l.via, exact ? 'exact' : 'session_end')
      n++
    }
  })()
  return n
}

/** Record one load seen outside a card transcript (a chat bot's read_file). Never throws. */
export function recordSkillLoad(
  db: Database.Database,
  input: { skill: string; via: 'chat_read'; bot?: string | null; workspace?: string | null; objectiveId?: number | null; sessionId?: string | null; at?: Date },
): boolean {
  try {
    ensureSkillUsageSchema(db)
    db.prepare(`
      INSERT INTO skill_usage_events (skill, bot, workspace, objective_id, session_id, used_at, via, time_basis)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'exact')
    `).run(input.skill, input.bot ?? null, input.workspace || null, input.objectiveId ?? null, input.sessionId ?? null,
      (input.at ?? new Date()).toISOString(), input.via)
    return true
  } catch (err) {
    console.warn('[skill-usage] could not record a load:', err instanceof Error ? err.message : err)
    return false
  }
}

/**
 * Copy older `session_intel.skills_used` sets in, once per database. Only
 * sessions with no rows yet. `used_at` = the session END (labelled
 * `session_end`); no time is invented. Returns rows written.
 */
export function backfillSkillUsageFromSessionIntel(db: Database.Database): number {
  ensureSkillUsageSchema(db)
  let hasIntel = false
  try { hasIntel = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='session_intel'").get() } catch { /* none */ }
  if (!hasIntel) return 0
  const rows = db.prepare(`
    SELECT si.session_id, si.objective_id, si.ended_at, si.skills_used
      FROM session_intel si
     WHERE si.skills_used IS NOT NULL AND si.skills_used NOT IN ('', '[]')
       AND NOT EXISTS (SELECT 1 FROM skill_usage_events e WHERE e.session_id = si.session_id)
  `).all() as { session_id: string; objective_id: number; ended_at: string; skills_used: string }[]
  const ins = db.prepare(`
    INSERT INTO skill_usage_events (skill, bot, workspace, objective_id, session_id, used_at, via, time_basis)
    VALUES (?, ?, ?, ?, ?, ?, 'backfill', 'session_end')
  `)
  let n = 0
  for (const r of rows) {
    let skills: unknown
    try { skills = JSON.parse(r.skills_used) } catch { continue }
    if (!Array.isArray(skills)) continue
    const at = toIso(r.ended_at)
    if (!at) continue
    const { bot, workspace } = cardRef(db, r.objective_id)
    for (const s of new Set(skills.filter((x): x is string => typeof x === 'string' && !!x.trim()))) {
      ins.run(s, bot, workspace, r.objective_id, r.session_id, at)
      n++
    }
  }
  return n
}

/** Boot hook: the table, then the one-time backfill (marker `skill_usage_backfill_v1`). */
export function initSkillUsage(db: Database.Database): void {
  ensureSkillUsageSchema(db)
  runOnce(db, 'skill_usage_backfill_v1', () => {
    const n = backfillSkillUsageFromSessionIntel(db)
    if (n) console.log(`[skill-usage] backfilled ${n} load(s) from session_intel.skills_used (time = session end)`)
  })
}
