/**
 * Skill usage telemetry (obj 902574): which skills get used, which get ignored,
 * and how cards that used a skill compare on time and cost.
 *
 * RECORDING. One `skill_usage_events` row per load (db/schema/skill-usage.ts):
 *   - card workers: when a session's transcript is extracted
 *     (session-intel-pipeline.ts), every Read / Skill tool call / shell read of a
 *     `skills/<slug>/SKILL.md` becomes a row with the transcript event's own
 *     time (`replaceSessionSkillLoads`). A follow-up appends to the same
 *     transcript and re-extracts it, so the rows for a session are REPLACED,
 *     never added twice.
 *   - chat bots: a read_file of a SKILL.md in the bot's knowledge folders
 *     (agent-chat/kb-tools.ts → `recordSkillLoad`).
 *   - history: once per database, older `session_intel.skills_used` sets are
 *     copied as `via='backfill'`, `time_basis='session_end'` rows whose time is
 *     the session's END (the only time known). They are labelled, never shown
 *     as the load time, and replaced by exact rows if that session is ever
 *     extracted again.
 * Rows carry ids only (skill slug, bot, workspace, card id, session id, time).
 *
 * The bot on a card row is the bot the card ran as: `owner_bot` when set,
 * else `agent_context` (the agent file, e.g. `general`). A chat row's bot is
 * the chat bot's slug.
 *
 * READING. Three read-only views, all served by GET routes in admin-jobs.ts:
 *   - `buildSkillUsageReport`  per skill: uses in 7 / 30 days, cards, bots,
 *     last used, and the never-used / not-used-in-30-days flags.
 *   - `buildSkillComparison`   cards that used a skill vs SIMILAR cards that did
 *     not (same workspace AND same card type): median time to first review,
 *     median time to merge, median cost per card. Correlation, not proof.
 *   - `buildIgnoredSkillsList` the weekly list for whoever owns the skill
 *     inventory. It is a LIST: nothing in this file deletes, moves, disables
 *     or edits a skill (skill-usage.test.ts holds that rule).
 */
import type Database from 'better-sqlite3'
import { buildSkillRoster } from './agent-roster.js'
import { readRegistryStats } from './skill-graph.js'
import { ensureSkillUsageSchema as ensure, timeMs } from './skill-usage-record.js'
import { tableExists } from '../lib/sqlite-util.js'

export {
  replaceSessionSkillLoads, recordSkillLoad, backfillSkillUsageFromSessionIntel, initSkillUsage, timeMs,
  type SessionSkillLoad,
} from './skill-usage-record.js'

const DAY_MS = 24 * 60 * 60 * 1000

export const COMPARISON_LABEL =
  'Correlation, not proof. Cards that used a skill can differ from the others in size, difficulty or who filed them, so a gap here does not show the skill caused it.'
export const SIMILAR_CARDS_RULE =
  'Similar cards = cards in the same workspace AND of the same card type (task, bug, feature, …) that ran in the same window but never loaded this skill.'
export const IGNORED_LIST_NOTE =
  'This is a list only. Nothing is deleted, moved or switched off automatically; the skill owner decides what to do with each one.'

// ── time helpers ─────────────────────────────────────────────────────────────

export function median(xs: number[]): number | null {
  if (!xs.length) return null
  const s = [...xs].sort((a, b) => a - b)
  const mid = Math.floor(s.length / 2)
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2
}

/** Monday 00:00 UTC of the week holding `now`, as YYYY-MM-DD. */
export function weekOf(now: Date): string {
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()))
  const back = (d.getUTCDay() + 6) % 7
  d.setUTCDate(d.getUTCDate() - back)
  return d.toISOString().slice(0, 10)
}

// ── inventory ────────────────────────────────────────────────────────────────

export interface InventorySkill { skill: string; description: string }

/** Every skill this install knows: skill folders on disk + registry.json rows. */
export function skillInventory(): InventorySkill[] {
  const out = new Map<string, InventorySkill>()
  try {
    for (const s of buildSkillRoster()) out.set(s.dirname, { skill: s.dirname, description: s.description || '' })
  } catch { /* no skills dir */ }
  for (const [slug, stats] of Object.entries(readRegistryStats())) {
    if (!out.has(slug)) out.set(slug, { skill: slug, description: typeof stats?.description === 'string' ? stats.description : '' })
  }
  return [...out.values()].sort((a, b) => a.skill.localeCompare(b.skill))
}

// ── usage report ─────────────────────────────────────────────────────────────

export interface SkillBotUse { bot: string; uses_30d: number; uses_total: number }

export interface SkillUsageRow {
  skill: string
  description: string
  /** A SKILL.md for it exists on this install now. False = seen in history, file gone. */
  in_inventory: boolean
  uses_7d: number
  uses_30d: number
  uses_total: number
  cards_30d: number
  bots: SkillBotUse[]
  last_used: string | null
  /** `session_end` when the latest row only knows the session's end (backfill). */
  last_used_basis: 'exact' | 'session_end' | null
  never_used: boolean
  unused_30d: boolean
}

export interface SkillUsageReport {
  generated_at: string
  workspace: string | null
  windows: { days_7_from: string; days_30_from: string }
  /** Recorded rows, by how they were seen (`backfill` = older sessions, time = session end). */
  sources: Record<string, number>
  skills: SkillUsageRow[]
  totals: { skills: number; used_30d: number; never_used: number; unused_30d: number }
}

export interface ReportOptions {
  now?: Date
  workspace?: string | null
  inventory?: InventorySkill[]
}

export function buildSkillUsageReport(db: Database.Database, opts: ReportOptions = {}): SkillUsageReport {
  ensure(db)
  const now = opts.now ?? new Date()
  const from7 = new Date(now.getTime() - 7 * DAY_MS).toISOString()
  const from30 = new Date(now.getTime() - 30 * DAY_MS).toISOString()
  const ws = opts.workspace?.trim() || null
  const where = ws ? 'WHERE workspace = ?' : ''
  const args = ws ? [ws] : []

  const per = db.prepare(`
    SELECT skill,
           COUNT(*) AS total,
           SUM(CASE WHEN used_at >= ? THEN 1 ELSE 0 END) AS d7,
           SUM(CASE WHEN used_at >= ? THEN 1 ELSE 0 END) AS d30,
           COUNT(DISTINCT CASE WHEN used_at >= ? THEN objective_id END) AS cards30,
           MAX(used_at) AS last_used
      FROM skill_usage_events ${where}
     GROUP BY skill
  `).all(from7, from30, from30, ...args) as { skill: string; total: number; d7: number; d30: number; cards30: number; last_used: string }[]

  const lastBasis = new Map<string, 'exact' | 'session_end'>()
  for (const r of db.prepare(`
    SELECT e.skill, e.time_basis FROM skill_usage_events e
      JOIN (SELECT skill, MAX(used_at) AS m FROM skill_usage_events ${where} GROUP BY skill) x
        ON x.skill = e.skill AND x.m = e.used_at
     ${ws ? 'WHERE e.workspace = ?' : ''}
  `).all(...args, ...args) as { skill: string; time_basis: 'exact' | 'session_end' }[]) {
    // Two rows at the same instant: an exact one wins.
    if (lastBasis.get(r.skill) !== 'exact') lastBasis.set(r.skill, r.time_basis)
  }

  const botRows = db.prepare(`
    SELECT skill, bot, COUNT(*) AS total, SUM(CASE WHEN used_at >= ? THEN 1 ELSE 0 END) AS d30
      FROM skill_usage_events
     WHERE bot IS NOT NULL AND bot != '' ${ws ? 'AND workspace = ?' : ''}
     GROUP BY skill, bot
  `).all(from30, ...args) as { skill: string; bot: string; total: number; d30: number }[]
  const bots = new Map<string, SkillBotUse[]>()
  for (const b of botRows) {
    const list = bots.get(b.skill) ?? []
    list.push({ bot: b.bot, uses_30d: Number(b.d30) || 0, uses_total: Number(b.total) || 0 })
    bots.set(b.skill, list)
  }
  for (const list of bots.values()) list.sort((a, b) => b.uses_30d - a.uses_30d || b.uses_total - a.uses_total || a.bot.localeCompare(b.bot))

  const inventory = opts.inventory ?? skillInventory()
  const inInv = new Map(inventory.map(s => [s.skill, s]))
  const seen = new Map(per.map(p => [p.skill, p]))
  const slugs = new Set<string>([...inInv.keys(), ...seen.keys()])

  const skills: SkillUsageRow[] = [...slugs].map((skill) => {
    const p = seen.get(skill)
    const total = Number(p?.total) || 0
    const d30 = Number(p?.d30) || 0
    return {
      skill,
      description: inInv.get(skill)?.description ?? '',
      in_inventory: inInv.has(skill),
      uses_7d: Number(p?.d7) || 0,
      uses_30d: d30,
      uses_total: total,
      cards_30d: Number(p?.cards30) || 0,
      bots: bots.get(skill) ?? [],
      last_used: p?.last_used ?? null,
      last_used_basis: p ? (lastBasis.get(skill) ?? 'exact') : null,
      never_used: total === 0,
      unused_30d: total > 0 && d30 === 0,
    }
  })
  // Most used first; ignored skills sink to the bottom, alphabetical.
  skills.sort((a, b) => b.uses_30d - a.uses_30d || b.uses_total - a.uses_total || a.skill.localeCompare(b.skill))

  const sources: Record<string, number> = {}
  for (const r of db.prepare(`SELECT via, COUNT(*) AS n FROM skill_usage_events ${where} GROUP BY via`).all(...args) as { via: string; n: number }[]) {
    sources[r.via] = Number(r.n) || 0
  }

  return {
    generated_at: now.toISOString(),
    workspace: ws,
    windows: { days_7_from: from7, days_30_from: from30 },
    sources,
    skills,
    totals: {
      skills: skills.length,
      used_30d: skills.filter(s => s.uses_30d > 0).length,
      never_used: skills.filter(s => s.never_used).length,
      unused_30d: skills.filter(s => s.unused_30d).length,
    },
  }
}

// ── weekly ignored list ──────────────────────────────────────────────────────

export interface IgnoredSkill {
  skill: string
  description: string
  reason: 'never_used' | 'unused_30d'
  last_used: string | null
  last_used_basis: 'exact' | 'session_end' | null
  /** Bots that used it before it went quiet. */
  bots: string[]
}

export interface IgnoredSkillsList {
  week_of: string
  generated_at: string
  workspace: string | null
  note: string
  never_used: IgnoredSkill[]
  unused_30d: IgnoredSkill[]
  /** The same list as plain markdown, to paste into a note or a card. */
  markdown: string
}

/**
 * The weekly list of skills nobody loaded. Only skills that still have a file
 * on this install are listed (a skill whose file is gone has nothing to act on).
 * Read-only by design: see IGNORED_LIST_NOTE.
 */
export function buildIgnoredSkillsList(db: Database.Database, opts: ReportOptions = {}): IgnoredSkillsList {
  const report = buildSkillUsageReport(db, opts)
  const now = opts.now ?? new Date()
  const pick = (reason: IgnoredSkill['reason']) => report.skills
    .filter(s => s.in_inventory && s[reason])
    .map((s): IgnoredSkill => ({
      skill: s.skill, description: s.description, reason,
      last_used: s.last_used, last_used_basis: s.last_used_basis, bots: s.bots.map(b => b.bot),
    }))
    .sort((a, b) => a.skill.localeCompare(b.skill))
  const never = pick('never_used')
  const quiet = pick('unused_30d')
  const week = weekOf(now)
  const lines = [
    `# Ignored skills — week of ${week}${report.workspace ? ` (${report.workspace})` : ''}`,
    '',
    IGNORED_LIST_NOTE,
    '',
    `## Never used (${never.length})`,
    ...(never.length ? never.map(s => `- ${s.skill}`) : ['- none']),
    '',
    `## Not used in the last 30 days (${quiet.length})`,
    ...(quiet.length
      ? quiet.map(s => `- ${s.skill} — last used ${s.last_used?.slice(0, 10) ?? 'unknown'}${s.last_used_basis === 'session_end' ? ' (session end, older record)' : ''}${s.bots.length ? ` by ${s.bots.join(', ')}` : ''}`)
      : ['- none']),
    '',
  ]
  return {
    week_of: week,
    generated_at: report.generated_at,
    workspace: report.workspace,
    note: IGNORED_LIST_NOTE,
    never_used: never,
    unused_30d: quiet,
    markdown: lines.join('\n'),
  }
}

// ── cycle-time and cost comparison ───────────────────────────────────────────

export interface CohortStats {
  cards: number
  /** Cards that reached a first review / a merged PR (the medians use only these). */
  reviewed: number
  merged: number
  median_hours_to_review: number | null
  median_hours_to_merge: number | null
  median_cost_usd: number | null
}

export interface SkillComparisonRow {
  skill: string
  with_skill: CohortStats
  similar_without: CohortStats
  /** Both groups have at least `min_cards` cards. Below that the numbers are shown but flagged. */
  enough_data: boolean
}

export interface SkillComparison {
  generated_at: string
  workspace: string | null
  window_days: number
  min_cards: number
  label: string
  similar_rule: string
  measures: Record<'hours_to_review' | 'hours_to_merge' | 'cost_usd', string>
  skills: SkillComparisonRow[]
}

interface CardFacts {
  id: number
  group: string
  started: number
  review: number | null
  merged: number | null
  cost: number
  skills: Set<string>
}

function stats(cards: CardFacts[]): CohortStats {
  const toReview: number[] = []
  const toMerge: number[] = []
  for (const c of cards) {
    if (c.review !== null && c.review >= c.started) toReview.push((c.review - c.started) / 3_600_000)
    if (c.merged !== null && c.merged >= c.started) toMerge.push((c.merged - c.started) / 3_600_000)
  }
  const round = (n: number | null, d: number) => (n === null ? null : Math.round(n * 10 ** d) / 10 ** d)
  return {
    cards: cards.length,
    reviewed: toReview.length,
    merged: toMerge.length,
    median_hours_to_review: round(median(toReview), 1),
    median_hours_to_merge: round(median(toMerge), 1),
    median_cost_usd: round(median(cards.map(c => c.cost)), 2),
  }
}

/**
 * Cards with a worker session that STARTED in the last `windowDays` days, with
 * their first start, first review, first merge, cost (ALL their sessions) and skills.
 */
function loadCardFacts(db: Database.Database, sinceIso: string, ws: string | null): CardFacts[] {
  const rows = db.prepare(`
    SELECT o.id, o.workspace, o.type, MIN(si.started_at) AS started, SUM(si.total_cost_usd) AS cost
      FROM session_intel si
      JOIN objectives o ON o.id = si.objective_id
     WHERE si.objective_id IN (SELECT objective_id FROM session_intel WHERE started_at >= ?)
       ${ws ? 'AND o.workspace = ?' : ''}
     GROUP BY o.id
  `).all(sinceIso, ...(ws ? [ws] : [])) as { id: number; workspace: string | null; type: string | null; started: string; cost: number | null }[]
  if (!rows.length) return []

  const firstReview = new Map<number, number>()
  if (tableExists(db, 'objective_reviews')) {
    for (const r of db.prepare('SELECT objective_id, MIN(created_at) AS t FROM objective_reviews GROUP BY objective_id').all() as { objective_id: number; t: string }[]) {
      const ms = timeMs(r.t)
      if (ms !== null) firstReview.set(r.objective_id, ms)
    }
  }
  const firstMerge = new Map<number, number>()
  const noteMerge = (id: number, t: unknown) => {
    const ms = timeMs(t)
    if (ms === null) return
    const cur = firstMerge.get(id)
    if (cur === undefined || ms < cur) firstMerge.set(id, ms)
  }
  if (tableExists(db, 'changelog_entries')) {
    for (const r of db.prepare('SELECT objective_id, MIN(merged_at) AS t FROM changelog_entries WHERE objective_id IS NOT NULL GROUP BY objective_id').all() as { objective_id: number; t: string }[]) noteMerge(r.objective_id, r.t)
  }
  if (tableExists(db, 'objective_prs') && tableExists(db, 'pr_terminal_states')) {
    for (const r of db.prepare(`
      SELECT p.objective_id, MIN(t.merged_at) AS t
        FROM objective_prs p JOIN pr_terminal_states t ON t.repo = p.repo AND t.pr_number = p.pr_number
       WHERE t.state = 'merged' AND t.merged_at IS NOT NULL
       GROUP BY p.objective_id
    `).all() as { objective_id: number; t: string }[]) noteMerge(r.objective_id, r.t)
  }
  const skillsByCard = new Map<number, Set<string>>()
  for (const r of db.prepare('SELECT DISTINCT objective_id, skill FROM skill_usage_events WHERE objective_id IS NOT NULL').all() as { objective_id: number; skill: string }[]) {
    const s = skillsByCard.get(r.objective_id) ?? new Set<string>()
    s.add(r.skill)
    skillsByCard.set(r.objective_id, s)
  }

  const out: CardFacts[] = []
  for (const r of rows) {
    const started = timeMs(r.started)
    if (started === null) continue
    out.push({
      id: r.id,
      group: `${r.workspace ?? ''}\u0000${r.type ?? 'task'}`,
      started,
      review: firstReview.get(r.id) ?? null,
      merged: firstMerge.get(r.id) ?? null,
      cost: Number(r.cost) || 0,
      skills: skillsByCard.get(r.id) ?? new Set(),
    })
  }
  return out
}

export function buildSkillComparison(
  db: Database.Database,
  opts: { now?: Date; workspace?: string | null; windowDays?: number; minCards?: number } = {},
): SkillComparison {
  ensure(db)
  const now = opts.now ?? new Date()
  const windowDays = Math.min(365, Math.max(7, Math.floor(opts.windowDays ?? 90)))
  const minCards = Math.max(1, Math.floor(opts.minCards ?? 5))
  const ws = opts.workspace?.trim() || null
  const since = new Date(now.getTime() - windowDays * DAY_MS).toISOString()
  const cards = tableExists(db, 'session_intel') ? loadCardFacts(db, since, ws) : []

  const skillSlugs = new Set<string>()
  for (const c of cards) for (const s of c.skills) skillSlugs.add(s)

  const rows: SkillComparisonRow[] = []
  for (const skill of skillSlugs) {
    const withSkill = cards.filter(c => c.skills.has(skill))
    const groups = new Set(withSkill.map(c => c.group))
    const without = cards.filter(c => !c.skills.has(skill) && groups.has(c.group))
    rows.push({
      skill,
      with_skill: stats(withSkill),
      similar_without: stats(without),
      enough_data: withSkill.length >= minCards && without.length >= minCards,
    })
  }
  rows.sort((a, b) => Number(b.enough_data) - Number(a.enough_data) || b.with_skill.cards - a.with_skill.cards || a.skill.localeCompare(b.skill))

  return {
    generated_at: now.toISOString(),
    workspace: ws,
    window_days: windowDays,
    min_cards: minCards,
    label: COMPARISON_LABEL,
    similar_rule: SIMILAR_CARDS_RULE,
    measures: {
      hours_to_review: 'Hours from the card’s first run to its first AI review.',
      hours_to_merge: 'Hours from the card’s first run to its first merged pull request.',
      cost_usd: 'Total recorded session cost of the card (all its sessions), in US dollars.',
    },
    skills: rows,
  }
}
