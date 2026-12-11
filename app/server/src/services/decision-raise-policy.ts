/**
 * The gate on raising a decision (obj 902656). Every raise with a full briefing
 * goes through `planRaise` (called by `raiseDecision`), so the rule holds for
 * workers (POST /api/decisions), job dispositions, chat bots (`raise_decision`)
 * and any later door, not only in prompt words.
 *
 * Order (the rules themselves are in shared/decision-rules.ts):
 *   merged → remembered → answered_before → not_a_person_call → over_cap → raise
 *
 * A raise that is not asked is STORED, withdrawn, with the reason and the
 * default the worker takes ("I went with B because …"), plus one card line in
 * activity_log, so nothing disappears. It is never recorded as `decided`: the
 * person did not answer it.
 *
 * Switch: on by default. `settings.decision_rules_enabled='0'` turns it off;
 * env `CC_DECISION_RULES_ENABLED` (0|1) wins.
 */
import type Database from 'better-sqlite3'
import {
  ANSWERED_RECENTLY_DAYS,
  DECISION_CAP_PER_BOT,
  DECISION_RULE_LIMITS,
  DENY_CHOICE,
  RAISE_POLICY_TEXT,
  askableKind,
  rememberByDefault,
  chosenLabel,
  decisionRuleLine,
  isSameQuestion,
  questionSimilarity,
  type DecisionBriefing,
  type DecisionRuleView,
  type DecisionView,
  type RaisePolicyAction,
  type RealDecisionKind,
} from '@operationkit/shared'
import { readSetting } from '../lib/settings.js'
import { initDecisionRulesSchema } from '../db/schema/decision-rules.js'
import { isDiskSpaceAsk, openHostDiskDecisionIn } from '../lib/disk-space-ask.js'

/** Kinds where an earlier answer is never reused without a saved rule (a new spend is a new ask). */
const NO_IMPLICIT_REUSE: readonly RealDecisionKind[] = ['money', 'legal', 'destructive', 'deploy']

/** Same card / loop: a looser match still counts as the same ask. */
const SAME_TARGET_THRESHOLD = 0.5

export function decisionRulesEnabled(db: Database.Database): boolean {
  const env = process.env.CC_DECISION_RULES_ENABLED
  if (env === '0') return false
  if (env === '1') return true
  try {
    return readSetting(db, 'decision_rules_enabled') !== '0'
  } catch {
    return true
  }
}

export interface RaisePlanInput {
  objectiveId: number | null
  loopId: number | null
  workspace: string
  agentSlug: string | null
  briefing: DecisionBriefing
  /** The raise carries an inline secret form (obj 902688): always a sign-in call. */
  secretRequest?: boolean
}

export type RaisePlan =
  | { action: 'raise'; kind: RealDecisionKind }
  | { action: 'merged'; existingId: number; kind: RealDecisionKind | null; text: string }
  | {
      action: Exclude<RaisePolicyAction, 'merged'>
      kind: RealDecisionKind | null
      /** The option key the worker goes with, when there is one. */
      chosen: string | null
      /** One line for the card and the worker: what was done instead of asking. */
      text: string
      ruleId?: number
      previousId?: number
    }

interface OpenRow {
  id: number
  objective_id: number | null
  loop_id: number | null
  question: string
}

interface DecidedRow {
  id: number
  question: string
  context: string
  options: string
  recommended_why: string | null
  chosen: string | null
  decision_note: string | null
}

function optionLabel(b: DecisionBriefing, key: string | null): string {
  if (!key) return ''
  const o = b.options.find(x => x.key === key)
  return o ? `${o.key} (${o.label})` : key
}

function parseOptions(raw: string): DecisionBriefing['options'] {
  try {
    const v = JSON.parse(raw)
    return Array.isArray(v) ? v : []
  } catch {
    return []
  }
}

export function listDecisionRules(db: Database.Database, workspace: string | null, opts: { enabledOnly?: boolean } = {}): DecisionRuleView[] {
  initDecisionRulesSchema(db)
  const where: string[] = []
  const args: unknown[] = []
  if (workspace != null) {
    where.push('workspace = ?')
    args.push(workspace)
  }
  if (opts.enabledOnly) where.push('enabled = 1')
  const rows = db
    .prepare(`SELECT * FROM decision_rules ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC LIMIT 500`)
    .all(...args) as Array<Omit<DecisionRuleView, 'enabled'> & { enabled: number }>
  return rows.map(r => ({ ...r, enabled: !!r.enabled }))
}

export function getDecisionRule(db: Database.Database, id: number): DecisionRuleView | null {
  initDecisionRulesSchema(db)
  const r = db.prepare('SELECT * FROM decision_rules WHERE id = ?').get(id) as (Omit<DecisionRuleView, 'enabled'> & { enabled: number }) | undefined
  return r ? { ...r, enabled: !!r.enabled } : null
}

/** Save a person's answer as a standing rule for the workspace. Replaces an older rule for the same question. */
export function saveDecisionRule(
  db: Database.Database,
  p: { workspace: string; question: string; answer: string; kind: RealDecisionKind | null; sourceDecisionId: number | null; createdBy: string },
): DecisionRuleView {
  initDecisionRulesSchema(db)
  const question = p.question.trim().slice(0, DECISION_RULE_LIMITS.questionMax)
  const answer = p.answer.trim().slice(0, DECISION_RULE_LIMITS.answerMax)
  const same = listDecisionRules(db, p.workspace, { enabledOnly: true }).find(r => isSameQuestion(r.question, question))
  if (same) {
    db.prepare("UPDATE decision_rules SET question = ?, answer = ?, kind = ?, source_decision_id = ?, created_by = ?, updated_at = datetime('now') WHERE id = ?")
      .run(question, answer, p.kind, p.sourceDecisionId, p.createdBy, same.id)
    return getDecisionRule(db, same.id) as DecisionRuleView
  }
  const info = db
    .prepare('INSERT INTO decision_rules (workspace, question, answer, kind, source_decision_id, created_by) VALUES (?, ?, ?, ?, ?, ?)')
    .run(p.workspace, question, answer, p.kind, p.sourceDecisionId, p.createdBy)
  return getDecisionRule(db, Number(info.lastInsertRowid)) as DecisionRuleView
}

export function updateDecisionRule(
  db: Database.Database,
  id: number,
  p: { question?: string; answer?: string; enabled?: boolean },
): DecisionRuleView | null {
  const cur = getDecisionRule(db, id)
  if (!cur) return null
  const question = typeof p.question === 'string' && p.question.trim() ? p.question.trim().slice(0, DECISION_RULE_LIMITS.questionMax) : cur.question
  const answer = typeof p.answer === 'string' && p.answer.trim() ? p.answer.trim().slice(0, DECISION_RULE_LIMITS.answerMax) : cur.answer
  const enabled = typeof p.enabled === 'boolean' ? (p.enabled ? 1 : 0) : (cur.enabled ? 1 : 0)
  db.prepare("UPDATE decision_rules SET question = ?, answer = ?, enabled = ?, updated_at = datetime('now') WHERE id = ?").run(question, answer, enabled, id)
  return getDecisionRule(db, id)
}

export function deleteDecisionRule(db: Database.Database, id: number): boolean {
  initDecisionRulesSchema(db)
  return db.prepare('DELETE FROM decision_rules WHERE id = ?').run(id).changes > 0
}

/** The worker / bot prompt lines: the workspace's saved answers. */
export function decisionRulesPromptLines(db: Database.Database, workspace: string | null, max = 20): string[] {
  if (!workspace) return []
  let rules: DecisionRuleView[]
  try {
    rules = listDecisionRules(db, workspace, { enabledOnly: true }).slice(0, max)
  } catch {
    return []
  }
  if (!rules.length) return []
  return [
    'Saved answers in this workspace (the person already decided these; follow them, do not ask again):',
    ...rules.map(decisionRuleLine),
  ]
}

/**
 * Decide what happens to a raise. Pure reads; the caller writes the result.
 * `excludeId` skips one decision (the cleanup pass checks an existing row);
 * `olderOnly` merges it only into an OLDER open ask, so the first one asked stays.
 */
export function planRaise(db: Database.Database, input: RaisePlanInput, opts: { excludeId?: number; olderOnly?: boolean } = {}): RaisePlan {
  initDecisionRulesSchema(db)
  const b = input.briefing
  const q = b.question
  const kind = askableKind(b) ?? (input.secretRequest ? 'sign_in' : null)
  const exclude = opts.excludeId ?? -1

  // 0. obj 902830: an ask about server disk space folds into the ONE host-disk
  // decision the server raised; the card restarts on its own once space is back.
  if (isDiskSpaceAsk(b)) {
    const disk = openHostDiskDecisionIn(db, input.workspace)
    if (disk != null && disk !== exclude) {
      return {
        action: 'merged',
        existingId: disk,
        kind,
        text: `Not asked again: the server's disk-space decision #${disk} is already open. Cards waiting for disk restart on their own once space is back.`,
      }
    }
  }

  // 1. merged: the same question is already open.
  const open = db
    .prepare(
      `SELECT id, objective_id, loop_id, question FROM decisions
        WHERE state = 'open' AND incomplete = 0 AND workspace = ? AND id != ? AND question != ''${opts.olderOnly ? ' AND id < ?' : ''}
        ORDER BY id`,
    )
    .all(input.workspace, exclude, ...(opts.olderOnly ? [exclude] : [])) as OpenRow[]
  for (const o of open) {
    const sameTarget = (input.objectiveId != null && o.objective_id === input.objectiveId)
      || (input.objectiveId == null && input.loopId != null && o.objective_id == null && o.loop_id === input.loopId)
    const sim = questionSimilarity(q, o.question)
    if (sim >= (sameTarget ? SAME_TARGET_THRESHOLD : 0.7) || (sameTarget && q.trim().toLowerCase() === o.question.trim().toLowerCase())) {
      const where = o.objective_id != null ? `card #${o.objective_id}` : `loop L-${o.loop_id}`
      return {
        action: 'merged',
        existingId: o.id,
        kind,
        text: `Not asked again: the same question is already waiting as decision #${o.id} (${where}).`,
      }
    }
  }

  // 2. remembered: a saved answer covers it.
  const rule = listDecisionRules(db, input.workspace, { enabledOnly: true }).find(r => isSameQuestion(r.question, q))
  if (rule) {
    return {
      action: 'remembered',
      kind,
      chosen: null,
      ruleId: rule.id,
      text: `Not asked: ${RAISE_POLICY_TEXT.remembered} (#${rule.id}): ${rule.answer}`,
    }
  }

  // 3. answered_before: the same question was answered recently.
  if (!(kind && NO_IMPLICIT_REUSE.includes(kind))) {
    const decided = db
      .prepare(
        `SELECT id, question, context, options, recommended_why, chosen, decision_note FROM decisions
          WHERE state = 'decided' AND workspace = ? AND id != ? AND question != ''
            AND COALESCE(decided_at, updated_at) >= datetime('now', ?)
          ORDER BY id DESC LIMIT 300`,
      )
      .all(input.workspace, exclude, `-${ANSWERED_RECENTLY_DAYS} days`) as DecidedRow[]
    const prev = decided.find(d => isSameQuestion(d.question, q))
    if (prev) {
      const prevBriefing: DecisionBriefing = { context: prev.context, question: prev.question, options: parseOptions(prev.options), recommended: '', recommended_why: prev.recommended_why ?? '' }
      const label = chosenLabel(prevBriefing, prev.chosen, prev.decision_note) ?? prev.chosen ?? ''
      const sameKey = prev.chosen && b.options.some(o => o.key === prev.chosen) && prevBriefing.options.find(o => o.key === prev.chosen)?.label.toLowerCase() === b.options.find(o => o.key === prev.chosen)?.label.toLowerCase()
      return {
        action: 'answered_before',
        kind,
        chosen: sameKey ? prev.chosen : null,
        previousId: prev.id,
        text: `Not asked: ${RAISE_POLICY_TEXT.answered_before} (decision #${prev.id}). The answer was: ${label}.`,
      }
    }
  }

  // 4. the gate: only real calls reach a person.
  if (!kind) {
    return {
      action: 'not_a_person_call',
      kind: null,
      chosen: b.recommended || null,
      text: `Not asked: ${RAISE_POLICY_TEXT.not_a_person_call}. Went with ${optionLabel(b, b.recommended) || 'the recommended option'} because ${b.recommended_why || 'it was the recommendation'}.`,
    }
  }

  // 5. the cap per bot per workspace.
  const slug = input.agentSlug?.trim()
  if (slug) {
    const n = (db
      .prepare(
        `SELECT COUNT(*) AS n FROM decisions
          WHERE state = 'open' AND workspace = ? AND agent_slug = ? AND id != ?
            AND NOT (objective_id IS NOT NULL AND objective_id = ?)`,
      )
      .get(input.workspace, slug, exclude, input.objectiveId ?? -1) as { n: number }).n
    if (n >= DECISION_CAP_PER_BOT) {
      return {
        action: 'over_cap',
        kind,
        chosen: null,
        text: `Not asked: ${slug} already has ${n} questions waiting in this workspace (the cap is ${DECISION_CAP_PER_BOT}). Decide by default: take the safe path (no spending, sending, deploying, deleting or signing in on the person's behalf), carry on with what does not need it, and ask again once one of the waiting questions is answered.`,
      }
    }
  }
  return { action: 'raise', kind }
}

/** Bump a saved answer's use count (best effort). */
export function noteRuleUsed(db: Database.Database, ruleId: number): void {
  try {
    db.prepare("UPDATE decision_rules SET used_count = used_count + 1, last_used_at = datetime('now') WHERE id = ?").run(ruleId)
  } catch {
    /* best effort */
  }
}

/** One card line (activity_log) for a raise that was settled without asking. Best effort, never throws. */
export function logPolicyCardLine(
  db: Database.Database,
  p: { objectiveId: number | null; loopId: number | null; workspace: string; decisionId: number; action: RaisePolicyAction; text: string; agentSlug: string | null; question: string },
): void {
  try {
    const project = p.objectiveId != null
      ? ((db.prepare('SELECT project FROM objectives WHERE id = ?').get(p.objectiveId) as { project: string | null } | undefined)?.project || 'operationkit')
      : 'operationkit'
    db.prepare(
      `INSERT INTO activity_log (project, workspace, objective_id, event_type, title, detail, metadata)
       VALUES (?, ?, ?, 'decision', ?, ?, ?)`,
    ).run(
      project,
      p.workspace || null,
      p.objectiveId,
      `${p.agentSlug ? `${p.agentSlug}: ` : ''}${p.text}`.slice(0, 200),
      `Question: ${p.question}`.slice(0, 1000),
      JSON.stringify({ kind: p.action === 'merged' ? 'decision_merged' : 'decision_defaulted', policy: p.action, decision_id: p.decisionId, ...(p.loopId != null ? { loop_id: p.loopId } : {}) }),
    )
  } catch (err) {
    console.warn('[decision-raise-policy] could not write the card line:', err instanceof Error ? err.message : String(err))
  }
}

/**
 * obj 902656 — "apply this to similar ones". After the person answers, save the
 * answer as a standing rule for the workspace when `remember` is true, or when
 * it is not given and the ask is not about money or legal (`rememberByDefault`).
 * A Deny is never saved (it says no to THIS ask, not a rule). Best effort.
 */
export function maybeRememberAnswer(db: Database.Database, d: DecisionView, remember: unknown, by: string): DecisionRuleView | null {
  try {
    if (d.state !== 'decided' || !d.chosen || d.chosen === DENY_CHOICE || d.incomplete) return null
    if (!d.briefing.question.trim() || !d.workspace) return null
    const kind = askableKind(d.briefing)
    const on = typeof remember === 'boolean' ? remember : rememberByDefault(kind)
    if (!on) return null
    const label = chosenLabel(d.briefing, d.chosen, d.decision_note) ?? d.chosen
    const opt = d.briefing.options.find(o => o.key === d.chosen)
    const answer = opt?.next?.trim() ? `${label}. ${opt.next.trim()}` : label
    return saveDecisionRule(db, { workspace: d.workspace, question: d.briefing.question, answer, kind, sourceDecisionId: d.id, createdBy: by })
  } catch (err) {
    console.warn('[decision-raise-policy] could not save the answer as a rule:', err instanceof Error ? err.message : String(err))
    return null
  }
}
