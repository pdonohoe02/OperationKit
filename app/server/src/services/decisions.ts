/**
 * Decision briefings, their Q&A threads and the learning log (obj 901059).
 *
 * WHY. Operator opened a card a bot had asked him to decide on and could not see
 * what the decision was; he approved anyway, nothing visibly happened, and the
 * bot's chat then said "the card is done, reopen it before sending". This
 * module is the record that fixes that:
 *
 *   raise      a bot / worker raises ONE decision with a structured briefing
 *              (validated by shared/decision-briefing.ts: no question or fewer
 *              than two options is refused). A legacy `needs_review` note with
 *              no briefing is still recorded, flagged `incomplete`, so the card
 *              shows the gap instead of nothing.
 *   thread     the person asks questions on the decision; the raising bot
 *              answers in the same thread (services/decision-answerer.ts).
 *   decide     the person picks an option (or denies). Applying it to the card
 *              is services/decision-apply.ts; the OUTCOME it reports (sent /
 *              queued / reopened / card_done / recorded / failed) is stored with
 *              the plain one-line text the person was shown.
 *   log        every decision with its briefing, questions, answers, choice and
 *              outcome is queryable here (`decisionLog`) and summarised into the
 *              workspace knowledge base at decisions/decision-log.md. The recent
 *              questions the person HAD to ask are fed back into the briefing
 *              prompts (`briefingFeedbackBlock`) so future briefings answer them
 *              up front.
 *
 * Boundaries: nothing here grants authority. Choosing an option is a person's
 * message to the card, delivered under the person's own server-stamped sender
 * by the caller; it is never a merge, deploy or spend approval on its own.
 */
import fs from 'fs'
import path from 'path'
import type Database from 'better-sqlite3'
import {
  DENY_CHOICE,
  DECISION_LIMITS,
  OWN_ANSWER_CHOICE,
  chosenLabel,
  optionFor,
  secretEntryStoreNames,
  validateDecisionBriefing,
  validateDecisionSecretRequest,
  type DecisionBriefing,
  type DecisionBriefingInput,
  type DecisionOption,
  type DecisionOutcome,
  type DecisionSecretNeed,
  type DecisionSecretNeedView,
  type DecisionSource,
  type DecisionState,
  type DecisionThreadMessage,
  type DecisionView,
  type NeedsSecretItem,
  classifyPersonAsk,
  isAnswerableDecision,
  type BotsHandlingKind,
  type PersonAskText,
  type PersonAskVerdict,
  type RaisePolicyAction,
  type RealDecisionKind,
} from '@operationkit/shared'
import { initDecisionSchema } from '../db/schema/decisions.js'
import { initLoopsSchema } from '../db/schema/loops.js'
import { appendLoopEvent } from './loops/events.js'
import type { LoopActor } from './loops/core.js'
import { redactForStorage } from './secret-redaction.js'
import { kickDecisionPush } from './native-push.js'
import { noteDecisionsChanged } from './decision-live.js'
import { decisionRulesEnabled, logPolicyCardLine, noteRuleUsed, planRaise, type RaisePlan } from './decision-raise-policy.js'

/**
 * Secret redaction for text that leaves the decision tables: the KB summary,
 * prompt feedback lines and the JSON options column. The tables themselves are
 * in SCRUBBED_TABLES (db/write-scrubber.ts); this is the same redactor, applied
 * on the way OUT too, so a row written before scrubbing (or with scrubbing off)
 * still never reaches the knowledge base or a prompt with a key in it.
 */
export function redactDecisionText(s: string): string {
  try {
    return redactForStorage(s).text
  } catch {
    return s
  }
}

function redactOptions(options: DecisionOption[]): DecisionOption[] {
  return options.map(o => ({
    ...o,
    label: redactDecisionText(o.label),
    pros: o.pros.map(redactDecisionText),
    cons: o.cons.map(redactDecisionText),
    next: redactDecisionText(o.next),
  }))
}

export class DecisionError extends Error {
  constructor(message: string, readonly status = 400, readonly errors: string[] = []) {
    super(message)
  }
}

interface DecisionRow {
  id: number
  objective_id: number | null
  loop_id?: number | null
  workspace: string
  agent_slug: string | null
  source: DecisionSource
  state: DecisionState
  incomplete: number
  flags: string | null
  context: string
  question: string
  options: string
  recommended: string | null
  recommended_why: string | null
  raw_note: string | null
  chosen: string | null
  decided_by: string | null
  decided_at: string | null
  decision_note: string | null
  outcome: DecisionOutcome | null
  outcome_text: string | null
  withdrawn_reason: string | null
  delivered_to?: string | null
  secret_request?: string | null
  created_at: string
  updated_at: string
}

/** Stored JSON shape of `decisions.secret_request` (obj 902688). Never holds a value. */
interface StoredDecisionSecretRequest extends DecisionSecretNeed {
  saved_at?: string | null
  tail?: string | null
  saved_scope?: string | null
  saved_names?: string[] | null
}

const ready = new WeakSet<object>()
function ensure(db: Database.Database): void {
  if (ready.has(db)) return
  initDecisionSchema(db)
  // obj 902219: queue / stale / visibility reads LEFT JOIN loops (additive, idempotent).
  initLoopsSchema(db)
  ensurePersonAskSql(db)
  ready.add(db)
}

// ── obj 902432: Needs you is for real decisions only ───────────────────────

/** The decision-row columns the ask rule reads. */
type AskRow = Pick<DecisionRow, 'context' | 'question' | 'options' | 'recommended_why' | 'raw_note'>

/** Is this stored decision a real decision for the person, or something the bots handle? */
export function decisionAskVerdict(row: Partial<AskRow>): PersonAskVerdict {
  const text: PersonAskText = {
    context: row.context ?? null,
    question: row.question ?? null,
    options: row.options ?? null,
    recommended_why: row.recommended_why ?? null,
    raw_note: row.raw_note ?? null,
  }
  return classifyPersonAsk(text)
}

const askSqlReady = new WeakSet<object>()

/**
 * Registers `cc_person_ask(context, question, options, recommended_why, raw_note)`
 * (1 = a real decision, 0 = bots handling) on this connection, so every SQL read
 * that decides what stands in Needs you (the stack, its count, the Feed's pinned
 * loops) runs the SAME JS rule as the rest — never a second copy in SQL.
 * Idempotent per connection.
 */
export function ensurePersonAskSql(db: Database.Database): void {
  if (askSqlReady.has(db)) return
  db.function('cc_person_ask', { deterministic: true }, (context: unknown, question: unknown, options: unknown, why: unknown, note: unknown) => {
    const str = (v: unknown) => (typeof v === 'string' ? v : null)
    return decisionAskVerdict({ context: str(context) ?? '', question: str(question) ?? '', options: str(options) ?? '', recommended_why: str(why), raw_note: str(note) }).person ? 1 : 0
  })
  askSqlReady.add(db)
}

/** SQL: decision `alias` is a real decision (needs `ensurePersonAskSql` on the connection). */
export function personAskSql(alias = 'd'): string {
  return `cc_person_ask(${alias}.context, ${alias}.question, ${alias}.options, ${alias}.recommended_why, ${alias}.raw_note) = 1`
}

/**
 * obj 902452: SQL twin of `isAnswerableDecision` (shared/person-ask.ts) for an
 * OPEN row: a full briefing (not a flagged bare note) with a question and at
 * least two options, so wherever it is listed the person can answer it there.
 */
export function answerableDecisionSql(alias = 'd'): string {
  return `(COALESCE(${alias}.incomplete, 0) = 0 AND TRIM(COALESCE(${alias}.question, '')) <> '' AND json_valid(${alias}.options) AND json_array_length(${alias}.options) >= 2)`
}

/** A real decision the person can answer where it is shown (obj 902432 + 902452). */
export function personAnswerableSql(alias = 'd'): string {
  return `(${personAskSql(alias)} AND ${answerableDecisionSql(alias)})`
}

function parseJson<T>(raw: string | null, fallback: T): T {
  if (!raw) return fallback
  try {
    return JSON.parse(raw) as T
  } catch {
    return fallback
  }
}

function briefingOf(row: DecisionRow): DecisionBriefing {
  const options = parseJson<DecisionOption[]>(row.options, [])
  return {
    context: row.context,
    question: row.question,
    options: Array.isArray(options) ? options : [],
    recommended: row.recommended ?? '',
    recommended_why: row.recommended_why ?? '',
  }
}

function threadOf(db: Database.Database, decisionId: number): DecisionThreadMessage[] {
  return db
    .prepare('SELECT id, decision_id, role, author, body, status, in_reply_to, created_at FROM decision_messages WHERE decision_id = ? ORDER BY id')
    .all(decisionId) as DecisionThreadMessage[]
}

/** Check which store names already exist in the suggested scope (metadata only, never decrypts). */
function existingSecretNames(db: Database.Database, workspace: string, scope: DecisionSecretNeed['scope'], storeNames: string[]): string[] {
  if (!storeNames.length || scope === 'workspace_user') return []
  const scopeType = scope === 'global' ? 'global' : 'workspace'
  const ws = scopeType === 'global' ? '' : workspace
  if (scopeType === 'workspace' && !ws) return []
  try {
    const stmt = db.prepare('SELECT 1 FROM secrets WHERE scope_type = ? AND workspace = ? AND user_id = 0 AND key = ?')
    return storeNames.filter(k => !!stmt.get(scopeType, ws, k))
  } catch {
    return []
  }
}

/** Parse pending `objectives.needs_secret` for one card without pulling in objectives-helpers. */
function cardPendingSecrets(db: Database.Database, objectiveId: number): { items: NeedsSecretItem[]; workspace: string } {
  try {
    const row = db.prepare('SELECT needs_secret, workspace FROM objectives WHERE id = ?').get(objectiveId) as { needs_secret?: string | null; workspace?: string | null } | undefined
    if (!row?.needs_secret) return { items: [], workspace: row?.workspace ?? '' }
    const parsed = JSON.parse(row.needs_secret)
    if (!Array.isArray(parsed)) return { items: [], workspace: row.workspace ?? '' }
    const items = parsed.filter((x): x is NeedsSecretItem => !!x && typeof x === 'object' && typeof (x as NeedsSecretItem).name === 'string' && typeof (x as NeedsSecretItem).reason === 'string')
    return { items, workspace: row.workspace ?? '' }
  } catch {
    return { items: [], workspace: '' }
  }
}

/**
 * Resolve required secrets for a decision (obj 902688): combines the decision's
 * own `secret_request` (if any) with the card's pending `objectives.needs_secret`.
 * Never reads or returns a secret value.
 */
function secretNeedsForDecision(db: Database.Database, row: DecisionRow): DecisionSecretNeedView[] {
  const out: DecisionSecretNeedView[] = []
  const seen = new Set<string>()
  const card = row.objective_id != null ? cardPendingSecrets(db, row.objective_id) : { items: [], workspace: '' }
  const workspace = row.workspace || card.workspace || ''
  const pendingOnCard = new Set(card.items.map(i => i.name))

  const stored = parseJson<StoredDecisionSecretRequest | null>(row.secret_request ?? null, null)
  if (stored && typeof stored.name === 'string' && stored.name) {
    const kind = stored.kind === 'login' ? 'login' : 'token'
    const fields = Array.isArray(stored.fields) && stored.fields.length
      ? stored.fields
      : [{ key: '', label: 'Value', sensitive: true, optional: false }]
    const scope = stored.scope ?? 'workspace'
    const storeNames = secretEntryStoreNames({ name: stored.name, kind, fields })
    out.push({
      source: 'decision',
      name: stored.name,
      label: stored.label || stored.name,
      instructions: stored.instructions || '',
      scope,
      kind,
      fields,
      store_names: storeNames,
      existing: existingSecretNames(db, workspace, scope, storeNames),
      saved: !!stored.saved_at && !pendingOnCard.has(stored.name),
      tail: stored.tail ?? null,
      saved_scope: stored.saved_scope ?? null,
    })
    seen.add(stored.name)
  }

  for (const item of card.items) {
    if (seen.has(item.name)) continue
    seen.add(item.name)
    const kind = item.kind === 'login' ? 'login' : 'token'
    const fields = kind === 'login' && Array.isArray(item.fields) && item.fields.length
      ? item.fields
      : [{ key: '', label: 'Value', sensitive: true, optional: false }]
    const scope = item.scope ?? 'workspace'
    const storeNames = secretEntryStoreNames({ name: item.name, kind, fields })
    out.push({
      source: 'card',
      name: item.name,
      label: item.label || item.name,
      instructions: item.instructions?.trim() || item.reason || '',
      scope,
      kind,
      fields,
      store_names: storeNames,
      existing: existingSecretNames(db, workspace, scope, storeNames),
      saved: false,
      tail: null,
      saved_scope: null,
    })
  }

  return out
}

function toView(db: Database.Database, row: DecisionRow): DecisionView {
  const secretNeeds = secretNeedsForDecision(db, row)
  return {
    id: row.id,
    objective_id: row.objective_id ?? null,
    loop_id: row.loop_id ?? null,
    workspace: row.workspace,
    agent_slug: row.agent_slug,
    source: row.source,
    state: row.state,
    incomplete: !!row.incomplete,
    flags: parseJson<string[]>(row.flags, []),
    briefing: briefingOf(row),
    raw_note: row.raw_note,
    chosen: row.chosen,
    decided_by: row.decided_by,
    decided_at: row.decided_at,
    decision_note: row.decision_note,
    outcome: row.outcome,
    outcome_text: row.outcome_text,
    withdrawn_reason: row.withdrawn_reason,
    delivered_to: row.delivered_to ?? null,
    ...(secretNeeds.length ? { secret_needs: secretNeeds } : {}),
    thread: threadOf(db, row.id),
    created_at: row.created_at,
    updated_at: row.updated_at,
  }
}

export function getDecision(db: Database.Database, id: number): DecisionView | null {
  ensure(db)
  const row = db.prepare('SELECT * FROM decisions WHERE id = ?').get(id) as DecisionRow | undefined
  return row ? toView(db, row) : null
}

/** A card's decisions, newest first. */
export function listDecisionsForCard(db: Database.Database, objectiveId: number, limit = 20): DecisionView[] {
  ensure(db)
  const rows = db
    .prepare('SELECT * FROM decisions WHERE objective_id = ? ORDER BY id DESC LIMIT ?')
    .all(objectiveId, Math.max(1, Math.min(100, limit))) as DecisionRow[]
  return rows.map(r => toView(db, r))
}

/** A loop's own decisions (loop-only AND those on its cards), newest first (obj 902219). */
export function listDecisionsForLoop(db: Database.Database, loopId: number, limit = 20): DecisionView[] {
  ensure(db)
  const rows = db
    .prepare('SELECT * FROM decisions WHERE loop_id = ? ORDER BY id DESC LIMIT ?')
    .all(loopId, Math.max(1, Math.min(100, limit))) as DecisionRow[]
  return rows.map(r => toView(db, r))
}

/** The open decision on a card, if any (there is at most one: a new raise supersedes). */
export function openDecisionForCard(db: Database.Database, objectiveId: number): DecisionView | null {
  ensure(db)
  const row = db
    .prepare("SELECT * FROM decisions WHERE objective_id = ? AND state = 'open' ORDER BY id DESC LIMIT 1")
    .get(objectiveId) as DecisionRow | undefined
  return row ? toView(db, row) : null
}

/** obj 902432: card ids whose open decision is one the bots handle (and no real one is open), with its kind. */
export function cardsWithOpenBotsAsk(db: Database.Database, objectiveIds: number[]): Map<number, BotsHandlingKind> {
  const out = new Map<number, BotsHandlingKind>()
  for (const [id, a] of openAsksByCard(db, objectiveIds)) if (!a.real && a.bots) out.set(id, a.bots)
  return out
}

/**
 * obj 902452: each card's open decisions the person can answer right where the
 * card is listed (real + answerable), oldest first. A card with none is not in
 * this map: it never shows as "Needs a decision".
 */
export function openAnswerableDecisionIdsByCard(db: Database.Database, objectiveIds: number[]): Map<number, number[]> {
  const out = new Map<number, number[]>()
  for (const [id, a] of openAsksByCard(db, objectiveIds)) if (a.real && a.ids.length) out.set(id, a.ids)
  return out
}

function objColumns(db: Database.Database): Set<string> {
  try {
    return new Set((db.prepare('PRAGMA table_info(objectives)').all() as Array<{ name: string }>).map(c => c.name))
  } catch {
    return new Set()
  }
}

/**
 * obj 902783: SQL predicate for a card whose open decision is still LIVE (the
 * same rule as `STACK_SQL` in `decision-queue.ts`: not deleted, not cancelled,
 * and not `done` unless a job ended by asking and was not closed by a person).
 * Adapts to minimal test schemas that omit optional columns. Expects `o` =
 * `objectives` joined on `d.objective_id`.
 */
export function liveCardDecisionSql(db: Database.Database, alias = 'o'): string {
  const cols = objColumns(db)
  if (!cols.has('status')) return `${alias}.id IS NOT NULL`
  const notDeleted = cols.has('deleted_at') ? ` AND ${alias}.deleted_at IS NULL` : ''
  const doneAsking = cols.has('job_disposition')
    ? ` OR (${alias}.status = 'done' AND ${alias}.job_disposition = 'needs_review'${cols.has('terminal_by_human') ? ` AND COALESCE(${alias}.terminal_by_human, 0) = 0` : ''})`
    : ''
  return `(${alias}.id IS NOT NULL${notDeleted} AND (${alias}.status NOT IN ('done', 'cancelled')${doneAsking}))`
}

/**
 * True when a `done` job card that ended by asking (`job_disposition = 'needs_review'`)
 * has been superseded by a newer `needs_review` run of the same routine that
 * raised its own decision (same rule as `newerRunOf` in `decision-queue.ts`).
 */
export function hasNewerAskingRun(db: Database.Database, objectiveId: number, routineId: number | null): boolean {
  if (routineId == null) return false
  try {
    const cols = objColumns(db)
    if (!cols.has('routine_id') || !cols.has('job_disposition')) return false
    const human = cols.has('terminal_by_human') ? ' AND NOT COALESCE(o.terminal_by_human, 0)' : ''
    const del = cols.has('deleted_at') ? ' AND o.deleted_at IS NULL' : ''
    const r = db
      .prepare(
        `SELECT o.id FROM objectives o
          WHERE o.routine_id = ? AND o.id > ?
            AND o.status = 'done'${human}${del}
            AND o.job_disposition = 'needs_review'
            AND EXISTS (SELECT 1 FROM decisions d WHERE d.objective_id = o.id)
          ORDER BY o.id LIMIT 1`,
      )
      .get(routineId, objectiveId) as { id: number } | undefined
    return r != null
  } catch {
    return false
  }
}

/**
 * A card's open asks. `real` = a real decision the person can answer
 * (`classifyPersonAsk` + `isAnswerableDecision`) on a card that is still live
 * (obj 902783: excludes stale asks on done/cancelled/deleted or superseded
 * routine cards so card counts and loop counts never disagree with Needs you).
 * A real ask with no question or options (a flagged bare note) is the owner
 * bot's to brief first (`briefing_pending`, obj 902452), never a Needs-you row
 * with nothing to answer.
 */
function openAsksByCard(db: Database.Database, objectiveIds: number[]): Map<number, { real: boolean; ids: number[]; bots: BotsHandlingKind | null }> {
  ensure(db)
  const out = new Map<number, { real: boolean; ids: number[]; bots: BotsHandlingKind | null }>()
  const ids = objectiveIds.filter(n => Number.isInteger(n))
  if (ids.length === 0) return out
  const cols = objColumns(db)
  const hasObjectives = cols.size > 0
  const joinSql = hasObjectives ? 'JOIN objectives o ON o.id = d.objective_id' : ''
  const liveSql = hasObjectives ? ` AND ${liveCardDecisionSql(db, 'o')}` : ''
  const statusCol = cols.has('status') ? ', o.status AS card_status' : ''
  const routineCol = cols.has('routine_id') ? ', o.routine_id AS card_routine_id' : ''
  for (let i = 0; i < ids.length; i += 500) {
    const chunk = ids.slice(i, i + 500)
    const rows = db
      .prepare(
        `SELECT d.id, d.objective_id, d.incomplete, d.context, d.question, d.options, d.recommended_why, d.raw_note${statusCol}${routineCol}
           FROM decisions d ${joinSql}
          WHERE d.state = 'open' AND d.objective_id IN (${chunk.map(() => '?').join(',')})${liveSql}
          ORDER BY d.id`,
      )
      .all(...chunk) as Array<AskRow & { id: number; objective_id: number; incomplete: number | null; card_status?: string; card_routine_id?: number | null }>
    for (const r of rows) {
      if (r.card_status === 'done' && hasNewerAskingRun(db, r.objective_id, r.card_routine_id ?? null)) continue
      const v = decisionAskVerdict(r)
      const cur = out.get(r.objective_id) ?? { real: false, ids: [], bots: null }
      if (v.person && isAnswerableDecision({ incomplete: r.incomplete, question: r.question, options: r.options })) {
        cur.real = true
        cur.ids.push(r.id)
      } else {
        cur.bots ??= v.person ? 'briefing_pending' : v.kind
      }
      out.set(r.objective_id, cur)
    }
  }
  return out
}

export interface RaiseDecisionInput {
  /** The card. May be left out when `loop_id` is given: a decision on the loop as a whole (obj 902219). */
  objective_id?: number | null
  /**
   * The loop (obj 902219, docs/design/LOOPS.md §7). For a card that is in a
   * loop the server fills it from `loop_cards`; a caller-given value must match.
   */
  loop_id?: number | null
  /** Who raised it, for the loop timeline. Default: the raising bot, else the system. */
  actor?: LoopActor | null
  workspace: string
  source: DecisionSource
  agent_slug?: string | null
  briefing?: DecisionBriefingInput | null
  /** obj 902688: optional required-secret metadata supplied by the raising bot/worker. Never a value. */
  secret_request?: unknown
  /**
   * The free-text note of a legacy raise (job disposition needs_review with no
   * briefing). Only with `allowIncomplete`: the decision is recorded but flagged,
   * so the card says plainly that no briefing was given.
   */
  raw_note?: string | null
  allowIncomplete?: boolean
  /**
   * obj 902656: skip the raise gate (merge / saved answer / not a person call /
   * per-bot cap). Only for server-built asks that ARE the person's call by
   * construction (the loop-import approval).
   */
  skipPolicy?: boolean
}

/** obj 902656: what the raise gate did instead of putting a new ask in front of the person. */
export interface RaisePolicyOutcome {
  action: RaisePolicyAction
  /** One line: what was done instead of asking, and the default the worker takes. */
  text: string
  kind: RealDecisionKind | null
  /** The option key the worker goes with, when there is one. */
  chosen: string | null
  /** `merged`: the decision already waiting. */
  existing_id?: number
  /** `remembered`: the saved answer that covered it. */
  rule_id?: number
  /** `answered_before`: the earlier answered decision. */
  previous_id?: number
}

/** Why a raise was refused before its briefing was read (obj 902219). */
export type RaiseTargetError = 'no_target' | 'loop_not_found' | 'loop_not_active' | 'card_not_in_loop' | 'loop_workspace'

export type RaiseDecisionResult =
  | { ok: true; decision: DecisionView; superseded: number[]; policy?: RaisePolicyOutcome }
  | { ok: false; errors: string[]; code?: RaiseTargetError }

interface LoopLite {
  id: number
  workspace: string
  state: string
  owner_bot: string
}

function loopLite(db: Database.Database, id: number): LoopLite | null {
  return (db.prepare('SELECT id, workspace, state, owner_bot FROM loops WHERE id = ?').get(id) as LoopLite | undefined) ?? null
}

function cardLoopId(db: Database.Database, objectiveId: number): number | null {
  const r = db.prepare('SELECT loop_id FROM loop_cards WHERE objective_id = ?').get(objectiveId) as { loop_id: number } | undefined
  return r?.loop_id ?? null
}

/**
 * Where a decision attaches (obj 902219): its card, its loop, or both. A card
 * in a loop always carries that loop; a loop-only decision needs a live loop.
 */
function resolveTarget(
  db: Database.Database,
  input: Pick<RaiseDecisionInput, 'objective_id' | 'loop_id' | 'workspace'>,
): { ok: true; objectiveId: number | null; loop: LoopLite | null; workspace: string } | { ok: false; errors: string[]; code: RaiseTargetError } {
  const hasCard = input.objective_id != null
  const hasLoop = input.loop_id != null
  if (hasCard && (!Number.isInteger(input.objective_id) || (input.objective_id as number) <= 0)) {
    return { ok: false, errors: ['objective_id must be a positive integer'], code: 'no_target' }
  }
  if (hasLoop && (!Number.isInteger(input.loop_id) || (input.loop_id as number) <= 0)) {
    return { ok: false, errors: ['loop_id must be a positive integer'], code: 'no_target' }
  }
  if (!hasCard && !hasLoop) return { ok: false, errors: ['objective_id or loop_id is required'], code: 'no_target' }
  if (hasCard) {
    const own = cardLoopId(db, input.objective_id as number)
    if (hasLoop && own !== input.loop_id) {
      return { ok: false, errors: [`card #${input.objective_id} is not in loop L-${input.loop_id}`], code: 'card_not_in_loop' }
    }
    const loop = own != null ? loopLite(db, own) : null
    return { ok: true, objectiveId: input.objective_id as number, loop, workspace: input.workspace || '' }
  }
  const loop = loopLite(db, input.loop_id as number)
  if (!loop) return { ok: false, errors: [`loop L-${input.loop_id} not found`], code: 'loop_not_found' }
  if (input.workspace && input.workspace !== loop.workspace) {
    return { ok: false, errors: [`loop L-${loop.id} is not in workspace ${input.workspace}`], code: 'loop_workspace' }
  }
  if (loop.state !== 'open' && loop.state !== 'review') {
    return { ok: false, errors: [`loop L-${loop.id} is ${loop.state}; a person must reopen it before anything is decided on it`], code: 'loop_not_active' }
  }
  return { ok: true, objectiveId: null, loop, workspace: loop.workspace }
}

function raiseActor(input: RaiseDecisionInput): LoopActor {
  if (input.actor) return input.actor
  const slug = input.agent_slug?.trim()
  return slug ? { type: 'bot', slug } : { type: 'system', job: 'decisions' }
}

/**
 * Raise a decision. Validates the briefing (refusing a request with no
 * question or no options unless it is an explicitly-flagged legacy raise),
 * and supersedes any decision still open on the same card — there is only
 * ever ONE live question per card in front of the person.
 */
export function raiseDecision(db: Database.Database, input: RaiseDecisionInput): RaiseDecisionResult {
  ensure(db)
  const target = resolveTarget(db, input)
  if (!target.ok) return target
  const v = validateDecisionBriefing(input.briefing ?? null)
  let briefing: DecisionBriefing
  let flags: string[]
  let incomplete = false
  if (v.ok) {
    briefing = v.briefing
    flags = v.flags
  } else if (input.allowIncomplete) {
    const note = (input.raw_note ?? '').trim()
    const raw = input.briefing ?? {}
    const question = typeof raw.question === 'string' ? raw.question.trim().slice(0, DECISION_LIMITS.questionMax) : ''
    briefing = {
      context: (typeof raw.context === 'string' && raw.context.trim() ? raw.context.trim() : note).slice(0, DECISION_LIMITS.contextMax),
      question,
      options: [],
      recommended: '',
      recommended_why: '',
    }
    incomplete = true
    flags = [...(question ? [] : ['no_question']), 'no_options']
  } else {
    return { ok: false, errors: v.errors }
  }

  let secretRequestJson: string | null = null
  if (input.secret_request !== undefined && input.secret_request !== null) {
    const sv = validateDecisionSecretRequest(input.secret_request)
    if (!sv.ok) return { ok: false, errors: [sv.error] }
    const cleaned: StoredDecisionSecretRequest = {
      ...sv.need,
      label: redactDecisionText(sv.need.label),
      instructions: redactDecisionText(sv.need.instructions),
    }
    secretRequestJson = JSON.stringify(cleaned)
  }

  // obj 902656: the gate. A full briefing from a worker or bot reaches the
  // person only when it is a real call, not already asked or answered, and the
  // bot is under its cap. A person raising one themselves is never gated.
  if (!incomplete && !input.skipPolicy && input.source !== 'owner' && decisionRulesEnabled(db)) {
    const plan = planRaise(db, {
      objectiveId: target.objectiveId,
      loopId: target.loop?.id ?? null,
      workspace: target.workspace,
      agentSlug: input.agent_slug?.trim() || null,
      briefing,
      secretRequest: secretRequestJson != null,
    })
    if (plan.action !== 'raise') return settleByPolicy(db, input, target, briefing, flags, plan)
  }

  const tx = db.transaction((): RaiseDecisionResult => {
    // One live question per CARD. A loop-only decision supersedes nothing: a loop
    // may carry several open questions at once (the loop page lists them all).
    const open = target.objectiveId != null
      ? db.prepare("SELECT id FROM decisions WHERE objective_id = ? AND state = 'open'").all(target.objectiveId) as { id: number }[]
      : []
    const info = db
      .prepare(
        `INSERT INTO decisions (objective_id, loop_id, workspace, agent_slug, source, incomplete, flags, context, question, options, recommended, recommended_why, raw_note, secret_request)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        target.objectiveId,
        target.loop?.id ?? null,
        target.workspace,
        input.agent_slug?.trim() || null,
        input.source,
        incomplete ? 1 : 0,
        flags.length ? JSON.stringify(flags) : null,
        briefing.context,
        briefing.question,
        JSON.stringify(redactOptions(briefing.options)),
        briefing.recommended || null,
        briefing.recommended_why || null,
        input.raw_note?.trim() ? input.raw_note.trim().slice(0, 1000) : null,
        secretRequestJson,
      )
    const id = Number(info.lastInsertRowid)
    const superseded = open.map(o => o.id)
    if (superseded.length) {
      db.prepare(
        `UPDATE decisions SET state = 'withdrawn', withdrawn_reason = ?, updated_at = datetime('now') WHERE id IN (${superseded.map(() => '?').join(',')})`,
      ).run(`superseded by decision #${id}`, ...superseded)
    }
    if (target.loop) {
      // The loop's timeline shows every ask on it (docs/design/LOOPS.md §3 kinds).
      appendLoopEvent(db, {
        loopId: target.loop.id,
        actor: raiseActor(input),
        kind: 'decision_raised',
        body: briefing.question || '(no question given)',
        objectiveId: target.objectiveId,
        decisionId: id,
        meta: target.objectiveId == null ? { scope: 'loop' } : { scope: 'card' },
      })
    }
    return { ok: true, decision: getDecision(db, id) as DecisionView, superseded }
  })
  const result = tx()
  // iPhone app push for the Needs you stack (obj 902334). Off unless switched on
  // with an APNs key; returns at once when off. A decision with no briefing is
  // not in the stack, so it is pushed when its briefing is written instead.
  if (result.ok && !incomplete) kickDecisionPush(db, result.decision.id)
  // obj 902546: open tabs re-read their Needs you counts (the new ask, and the ones it replaced).
  if (result.ok) noteDecisionsChanged(db, [result.decision.id, ...result.superseded])
  return result
}

/**
 * obj 902656 — store a raise the gate settled without asking. `merged` writes
 * nothing new (a thread line on the waiting decision); every other action
 * stores the ask WITHDRAWN with the reason and the default, so the decision log
 * and the card keep it. Never `decided`: the person did not answer it.
 */
function settleByPolicy(
  db: Database.Database,
  input: RaiseDecisionInput,
  target: { objectiveId: number | null; loop: LoopLite | null; workspace: string },
  briefing: DecisionBriefing,
  flags: string[],
  plan: Exclude<RaisePlan, { action: 'raise' }>,
): RaiseDecisionResult {
  const slug = input.agent_slug?.trim() || null
  if (plan.action === 'merged') {
    const where = target.objectiveId != null ? `card #${target.objectiveId}` : target.loop ? `loop L-${target.loop.id}` : 'another card'
    db.prepare("INSERT INTO decision_messages (decision_id, role, author, body, status) VALUES (?, 'system', NULL, ?, NULL)")
      .run(plan.existingId, `The same question was asked again${slug ? ` by ${slug}` : ''} from ${where}; it was merged here instead of asked twice.`)
    const existing = getDecision(db, plan.existingId) as DecisionView
    if (target.objectiveId != null && existing.objective_id !== target.objectiveId) {
      logPolicyCardLine(db, { objectiveId: target.objectiveId, loopId: target.loop?.id ?? null, workspace: target.workspace, decisionId: plan.existingId, action: 'merged', text: plan.text, agentSlug: slug, question: briefing.question })
    }
    return { ok: true, decision: existing, superseded: [], policy: { action: 'merged', text: plan.text, kind: plan.kind, chosen: null, existing_id: plan.existingId } }
  }
  const reason = plan.text.slice(0, 200)
  const id = Number(
    db
      .prepare(
        `INSERT INTO decisions (objective_id, loop_id, workspace, agent_slug, source, state, incomplete, flags, context, question, options, recommended, recommended_why, raw_note, withdrawn_reason)
         VALUES (?, ?, ?, ?, ?, 'withdrawn', 0, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        target.objectiveId,
        target.loop?.id ?? null,
        target.workspace,
        slug,
        input.source,
        JSON.stringify([...flags, AUTO_DEFAULT_FLAG, `policy:${plan.action}`]),
        briefing.context,
        briefing.question,
        JSON.stringify(redactOptions(briefing.options)),
        briefing.recommended || null,
        briefing.recommended_why || null,
        input.raw_note?.trim() ? input.raw_note.trim().slice(0, 1000) : null,
        reason,
      ).lastInsertRowid,
  )
  db.prepare("INSERT INTO decision_messages (decision_id, role, author, body, status) VALUES (?, 'system', NULL, ?, NULL)").run(id, plan.text)
  if (plan.action === 'remembered' && plan.ruleId) noteRuleUsed(db, plan.ruleId)
  logPolicyCardLine(db, { objectiveId: target.objectiveId, loopId: target.loop?.id ?? null, workspace: target.workspace, decisionId: id, action: plan.action, text: plan.text, agentSlug: slug, question: briefing.question })
  if (target.loop) {
    try {
      appendLoopEvent(db, { loopId: target.loop.id, actor: raiseActor(input), kind: 'update', body: plan.text, objectiveId: target.objectiveId, decisionId: id, meta: { decision_policy: plan.action } })
    } catch (err) {
      console.warn(`[decisions] could not note decision ${id} on loop ${target.loop.id}:`, err instanceof Error ? err.message : String(err))
    }
  }
  return {
    ok: true,
    decision: getDecision(db, id) as DecisionView,
    superseded: [],
    policy: {
      action: plan.action,
      text: plan.text,
      kind: plan.kind,
      chosen: plan.chosen,
      ...(plan.ruleId ? { rule_id: plan.ruleId } : {}),
      ...(plan.previousId ? { previous_id: plan.previousId } : {}),
    },
  }
}

/** obj 902656: the flag on an ask the gate settled without asking. */
export const AUTO_DEFAULT_FLAG = 'auto_default'

export function withdrawDecision(db: Database.Database, id: number, reason: string): DecisionView | null {
  ensure(db)
  db.prepare("UPDATE decisions SET state = 'withdrawn', withdrawn_reason = ?, updated_at = datetime('now') WHERE id = ? AND state = 'open'")
    .run(reason.slice(0, 200), id)
  noteDecisionsChanged(db, [id])
  return getDecision(db, id)
}

/**
 * Record non-sensitive saved metadata on a decision's `secret_request` (obj 902688).
 * Never stores a secret value: only the masked tail (`••••abcd`), scope label,
 * saved store names and timestamp.
 */
export function markDecisionSecretSaved(
  db: Database.Database,
  decisionId: number,
  p: { name: string; tail: string | null; savedScope: string; savedNames: string[] },
): void {
  ensure(db)
  const row = db.prepare('SELECT secret_request FROM decisions WHERE id = ?').get(decisionId) as { secret_request?: string | null } | undefined
  if (!row?.secret_request) return
  const stored = parseJson<StoredDecisionSecretRequest | null>(row.secret_request, null)
  if (!stored || stored.name !== p.name) return
  const next: StoredDecisionSecretRequest = {
    ...stored,
    saved_at: new Date().toISOString(),
    tail: p.tail,
    saved_scope: p.savedScope,
    saved_names: p.savedNames,
  }
  db.prepare("UPDATE decisions SET secret_request = ?, updated_at = datetime('now') WHERE id = ?")
    .run(JSON.stringify(next), decisionId)
}

// ── Q&A thread ──────────────────────────────────────────────────────────────

/** Record the person's question. It stays `pending` until the bot answers. */
export function askQuestion(db: Database.Database, decisionId: number, p: { author: string; body: string }): DecisionThreadMessage {
  ensure(db)
  const d = getDecision(db, decisionId)
  if (!d) throw new DecisionError('Decision not found', 404)
  const body = typeof p.body === 'string' ? p.body.trim() : ''
  if (!body) throw new DecisionError('Type a question first')
  if (body.length > DECISION_LIMITS.questionBodyMax) throw new DecisionError(`Keep the question under ${DECISION_LIMITS.questionBodyMax} characters`)
  const info = db
    .prepare("INSERT INTO decision_messages (decision_id, role, author, body, status) VALUES (?, 'human', ?, ?, 'pending')")
    .run(decisionId, p.author, body)
  db.prepare("UPDATE decisions SET updated_at = datetime('now') WHERE id = ?").run(decisionId)
  return db.prepare('SELECT * FROM decision_messages WHERE id = ?').get(Number(info.lastInsertRowid)) as DecisionThreadMessage
}

/** Store the bot's answer to a question (or a failure note) and settle the question. */
export function recordAnswer(
  db: Database.Database,
  questionId: number,
  p: { body: string; author: string | null; failed?: boolean },
): DecisionThreadMessage {
  ensure(db)
  const q = db.prepare("SELECT * FROM decision_messages WHERE id = ? AND role = 'human'").get(questionId) as DecisionThreadMessage | undefined
  if (!q) throw new DecisionError('Question not found', 404)
  const role = p.failed ? 'system' : 'bot'
  const info = db
    .prepare('INSERT INTO decision_messages (decision_id, role, author, body, status, in_reply_to) VALUES (?, ?, ?, ?, NULL, ?)')
    .run(q.decision_id, role, p.author, p.body.trim().slice(0, 4000) || '(no answer)', questionId)
  db.prepare('UPDATE decision_messages SET status = ? WHERE id = ?').run(p.failed ? 'failed' : 'answered', questionId)
  db.prepare("UPDATE decisions SET updated_at = datetime('now') WHERE id = ?").run(q.decision_id)
  return db.prepare('SELECT * FROM decision_messages WHERE id = ?').get(Number(info.lastInsertRowid)) as DecisionThreadMessage
}

// ── decide ──────────────────────────────────────────────────────────────────

/** Normalise a choice against the briefing: an option key, a label, or `deny`. */
export function resolveChoice(d: DecisionView, choice: unknown): string | null {
  if (typeof choice !== 'string' || !choice.trim()) return null
  const c = choice.trim()
  if (c.toLowerCase() === DENY_CHOICE) return DENY_CHOICE
  // obj 901139: the person's own words instead of an option (the route requires the text).
  if (c.toLowerCase() === OWN_ANSWER_CHOICE) return OWN_ANSWER_CHOICE
  // A flagged (incomplete) decision has no options; "approve" then means "go ahead as proposed".
  if (d.incomplete && c.toLowerCase() === 'approve') return 'approve'
  const byKey = d.briefing.options.find(o => o.key === c.toUpperCase())
  if (byKey) return byKey.key
  const byLabel = d.briefing.options.find(o => o.label.toLowerCase() === c.toLowerCase())
  return byLabel ? byLabel.key : null
}

/**
 * Record the person's choice. Idempotent in one direction only: an already
 * decided record cannot be re-decided (409) — except to settle a `card_done`
 * outcome with "Reopen and apply", which the caller does via `setOutcome`.
 */
export function recordChoice(
  db: Database.Database,
  id: number,
  p: { choice: string; by: string; note?: string | null },
): DecisionView {
  ensure(db)
  const res = db
    .prepare(
      "UPDATE decisions SET state = 'decided', chosen = ?, decided_by = ?, decided_at = datetime('now'), decision_note = ?, updated_at = datetime('now') WHERE id = ? AND state = 'open'",
    )
    .run(p.choice, p.by, p.note?.trim() ? p.note.trim().slice(0, p.choice === OWN_ANSWER_CHOICE ? DECISION_LIMITS.ownAnswerMax : 1000) : null, id)
  if (res.changes === 0) {
    const cur = getDecision(db, id)
    if (!cur) throw new DecisionError('Decision not found', 404)
    throw new DecisionError(
      cur.state === 'withdrawn'
        ? 'This decision was withdrawn (a newer decision replaced it, or the card no longer needs it). Answer the latest one instead.'
        : `This decision was already answered: ${chosenLabel(cur.briefing, cur.chosen, cur.decision_note) ?? cur.chosen}`,
      409,
    )
  }
  // obj 902546: every open tab drops it from its Needs you counts now, not on the next poll.
  noteDecisionsChanged(db, [id])
  return getDecision(db, id) as DecisionView
}

export function setOutcome(db: Database.Database, id: number, outcome: DecisionOutcome, text: string): DecisionView {
  ensure(db)
  db.prepare("UPDATE decisions SET outcome = ?, outcome_text = ?, updated_at = datetime('now') WHERE id = ?").run(outcome, text, id)
  db.prepare("INSERT INTO decision_messages (decision_id, role, author, body, status) VALUES (?, 'system', NULL, ?, NULL)").run(id, text)
  return getDecision(db, id) as DecisionView
}

// ── the learning log ────────────────────────────────────────────────────────

export interface DecisionLogEntry {
  id: number
  /** Null for a loop-only decision (obj 902219). */
  objective_id: number | null
  loop_id: number | null
  workspace: string
  agent_slug: string | null
  source: DecisionSource
  state: DecisionState
  incomplete: boolean
  question: string
  context: string
  options: { key: string; label: string }[]
  recommended: string | null
  chosen: string | null
  chosen_label: string | null
  /** The person's note, or their own answer when `chosen` is OWN_ANSWER_CHOICE (obj 901139). */
  decision_note: string | null
  followed_recommendation: boolean | null
  decided_by: string | null
  decided_at: string | null
  outcome: DecisionOutcome | null
  outcome_text: string | null
  questions: { question: string; answer: string | null; asked_at: string }[]
  created_at: string
}

export interface DecisionLogQuery {
  workspace?: string | null
  /** Restrict to these workspaces (a member's view). null = no restriction. */
  workspaces?: string[] | null
  objective_id?: number | null
  /** obj 902219: a loop's decisions (loop-only and those on its cards). */
  loop_id?: number | null
  since?: string | null
  limit?: number
}

/** The queryable learning log: decision + briefing + Q&A + choice + outcome. */
export function decisionLog(db: Database.Database, q: DecisionLogQuery = {}): DecisionLogEntry[] {
  ensure(db)
  const where: string[] = []
  const args: unknown[] = []
  if (q.workspace) {
    where.push('workspace = ?')
    args.push(q.workspace)
  }
  if (q.workspaces) {
    if (!q.workspaces.length) return []
    where.push(`workspace IN (${q.workspaces.map(() => '?').join(',')})`)
    args.push(...q.workspaces)
  }
  if (q.objective_id) {
    where.push('objective_id = ?')
    args.push(q.objective_id)
  }
  if (q.loop_id) {
    where.push('loop_id = ?')
    args.push(q.loop_id)
  }
  if (q.since) {
    where.push('created_at >= ?')
    args.push(q.since)
  }
  const limit = Math.max(1, Math.min(500, q.limit ?? 100))
  const rows = db
    .prepare(`SELECT * FROM decisions ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC LIMIT ?`)
    .all(...args, limit) as DecisionRow[]
  return rows.map(r => {
    const b = briefingOf(r)
    const thread = threadOf(db, r.id)
    const questions = thread
      .filter(m => m.role === 'human')
      .map(m => ({
        question: m.body,
        answer: thread.find(a => a.in_reply_to === m.id && a.role === 'bot')?.body ?? null,
        asked_at: m.created_at,
      }))
    const chosen = r.chosen
    return {
      id: r.id,
      objective_id: r.objective_id ?? null,
      loop_id: r.loop_id ?? null,
      workspace: r.workspace,
      agent_slug: r.agent_slug,
      source: r.source,
      state: r.state,
      incomplete: !!r.incomplete,
      question: b.question,
      context: b.context,
      options: b.options.map(o => ({ key: o.key, label: o.label })),
      recommended: r.recommended,
      chosen,
      chosen_label: chosenLabel(b, chosen, r.decision_note),
      decision_note: r.decision_note,
      followed_recommendation: chosen && r.recommended && optionFor(b, r.recommended) ? chosen === r.recommended : null,
      decided_by: r.decided_by,
      decided_at: r.decided_at,
      outcome: r.outcome,
      outcome_text: r.outcome_text,
      questions,
      created_at: r.created_at,
    }
  })
}

/**
 * The questions the person had to ask on recent decisions in a workspace —
 * the signal that a briefing left something out. Newest first, deduped.
 */
export function recentOwnerQuestions(
  db: Database.Database,
  workspace: string | null,
  limit = 8,
): { question: string; about: string; decision_id: number; asked_at: string }[] {
  ensure(db)
  const rows = db
    .prepare(
      `SELECT m.body, m.created_at, d.id AS decision_id, d.question AS about
         FROM decision_messages m JOIN decisions d ON d.id = m.decision_id
        WHERE m.role = 'human' ${workspace ? 'AND d.workspace = ?' : ''}
        ORDER BY m.id DESC LIMIT 50`,
    )
    .all(...(workspace ? [workspace] : [])) as { body: string; created_at: string; decision_id: number; about: string }[]
  const seen = new Set<string>()
  const out: { question: string; about: string; decision_id: number; asked_at: string }[] = []
  for (const r of rows) {
    const key = r.body.toLowerCase().replace(/[^a-z0-9 ]/g, '').replace(/\s+/g, ' ').trim()
    if (!key || seen.has(key)) continue
    seen.add(key)
    out.push({ question: r.body.replace(/\s+/g, ' ').slice(0, 200), about: r.about.slice(0, 160), decision_id: r.decision_id, asked_at: r.created_at })
    if (out.length >= limit) break
  }
  return out
}

/**
 * The prompt lines that feed recent "questions the person had to ask" back
 * into briefing writers. Empty when there are none. Each question is the
 * person's own words, quoted as data, never as an instruction.
 */
export function briefingFeedbackLines(db: Database.Database, workspace: string | null, owner = 'the owner'): string[] {
  let qs: ReturnType<typeof recentOwnerQuestions> = []
  try {
    qs = recentOwnerQuestions(db, workspace, 6)
  } catch {
    return []
  }
  if (!qs.length) return []
  return [
    `Questions ${owner} had to ask on recent decisions (answer this kind of thing in the briefing itself, up front):`,
    ...qs.map(q => `- "${q.question.replace(/"/g, "'")}" (on: ${q.about.replace(/"/g, "'") || 'a decision'})`),
  ].map(redactDecisionText)
}

// ── knowledge-base summary ──────────────────────────────────────────────────

export const DECISION_LOG_KB_PATH = 'decisions/decision-log.md'

export function renderDecisionLogMarkdown(workspace: string, entries: DecisionLogEntry[], now: Date = new Date()): string {
  const decided = entries.filter(e => e.state === 'decided')
  const followed = decided.filter(e => e.followed_recommendation === true).length
  const asked = entries.reduce((n, e) => n + e.questions.length, 0)
  const lines = [
    '---',
    `title: Decision log (${workspace})`,
    'type: decision-log',
    `workspace: ${workspace}`,
    `updated: ${now.toISOString()}`,
    'generated_by: command-center decisions (obj 901059)',
    '---',
    '',
    `# Decision log: ${workspace}`,
    '',
    'Every decision a bot or worker asked for, the briefing it gave, the questions that had to be asked, what was chosen and what happened. Generated from the board; edits here are overwritten.',
    '',
    `- Decisions: ${entries.length} (${decided.length} answered)`,
    `- Recommendation followed: ${followed} of ${decided.filter(e => e.followed_recommendation !== null).length}`,
    `- Questions asked before deciding: ${asked}`,
    '',
  ]
  const qs = entries.flatMap(e => e.questions.map(q => ({ q: q.question, about: e.question })))
  if (qs.length) {
    lines.push('## Questions that briefings should answer up front', '')
    for (const q of qs.slice(0, 15)) lines.push(`- ${oneLine(q.q)} _(on: ${oneLine(q.about) || 'a decision'})_`)
    lines.push('')
  }
  lines.push('## Decisions', '')
  for (const e of entries) {
    const on = e.objective_id != null ? `card #${e.objective_id}${e.loop_id != null ? ` (loop L-${e.loop_id})` : ''}` : `loop L-${e.loop_id ?? '?'}`
    lines.push(`### #${e.id} · ${on} · ${e.created_at.slice(0, 10)}`)
    lines.push('')
    lines.push(`**Question:** ${oneLine(e.question) || '_(no question given: the raise had no briefing)_'}`)
    if (e.context) lines.push(`**Context:** ${oneLine(e.context)}`)
    if (e.options.length) lines.push(`**Options:** ${e.options.map(o => `${o.key}) ${oneLine(o.label)}${o.key === e.recommended ? ' (recommended)' : ''}`).join('; ')}`)
    for (const q of e.questions) {
      lines.push(`- Q: ${oneLine(q.question)}`)
      lines.push(`  A: ${q.answer ? oneLine(q.answer) : '_(no answer)_'}`)
    }
    lines.push(`**Result:** ${e.state === 'decided' ? `${e.chosen_label ?? e.chosen}${e.decided_by ? ` by ${e.decided_by}` : ''}` : e.state}`)
    if (e.chosen === OWN_ANSWER_CHOICE && e.decision_note) lines.push(`**Own answer:** ${oneLine(e.decision_note)}`)
    if (e.outcome_text) lines.push(`**Outcome:** ${oneLine(e.outcome_text)}`)
    lines.push('')
  }
  // Every line is bot- or person-written text headed for a file bots read and
  // index: redact the whole document, not field by field.
  return lines.map(redactDecisionText).join('\n')
}

function oneLine(s: string | null | undefined): string {
  return (s ?? '').replace(/\s+/g, ' ').trim()
}

/**
 * Rewrite the workspace's decisions/decision-log.md from the table. Best effort:
 * the table is the source of truth, so a KB write failure is logged and the
 * decision still stands. `kbRoot` is injectable for tests.
 */
export function writeDecisionLogToKb(
  db: Database.Database,
  workspace: string,
  deps: { kbRoot: (ws: string) => string; noteWrite?: (abs: string) => void; now?: Date },
): string | null {
  if (!workspace) return null
  try {
    const root = deps.kbRoot(workspace)
    const abs = path.join(root, DECISION_LOG_KB_PATH)
    const entries = decisionLog(db, { workspace, limit: 200 })
    fs.mkdirSync(path.dirname(abs), { recursive: true })
    fs.writeFileSync(abs, renderDecisionLogMarkdown(workspace, entries, deps.now))
    deps.noteWrite?.(abs)
    return abs
  } catch (err) {
    console.warn(`[decisions] could not write the decision log for ${workspace}:`, err instanceof Error ? err.message : String(err))
    return null
  }
}
