/**
 * Apply the decision rules (obj 902656) to asks that are ALREADY open: the
 * one-time cleanup of the pile Operator was wading through on 2026-12-08, and the
 * same check on a decision the auto-briefing just wrote up.
 *
 * Per open decision, oldest first, with the same `planRaise` a new raise gets:
 *   merged            a near-identical OLDER question is open → withdrawn as a
 *                     duplicate of it (no option picked; the older one stays).
 *   not_a_person_call names none of the real-decision kinds → withdrawn, the
 *                     raiser's recommended option is the logged default.
 *   answered_before / remembered → withdrawn, the earlier answer stands.
 * Never touched: over the cap (a real call already in front of the person
 * stays), an ask with no briefing yet (the auto-briefing writes it first), and
 * anything a person raised. Nothing is answered as the person: every settled
 * ask is `withdrawn` with the reason, plus one card line.
 */
import type Database from 'better-sqlite3'
import type { RaisePolicyAction } from '@operationkit/shared'
import { getDecision, AUTO_DEFAULT_FLAG } from './decisions.js'
import { decisionRulesEnabled, logPolicyCardLine, noteRuleUsed, planRaise } from './decision-raise-policy.js'
import { noteDecisionsChanged } from './decision-live.js'
import { ensureSchemaMigrations, hasMigration } from '../db/table-rebuild.js'

/** The actions the cleanup applies to an existing ask. */
const CLEANUP_ACTIONS: readonly RaisePolicyAction[] = ['merged', 'not_a_person_call', 'answered_before', 'remembered']

export interface SettledAsk {
  id: number
  objective_id: number | null
  loop_id: number | null
  workspace: string
  agent_slug: string | null
  question: string
  action: RaisePolicyAction
  /** The real-decision kind the ask names (null = none: not a person call). */
  kind: string | null
  text: string
}

export interface CleanupReport {
  /** Open decisions with a briefing, before. */
  before: number
  /** Open decisions with a briefing, after (= before on a dry run minus what would go). */
  after: number
  settled: SettledAsk[]
  dryRun: boolean
}

/**
 * Settle ONE open decision by the rules, if they say it should not be in front
 * of a person. Returns what was done, or null when it stays.
 */
export function settleOpenDecisionByRules(db: Database.Database, id: number, opts: { dryRun?: boolean } = {}): SettledAsk | null {
  if (!decisionRulesEnabled(db)) return null
  const d = getDecision(db, id)
  if (!d || d.state !== 'open' || d.incomplete || d.source === 'owner' || !d.briefing.question.trim()) return null
  const plan = planRaise(db, {
    objectiveId: d.objective_id,
    loopId: d.loop_id ?? null,
    workspace: d.workspace,
    agentSlug: d.agent_slug,
    briefing: d.briefing,
  }, { excludeId: d.id, olderOnly: true })
  if (plan.action === 'raise' || !CLEANUP_ACTIONS.includes(plan.action)) return null
  const text = plan.action === 'merged'
    ? `Withdrawn as a duplicate: ${plan.text.replace(/^Not asked again: /, '')}`
    : plan.text.replace(/^Not asked/, 'Withdrawn')
  const out: SettledAsk = {
    id: d.id,
    objective_id: d.objective_id,
    loop_id: d.loop_id ?? null,
    workspace: d.workspace,
    agent_slug: d.agent_slug,
    question: d.briefing.question,
    action: plan.action,
    kind: plan.kind,
    text,
  }
  if (opts.dryRun) return out
  const res = db
    .prepare(
      "UPDATE decisions SET state = 'withdrawn', withdrawn_reason = ?, flags = ?, updated_at = datetime('now') WHERE id = ? AND state = 'open'",
    )
    .run(text.slice(0, 200), JSON.stringify([...d.flags, AUTO_DEFAULT_FLAG, `policy:${plan.action}`]), d.id)
  if (!res.changes) return null
  db.prepare("INSERT INTO decision_messages (decision_id, role, author, body, status) VALUES (?, 'system', NULL, ?, NULL)").run(d.id, text)
  if (plan.action === 'merged') {
    db.prepare("INSERT INTO decision_messages (decision_id, role, author, body, status) VALUES (?, 'system', NULL, ?, NULL)")
      .run(plan.existingId, `Decision #${d.id} asked the same question${d.objective_id != null ? ` on card #${d.objective_id}` : ''}; it was withdrawn so you only answer it once, here.`)
  }
  if (plan.action === 'remembered' && 'ruleId' in plan && plan.ruleId) noteRuleUsed(db, plan.ruleId)
  // A job that ended BY asking is not left waiting on a person once its ask is settled.
  if (d.objective_id != null && plan.action !== 'merged') {
    db.prepare("UPDATE objectives SET job_disposition = 'complete', updated_at = datetime('now') WHERE id = ? AND job_disposition = 'needs_review'").run(d.objective_id)
  }
  logPolicyCardLine(db, { objectiveId: d.objective_id, loopId: d.loop_id ?? null, workspace: d.workspace, decisionId: d.id, action: plan.action, text, agentSlug: d.agent_slug, question: d.briefing.question })
  noteDecisionsChanged(db, [d.id])
  return out
}

function openBriefedIds(db: Database.Database, workspace?: string | null): number[] {
  getDecision(db, -1)
  return (db
    .prepare(`SELECT id FROM decisions WHERE state = 'open' AND incomplete = 0${workspace ? ' AND workspace = ?' : ''} ORDER BY id`)
    .all(...(workspace ? [workspace] : [])) as { id: number }[]).map(r => r.id)
}

/** The cleanup pass over every open decision (or one workspace's). */
export function cleanupOpenDecisions(db: Database.Database, opts: { dryRun?: boolean; workspace?: string | null } = {}): CleanupReport {
  const dryRun = opts.dryRun !== false
  const ids = openBriefedIds(db, opts.workspace)
  const settled: SettledAsk[] = []
  for (const id of ids) {
    const s = settleOpenDecisionByRules(db, id, { dryRun })
    if (s) settled.push(s)
  }
  return { before: ids.length, after: ids.length - settled.length, settled, dryRun }
}

/** One line per settled ask, for a card thread or a log. */
export function cleanupSummaryLines(r: CleanupReport): string[] {
  const by = (a: RaisePolicyAction) => r.settled.filter(s => s.action === a).length
  return [
    `Open decisions with a question: ${r.before} before, ${r.after} after${r.dryRun ? ' (dry run, nothing changed)' : ''}.`,
    `Withdrawn: ${by('not_a_person_call')} not a person call (the bot's recommended default was logged on the card), ${by('merged')} duplicates of an older open question, ${by('answered_before')} already answered recently, ${by('remembered')} covered by a saved answer.`,
    ...r.settled.map(s => `- #${s.id}${s.objective_id != null ? ` (card #${s.objective_id})` : s.loop_id != null ? ` (loop L-${s.loop_id})` : ''}: ${s.question.slice(0, 120)} — ${s.text.slice(0, 200)}`),
  ]
}


/** The marker of the one-time cleanup at boot (schema_migrations). */
export const DECISION_CLEANUP_MARKER = 'decision_rules_cleanup_v1'

/**
 * The one-time cleanup of the pile, run once per install on the first host boot
 * with the rules on (marker `decision_rules_cleanup_v1`). Writes one activity
 * line with the before / after counts and what went. Never throws.
 */
export function runDecisionCleanupOnce(db: Database.Database): CleanupReport | null {
  try {
    if (!decisionRulesEnabled(db)) return null
    ensureSchemaMigrations(db)
    if (hasMigration(db, DECISION_CLEANUP_MARKER)) return null
    const report = cleanupOpenDecisions(db, { dryRun: false })
    db.prepare('INSERT OR IGNORE INTO schema_migrations (name) VALUES (?)').run(DECISION_CLEANUP_MARKER)
    const lines = cleanupSummaryLines(report)
    db.prepare(
      `INSERT INTO activity_log (project, workspace, objective_id, event_type, title, detail, metadata)
       VALUES ('operationkit', NULL, NULL, 'decision', ?, ?, ?)`,
    ).run(
      `Decision cleanup: ${report.before} open before, ${report.after} after`.slice(0, 200),
      lines.join('\n').slice(0, 8000),
      JSON.stringify({ kind: 'decision_cleanup', before: report.before, after: report.after, withdrawn: report.settled.map(s => ({ id: s.id, action: s.action })) }),
    )
    console.log(`[decisions] cleanup: ${lines[0]}`)
    return report
  } catch (err) {
    console.warn('[decisions] cleanup failed:', err instanceof Error ? err.message : String(err))
    return null
  }
}
