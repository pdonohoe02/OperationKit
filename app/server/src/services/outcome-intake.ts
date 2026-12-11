/**
 * Outcome-first intake (obj 901764): propose → the person edits → approve → filed and started.
 *
 * The shape and its checks live in `shared/outcome-intake.ts`. This module owns
 * the two tables (`db/schema/outcome-intake.ts`) and the approve step, which
 * reuses every existing path instead of a parallel intake system:
 *
 *   - filing      `createCard` (agent-chat/tools.ts) — the same guarded path a
 *                 chat bot's `create_objective` takes: person ∩ bot workspace,
 *                 protected-PR text check, possible-duplicate guard, idempotency
 *                 key, bot ownership and model. The cards are the bot's cards.
 *   - planning    the approved breakdown is written to the card's
 *                 `approved_plan` / `plan_approved_at` — the planning stage's own
 *                 columns, rendered to the worker as "Approved Plan".
 *   - criteria    `acceptance_criteria`, the column the worker prompt and the
 *                 independent AI reviewer already read. Standing rules are frozen
 *                 into it as `rule-<id>`.
 *   - children    filed under the outcome card and registered as a fan-out
 *                 (`registerFanout`), so the poller's fan-out tick starts them
 *                 under its concurrency ceiling, exactly like a worker's fan-out.
 *   - start       the caller's `startCard` — the route passes the board's own
 *                 Start (`runStatusChange` → working), so every start gate applies.
 *   - loop        (obj 902704) while `loops_enabled` is on, the outcome card (and
 *                 its children, by the usual parent-loop inheritance) is linked to
 *                 the proposal's own `loop_id` when it is still usable, else a new
 *                 loop is opened for it and owned by the proposing bot
 *                 (`linkProposalLoop`, reusing `services/loops/create.ts` and
 *                 `cards.ts`). Off = no loop is created or linked, same as before.
 */
import type { Database } from 'better-sqlite3'
import { initOutcomeIntakeSchema } from '../db/schema/outcome-intake.js'
import {
  MAX_RULES_PER_WORKSPACE,
  normalizeProposal,
  normalizeRuleScope,
  normalizeRuleText,
  renderApprovedBreakdown,
  withRuleCriteria,
  type OutcomeProposal,
  type OutcomeRule,
  type ProposalStatus,
  type RuleScope,
} from '../../../shared/outcome-intake.js'
import { isRuleRevisitDue, normalizeRuleRevisit, normalizeRuleWhy } from '../../../shared/memory-log.js'
import { formatLoopId } from '../../../shared/loops.js'
import { registerFanout } from './fanout.js'
import { createLoop, getLoop, linkCards, loopsEnabled, type LoopActor } from './loops/index.js'

export interface ProposalRow {
  id: number
  user_id: number
  agent_slug: string
  thread_id: number | null
  workspace: string
  proposal: OutcomeProposal
  status: ProposalStatus
  card_id: number | null
  child_ids: number[]
  start_note: string | null
  created_at: string
  updated_at: string
  decided_at: string | null
  /** obj 902671: when the bot last revised it after the person's reply. NULL = never. */
  revised_at: string | null
  revision_count: number | null
  /** The bot's one line on what the last revision changed. */
  revision_note: string | null
}

interface RawRow extends Omit<ProposalRow, 'proposal' | 'child_ids'> {
  proposal_json: string
  child_ids: string | null
}

let ensured = new WeakSet<object>()
function ensure(db: Database): void {
  if (ensured.has(db)) return
  initOutcomeIntakeSchema(db as never)
  ensured.add(db)
}

/** Test hook: forget which DB handles already have the tables. */
export function _resetOutcomeIntakeSchemaCache(): void {
  ensured = new WeakSet()
}

function toRow(r: RawRow): ProposalRow {
  let proposal: OutcomeProposal
  try {
    proposal = normalizeProposal(JSON.parse(r.proposal_json)).proposal
  } catch {
    proposal = normalizeProposal({}).proposal
  }
  let childIds: number[] = []
  try {
    childIds = r.child_ids ? (JSON.parse(r.child_ids) as number[]) : []
  } catch { /* stays empty */ }
  const { proposal_json: _json, ...rest } = r
  return { ...rest, proposal, child_ids: childIds }
}

export function getProposal(db: Database, id: number): ProposalRow | null {
  ensure(db)
  const r = db.prepare('SELECT * FROM outcome_proposals WHERE id = ?').get(id) as RawRow | undefined
  return r ? toRow(r) : null
}

export type CreateProposalResult = { ok: true; row: ProposalRow } | { ok: false; errors: string[] }

/** Store a proposed breakdown. Nothing is filed: the person approves it first. */
export function createProposal(
  db: Database,
  input: { userId: number; agentSlug: string; threadId?: number | null; workspace: string; raw: unknown },
): CreateProposalResult {
  ensure(db)
  const n = normalizeProposal(input.raw)
  if (!n.ok) return { ok: false, errors: n.errors }
  const info = db
    .prepare('INSERT INTO outcome_proposals (user_id, agent_slug, thread_id, workspace, proposal_json) VALUES (?, ?, ?, ?, ?)')
    .run(input.userId, input.agentSlug, input.threadId ?? null, input.workspace, JSON.stringify(n.proposal))
  return { ok: true, row: getProposal(db, Number(info.lastInsertRowid))! }
}

/** End a reason with a full stop so the next sentence of the note reads cleanly. */
const sentence = (t: string): string => (/[.!?]$/.test(t.trim()) ? t.trim() : `${t.trim()}.`)

// ── standing rules ──

const RULE_COLUMNS = 'id, workspace, text, applies_to, created_by, created_at, why, revisit, last_confirmed'

export function listRules(db: Database, workspace: string): OutcomeRule[] {
  ensure(db)
  return db
    .prepare(`SELECT ${RULE_COLUMNS} FROM outcome_rules WHERE workspace = ? AND deleted_at IS NULL ORDER BY id`)
    .all(workspace) as OutcomeRule[]
}

export type AddRuleResult = { ok: true; rule: OutcomeRule; existing: boolean } | { ok: false; error: string; code?: 'why_required' }

export const RULE_WHY_REQUIRED_ERROR =
  'A new standing rule needs its why: one sentence on why it should apply to every card (e.g. "reviewers cannot run the app, so they judge UI changes from screenshots").'

/**
 * Save a standing rule for a workspace. The same words twice return the rule already saved.
 *
 * obj 902361: `why` and `revisit` are stored with it, and `last_confirmed` is set to
 * now, because every caller is a person's own browser click (the rule route and the
 * approve click) — saving a rule IS confirming it. `requireWhy` (the app's paths)
 * refuses a NEW rule with no reason; an existing rule with the same words is
 * returned unchanged either way.
 */
export function addRule(
  db: Database,
  input: {
    workspace: string; text: unknown; appliesTo?: unknown; userId: number | null; sourceProposalId?: number | null
    why?: unknown; revisit?: unknown; requireWhy?: boolean
  },
): AddRuleResult {
  ensure(db)
  const text = normalizeRuleText(input.text)
  if (!text) return { ok: false, error: 'A standing rule needs its text, e.g. "before-and-after screenshots in the pull request".' }
  const why = normalizeRuleWhy(input.why)
  const revisit = normalizeRuleRevisit(input.revisit)
  const appliesTo: RuleScope = normalizeRuleScope(input.appliesTo)
  const current = listRules(db, input.workspace)
  const same = current.find(r => r.text.toLowerCase() === text.toLowerCase())
  if (same) return { ok: true, rule: same, existing: true }
  if (input.requireWhy && !why) return { ok: false, code: 'why_required', error: RULE_WHY_REQUIRED_ERROR }
  if (current.length >= MAX_RULES_PER_WORKSPACE) {
    return { ok: false, error: `This workspace already has ${MAX_RULES_PER_WORKSPACE} standing rules. Remove one first.` }
  }
  const info = db
    .prepare("INSERT INTO outcome_rules (workspace, text, applies_to, created_by, source_proposal_id, why, revisit, last_confirmed) VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now'))")
    .run(input.workspace, text, appliesTo, input.userId, input.sourceProposalId ?? null, why || null, revisit || null)
  const rule = db
    .prepare(`SELECT ${RULE_COLUMNS} FROM outcome_rules WHERE id = ?`)
    .get(Number(info.lastInsertRowid)) as OutcomeRule
  return { ok: true, rule, existing: false }
}

/** Remove a standing rule (soft delete). Cards that already froze it keep their criterion. */
export function removeRule(db: Database, input: { id: number; workspace?: string; userId: number | null }): boolean {
  ensure(db)
  const where = input.workspace === undefined ? 'id = ?' : 'id = ? AND workspace = ?'
  const args: unknown[] = input.workspace === undefined ? [input.id] : [input.id, input.workspace]
  const r = db
    .prepare(`UPDATE outcome_rules SET deleted_at = datetime('now'), deleted_by = ? WHERE ${where} AND deleted_at IS NULL`)
    .run(input.userId, ...args)
  return r.changes > 0
}

export function getRule(db: Database, id: number): (OutcomeRule & { deleted_at: string | null }) | null {
  ensure(db)
  return (db.prepare(`SELECT ${RULE_COLUMNS}, deleted_at FROM outcome_rules WHERE id = ?`).get(id) as (OutcomeRule & { deleted_at: string | null }) | undefined) ?? null
}

// ── edit / discard ──

export type EditResult = { ok: true; row: ProposalRow } | { ok: false; code: 'not_found' | 'not_pending' | 'invalid'; error: string; errors?: string[] }

/** Save the person's edits to a pending proposal. Invalid edits are refused with the exact gaps. */
export function updateProposal(db: Database, id: number, raw: unknown): EditResult {
  ensure(db)
  const row = getProposal(db, id)
  if (!row) return { ok: false, code: 'not_found', error: 'Proposal not found' }
  if (row.status !== 'pending') return { ok: false, code: 'not_pending', error: `This breakdown is already ${row.status}` }
  const n = normalizeProposal(raw)
  if (!n.ok) return { ok: false, code: 'invalid', error: n.errors.join('; '), errors: n.errors }
  db.prepare("UPDATE outcome_proposals SET proposal_json = ?, updated_at = datetime('now') WHERE id = ? AND status = 'pending'").run(JSON.stringify(n.proposal), id)
  return { ok: true, row: getProposal(db, id)! }
}

export function discardProposal(db: Database, id: number): EditResult {
  ensure(db)
  const row = getProposal(db, id)
  if (!row) return { ok: false, code: 'not_found', error: 'Proposal not found' }
  if (row.status !== 'pending') return { ok: false, code: 'not_pending', error: `This breakdown is already ${row.status}` }
  db.prepare("UPDATE outcome_proposals SET status = 'discarded', decided_at = datetime('now'), updated_at = datetime('now') WHERE id = ? AND status = 'pending'").run(id)
  return { ok: true, row: getProposal(db, id)! }
}

// ── reply and revise (obj 902671) ──

/** Longest "what changed" line a revision keeps. */
export const MAX_REVISION_NOTE_CHARS = 300

export type ProposalRefusalCode = 'not_found' | 'wrong_chat' | 'not_pending' | 'invalid'
export type ProposalLaneCheck = { ok: true; row: ProposalRow } | { ok: false; code: ProposalRefusalCode; error: string; errors?: string[] }

/** Why a proposal that is no longer pending cannot be replied to or revised, in words a person can act on. */
export function notPendingReason(status: ProposalStatus): string {
  if (status === 'approved') return 'This proposed work was already approved and its cards are filed, so it can no longer be changed here. Change the cards themselves, or propose new work.'
  if (status === 'discarded') return 'This proposed work was discarded, so it can no longer be changed. Propose it again as new work.'
  return 'This proposed work is being approved right now, so it can no longer be changed.'
}

/**
 * The ONE rule for "may this chat reply to / revise this proposal": it must be
 * the proposal of this person, made by this bot, in this chat lane, and still
 * pending. Someone else's proposal reads exactly like a missing one.
 */
export function proposalForLane(
  db: Database,
  id: number,
  lane: { userId: number; agentSlug: string; threadId: number | null },
): ProposalLaneCheck {
  ensure(db)
  const row = Number.isInteger(id) && id > 0 ? getProposal(db, id) : null
  if (!row || row.user_id !== lane.userId) return { ok: false, code: 'not_found', error: `Proposed work ${id} was not found in this chat.` }
  if (row.agent_slug !== lane.agentSlug) {
    return { ok: false, code: 'wrong_chat', error: 'That proposed work was made by a different agent. Only the agent that proposed it can change it.' }
  }
  if ((row.thread_id ?? null) !== (lane.threadId ?? null)) {
    return { ok: false, code: 'wrong_chat', error: 'That proposed work was made in a different chat. It can only be changed in the chat it was proposed in.' }
  }
  if (row.status !== 'pending') return { ok: false, code: 'not_pending', error: notPendingReason(row.status) }
  return { ok: true, row }
}

/**
 * Keep the person's hand edits as the proposal's current content when they
 * reply to it, so the bot revises what they SEE. Unlike Save changes this does
 * not refuse a draft with gaps (the reply may be asking the bot to fill them);
 * Approve still checks everything. The person's own words (`outcome`) are kept
 * when the draft sent none. Nothing is filed.
 */
export function saveReplyDraft(db: Database, id: number, raw: unknown): ProposalRow | null {
  ensure(db)
  const row = getProposal(db, id)
  if (!row || row.status !== 'pending') return row
  const o = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : null
  if (!o || !o.card || typeof o.card !== 'object') return row
  const p = normalizeProposal(o).proposal
  if (!p.outcome) p.outcome = row.proposal.outcome
  // A reply draft never changes which loop the proposal attaches to.
  p.loop_id = row.proposal.loop_id
  db.prepare("UPDATE outcome_proposals SET proposal_json = ?, updated_at = datetime('now') WHERE id = ? AND status = 'pending'").run(JSON.stringify(p), id)
  return getProposal(db, id)
}

/** The fields a revision may replace. A field left out keeps what the proposal holds now (the person's hand edits included). */
export interface ProposalChanges {
  title?: unknown
  brief?: unknown
  done_when?: unknown
  criteria?: unknown
  stop_conditions?: unknown
  children?: unknown
  standing_rules?: unknown
}

export type ReviseResult = { ok: true; row: ProposalRow; changed: string[] } | { ok: false; code: ProposalRefusalCode; error: string; errors?: string[] }

const given = (v: unknown): boolean => v !== undefined && v !== null

/**
 * Replace the content of a PENDING proposal in place (same row, same id, same
 * chat card). Only the bot that made it, in the chat it made it in. The
 * person's own words (`outcome`) and their choice of which saved rules apply
 * (`skip_rule_ids`) are never the bot's to change. Status stays `pending`:
 * a revision files nothing and is never an approval.
 */
export function reviseProposal(
  db: Database,
  id: number,
  lane: { userId: number; agentSlug: string; threadId: number | null },
  changes: ProposalChanges,
  note: unknown,
): ReviseResult {
  const check = proposalForLane(db, id, lane)
  if (!check.ok) return check
  const cur = check.row.proposal
  const changed: string[] = []
  const pick = <T,>(key: keyof ProposalChanges, current: T): unknown => {
    if (!given(changes[key])) return current
    changed.push(key)
    return changes[key]
  }
  const n = normalizeProposal({
    outcome: cur.outcome,
    card: {
      title: pick('title', cur.card.title),
      brief: pick('brief', cur.card.brief),
      done_when: pick('done_when', cur.card.done_when),
      criteria: pick('criteria', cur.card.criteria),
      stop_conditions: pick('stop_conditions', cur.card.stop_conditions),
    },
    children: pick('children', cur.children),
    suggested_rules: pick('standing_rules', cur.suggested_rules),
    skip_rule_ids: cur.skip_rule_ids,
    // A revision never changes which loop the proposal attaches to.
    loop_id: cur.loop_id,
  })
  if (changed.length === 0) return { ok: false, code: 'invalid', error: 'No change was given. Send at least one field to change.' }
  if (!n.ok) return { ok: false, code: 'invalid', error: n.errors.join('; '), errors: n.errors }
  const line = typeof note === 'string' ? note.replace(/\s+/g, ' ').trim().slice(0, MAX_REVISION_NOTE_CHARS).trim() : ''
  const done = db
    .prepare(
      "UPDATE outcome_proposals SET proposal_json = ?, revised_at = datetime('now'), revision_count = COALESCE(revision_count, 0) + 1, revision_note = ?, updated_at = datetime('now') WHERE id = ? AND status = 'pending'",
    )
    .run(JSON.stringify(n.proposal), line || null, id)
  // The person pressed Approve or Discard between the check and the write: their click wins.
  if (done.changes === 0) {
    const now = getProposal(db, id)
    return { ok: false, code: 'not_pending', error: notPendingReason(now?.status ?? 'approving') }
  }
  return { ok: true, row: getProposal(db, id)!, changed }
}

/**
 * What the bot is told when the person replies to a proposal: the proposal's id
 * and its content AS IT STANDS NOW (their hand edits included), plus the rules
 * of a revision. Server-written; the person's words follow it.
 */
export function proposalReplyContext(row: ProposalRow | null, id: number): string {
  if (!row) return `[Reply to proposed work ${id}. That proposal no longer exists, so it cannot be changed. Say so.]`
  if (row.status !== 'pending') return `[Reply to proposed work ${id}. ${notPendingReason(row.status)} Do not call revise_proposed_outcome; say so in one line.]`
  const p = row.proposal
  const content = {
    title: p.card.title,
    brief: p.card.brief,
    done_when: p.card.done_when,
    criteria: p.card.criteria,
    stop_conditions: p.card.stop_conditions,
    children: p.children,
    standing_rules: p.suggested_rules,
  }
  return [
    `[Reply to proposed work ${id}, added by the server. I am replying to the proposed work you showed me in this chat (proposal_id ${id}). It is still waiting for my approval.`,
    'This is its content as it stands NOW, including edits I made by hand in its fields:',
    JSON.stringify(content, null, 1),
    `Revise that SAME proposal with revise_proposed_outcome (proposal_id ${id}): send only the fields my reply asks to change, and leave every other field out so it stays exactly as it is above. To change one item of a list (criteria, children, stop_conditions, standing_rules), send that whole list with the other items copied unchanged. Do not call propose_outcome again for this, and do not file cards.`,
    'My reply is NOT an approval: nothing is filed until I press "Approve and start" myself. If my reply is a question, just answer it.]',
  ].join('\n')
}

// ── approve ──

/** One card filed through the chat bot's own create path. */
export type FileCardOutcome =
  | { filed: true; id: number; reused: boolean }
  | { filed: false; duplicate: { id: number; title: string; status: string } }

export interface ApproveDeps {
  /** File one card the way the bot's create_objective does. Throws with a person-readable message on refusal. */
  fileCard: (input: {
    title: string
    description: string
    doneWhen: string
    stopConditions: string[]
    parentId: number | null
    idempotencyKey: string
    fileAnyway: boolean
  }) => FileCardOutcome
  /** Start a card the way the board's Start button does. */
  startCard: (id: number) => Promise<{ ok: boolean; status?: string; reason?: string }>
  /** Who approved it, for the approved plan's first line. */
  approvedBy: string
  /** Max children the fan-out runs at once. */
  fanoutConcurrency?: number
}

export type ApproveResult =
  | { ok: true; row: ProposalRow; cardId: number; childIds: number[]; started: boolean; startNote: string; loopId: number | null; loopRef: string | null }
  | { ok: false; code: 'not_found' | 'not_pending' | 'invalid' | 'duplicate' | 'refused'; error: string; errors?: string[]; duplicate?: { id: number; title: string; status: string } }

/**
 * Every card started from chat belongs to an open loop (obj 902704). The
 * proposal's own `loop_id` when it is still a usable open loop in this
 * workspace, else a new loop opened for the outcome, owned by the bot that
 * proposed it. Reuses the loop service's own create/link functions (never a
 * parallel write) so idempotency, timeline events and visibility stay exactly
 * as they are for `start_loop` / `link_loop_cards`.
 */
function linkProposalLoop(db: Database, row: ProposalRow, p: OutcomeProposal, cardId: number): { loopId: number; note: string | null } {
  const actor: LoopActor = { type: 'bot', slug: row.agent_slug, actsForUserId: row.user_id }
  const origin = {
    originKind: 'chat' as const,
    originRef: row.thread_id != null ? `chat:${row.thread_id}` : null,
    originExcerpt: p.outcome,
    requestedByUserId: row.user_id,
  }
  const openNew = (): number =>
    createLoop(db, {
      actor,
      workspace: row.workspace,
      title: p.card.title.slice(0, 200),
      goal: (p.card.done_when || p.card.title).slice(0, 2000),
      cardIds: [cardId],
      includeChildren: false,
      ...origin,
    }).loop.id
  if (p.loop_id != null) {
    try {
      const loop = getLoop(db, p.loop_id)
      if (!loop) throw new Error(`Loop ${formatLoopId(p.loop_id)} no longer exists`)
      if (loop.workspace !== row.workspace) throw new Error(`Loop ${formatLoopId(p.loop_id)} is in a different workspace`)
      linkCards(db, loop.id, [cardId], { actor, includeChildren: false })
      return { loopId: loop.id, note: null }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      const loopId = openNew()
      return { loopId, note: `Loop ${formatLoopId(p.loop_id)} could not be used (${msg}); opened ${formatLoopId(loopId)} instead.` }
    }
  }
  return { loopId: openNew(), note: null }
}

/**
 * File and start an approved breakdown. `raw` is the proposal AS THE PERSON
 * LEFT IT in the panel (their edits win over what the bot proposed). The claim
 * (`pending → approving`) makes a double click file nothing twice.
 */
export async function approveProposal(
  db: Database,
  id: number,
  raw: unknown,
  opts: { userId: number; fileAnyway?: boolean },
  deps: ApproveDeps,
): Promise<ApproveResult> {
  ensure(db)
  const row = getProposal(db, id)
  if (!row) return { ok: false, code: 'not_found', error: 'Proposal not found' }
  if (row.status !== 'pending') return { ok: false, code: 'not_pending', error: `This breakdown is already ${row.status}` }
  const n = normalizeProposal(raw === undefined || raw === null ? row.proposal : raw)
  if (!n.ok) return { ok: false, code: 'invalid', error: n.errors.join('; '), errors: n.errors }
  const p = n.proposal

  const claimed = db
    .prepare("UPDATE outcome_proposals SET status = 'approving', proposal_json = ?, updated_at = datetime('now') WHERE id = ? AND status = 'pending'")
    .run(JSON.stringify(p), id)
  if (claimed.changes === 0) return { ok: false, code: 'not_pending', error: 'This breakdown is already being approved' }
  const release = () => db.prepare("UPDATE outcome_proposals SET status = 'pending', updated_at = datetime('now') WHERE id = ? AND status = 'approving'").run(id)

  // (1) The outcome card. A refusal or a possible duplicate leaves the
  // proposal pending and NOTHING filed, so the person can fix and retry.
  let parent: FileCardOutcome
  try {
    parent = deps.fileCard({
      title: p.card.title,
      description: p.card.brief,
      doneWhen: p.card.done_when,
      stopConditions: p.card.stop_conditions,
      parentId: null,
      idempotencyKey: `outcome-${id}`,
      fileAnyway: !!opts.fileAnyway,
    })
  } catch (err) {
    release()
    return { ok: false, code: 'refused', error: err instanceof Error ? err.message : String(err) }
  }
  if (!parent.filed) {
    release()
    return {
      ok: false,
      code: 'duplicate',
      error: `An open card looks like the same work: #${parent.duplicate.id} "${parent.duplicate.title}" (${parent.duplicate.status}). Follow that card, or approve again with "File anyway".`,
      duplicate: parent.duplicate,
    }
  }
  const cardId = parent.id
  const problems: string[] = []

  // (1b) Every card started from chat belongs to an open loop (obj 902704).
  // Children inherit it automatically once the parent is linked (linkInheritedLoop,
  // the same mechanism every card insert path uses), so this must run BEFORE (3).
  let loopId: number | null = null
  if (loopsEnabled(db)) {
    try {
      const linked = linkProposalLoop(db, row, p, cardId)
      loopId = linked.loopId
      if (linked.note) problems.push(linked.note)
    } catch (err) {
      problems.push(`the outcome card could not be linked to a loop (${err instanceof Error ? err.message : String(err)})`)
    }
  }

  // (2) Standing rules: save the ones the person kept ticked, then freeze every
  // rule that applies into the criteria (the reviewer grades them by id).
  for (const s of p.suggested_rules) {
    if (!s.save) continue
    addRule(db, { workspace: row.workspace, text: s.text, appliesTo: s.applies_to, userId: opts.userId, sourceProposalId: id, why: s.why, revisit: s.revisit, requireWhy: true })
  }
  const skip = new Set(p.skip_rule_ids)
  const rules = listRules(db, row.workspace).filter(r => !skip.has(r.id))

  // (3) Children, under the outcome card. The person approved each one, so a
  // look-alike elsewhere on the board never holds a child back half-filed.
  const childIds: number[] = []
  p.children.forEach((c, i) => {
    try {
      const out = deps.fileCard({
        title: c.title,
        description: `Part ${i + 1} of ${p.children.length} of the outcome on card #${cardId} ("${p.card.title}"). Do only this part.\n\n${c.brief}`,
        doneWhen: c.done_when,
        stopConditions: c.stop_conditions,
        parentId: cardId,
        idempotencyKey: `outcome-${id}-c${i + 1}`,
        fileAnyway: true,
      })
      if (out.filed) childIds.push(out.id)
      else problems.push(`"${c.title}" was not filed (looks like #${out.duplicate.id})`)
    } catch (err) {
      problems.push(`"${c.title}" was not filed: ${err instanceof Error ? err.message : String(err)}`)
    }
  })

  // (4) The approved bar on every card: criteria (+ rules) and the approved plan.
  const setBar = db.prepare("UPDATE objectives SET acceptance_criteria = ?, approved_plan = ?, plan_approved_at = datetime('now'), updated_at = datetime('now') WHERE id = ?")
  setBar.run(
    JSON.stringify(withRuleCriteria(p.card.criteria, rules)),
    renderApprovedBreakdown(p, { approvedBy: deps.approvedBy, childIds }),
    cardId,
  )
  p.children.forEach((c, i) => {
    const cid = childIds[i]
    if (!cid) return
    setBar.run(
      JSON.stringify(withRuleCriteria(c.criteria, rules)),
      [`Approved by ${deps.approvedBy} as part ${i + 1} of the outcome on card #${cardId}.`, '', `Done when: ${c.done_when}`, '', 'An independent reviewer grades this card against the acceptance criteria below; you do not grade yourself.'].join('\n'),
      cid,
    )
  })

  // (5) Children run as a fan-out under the server's ceiling.
  if (childIds.length > 0) {
    try {
      registerFanout(db, cardId, childIds, deps.fanoutConcurrency ?? 3)
    } catch (err) {
      problems.push(`the child cards could not be registered to start in parallel (${err instanceof Error ? err.message : String(err)}); start them from the board`)
    }
  }

  db.prepare("UPDATE outcome_proposals SET status = 'approved', card_id = ?, child_ids = ?, decided_at = datetime('now'), updated_at = datetime('now') WHERE id = ?")
    .run(cardId, JSON.stringify(childIds), id)

  // (6) Start the outcome card with the board's own Start.
  let started = false
  let startNote: string
  try {
    const s = await deps.startCard(cardId)
    started = s.ok && s.status === 'working'
    startNote = started
      ? `Card #${cardId} started.`
      : `Card #${cardId} is filed but did not start yet: ${sentence(s.reason ?? s.status ?? 'unknown reason')}`
  } catch (err) {
    startNote = `Card #${cardId} is filed but did not start yet: ${sentence(err instanceof Error ? err.message : String(err))}`
  }
  if (childIds.length > 0) startNote += ` ${childIds.length} child card(s) (${childIds.map(c => `#${c}`).join(', ')}) start in parallel as slots free.`
  if (problems.length > 0) startNote += ` Problems: ${problems.join('; ')}.`
  db.prepare('UPDATE outcome_proposals SET start_note = ? WHERE id = ?').run(startNote, id)

  return { ok: true, row: getProposal(db, id)!, cardId, childIds, started, startNote, loopId, loopRef: loopId != null ? formatLoopId(loopId) : null }
}

/**
 * The chat system-prompt line for a bot with propose_outcome (implied by
 * create_objective). The person owns the problem and the done-bar; the bot owns
 * how it is done.
 */
export const OUTCOME_INTAKE_PROMPT_LINE =
  '- When the person states an outcome they want built or done (not a quick question), propose the breakdown with propose_outcome: ' +
  'one card in their words, a checkable done_when, acceptance criteria a reviewer can test, and child cards only for independent parts. ' +
  'They approve or edit it in this chat, and their click files and starts the work. Never ask them to pick skills, tools or knowledge folders; ' +
  'ask at most one short question first, and only if the outcome is unclear. A rule they want on every card ("screenshots on every PR") goes in standing_rules, never a skill file. ' +
  'For a small, fully specified job they ask you to file directly, create_objective is still fine. ' +
  'When they reply to a breakdown that is still waiting (or ask to change it), revise that same one with revise_proposed_outcome and say in one line what changed; never propose a second copy, and never treat their reply as approval. ' +
  'While loops are on: every card started from chat belongs to an open loop. Pass loop_id on propose_outcome to attach the breakdown to an open loop you already own for this work; leave it out and approval opens and links a new loop automatically. A loop is for work, never for a question you just answered.'

// ── standing rules on every card in the workspace ──

/**
 * The standing rules a card in `workspace` must also meet, as prompt lines for
 * the worker or the reviewer. A rule already frozen into the card's acceptance
 * criteria (an intake card, `rule-<id>`) is left out here: it is graded there.
 * No rules (or no workspace) = no lines, so the prompt is byte-identical to
 * before this feature.
 */
export function standingRulesPromptLines(
  db: Database | (() => Database),
  objective: { workspace?: string | null; acceptance_criteria?: unknown },
  audience: 'worker' | 'reviewer',
): string[] {
  const ws = typeof objective.workspace === 'string' ? objective.workspace.trim() : ''
  if (!ws) return []
  let rules: OutcomeRule[]
  try {
    // A getter, so a prompt built with no database (tests, tools) is unchanged rather than an error.
    rules = listRules(typeof db === 'function' ? db() : db, ws)
  } catch {
    return []
  }
  let criteria: unknown = objective.acceptance_criteria
  if (typeof criteria === 'string') {
    try { criteria = JSON.parse(criteria) } catch { criteria = null }
  }
  const frozen = new Set(Array.isArray(criteria) ? (criteria as { id?: unknown }[]).map(c => String(c?.id ?? '')) : [])
  const open = rules.filter(r => !frozen.has(`rule-${r.id}`))
  if (open.length === 0) return []
  const items = open.map(r => standingRuleLine(r))
  return audience === 'worker'
    ? [
        '',
        '## Standing outcome rules for this workspace',
        '',
        'The people who run this workspace set these rules for EVERY card. They are part of your definition of done, and the reviewer checks them. A rule marked "Every pull request" applies only if you open one.',
        STANDING_RULE_REASON_WORKER,
        '',
        ...items,
      ]
    : [
        '',
        '## Standing outcome rules (set for every card in this workspace)',
        '',
        'Grade these exactly like acceptance criteria. A rule marked "Every pull request" applies only when this card opened a pull request; otherwise skip it. A rule that applies and is not met is a FAIL.',
        STANDING_RULE_REASON_REVIEWER,
        '',
        ...items,
      ]
}

/** obj 902361 (audit P2): what to do when a rule's reason does not fit this card. */
export const STANDING_RULE_REASON_WORKER =
  "If a rule's reason clearly does not apply to this card, follow the rule anyway and say so in your summary, or raise a decision; never silently skip it."
export const STANDING_RULE_REASON_REVIEWER =
  "A rule whose reason does not seem to apply to this card is still graded the same way; say so in your findings so the people who set it can revisit it."

/** Shown in place of a reason for a rule saved before rules carried one. */
export const NO_RULE_REASON = '(no reason recorded)'

/**
 * One standing rule as a prompt line: `- <text> — why: <why> (revisit: <revisit>)`.
 * No why = `(no reason recorded)`; a revisit date that has come says so, so the
 * model knows the rule is due a second look (it still applies until a person
 * changes it).
 */
export function standingRuleLine(r: Pick<OutcomeRule, 'text' | 'applies_to' | 'why' | 'revisit'>, now: number = Date.now()): string {
  const head = `- ${r.applies_to === 'pr' ? 'Every pull request: ' : ''}${r.text}`
  const why = normalizeRuleWhy(r.why)
  const revisit = normalizeRuleRevisit(r.revisit)
  const revisitPart = revisit ? ` (revisit: ${revisit}${isRuleRevisitDue(revisit, now) ? ' — date passed, still applies until a person changes it' : ''})` : ''
  return why ? `${head} — why: ${why}${revisitPart}` : `${head} ${NO_RULE_REASON}${revisitPart}`
}
