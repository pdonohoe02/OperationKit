/**
 * The loop lifecycle (obj 902217, docs/design/LOOPS.md §4, §10.2).
 *
 *            bot: mark complete            person: close
 *   open ───────────────────────▶ review ────────────────▶ closed
 *    ▲  ◀───────────────────────    │
 *    │      person: send back       │ person: drop
 *    │                              ▼
 *    └──── person: reopen ──────── dropped  (also from open)
 *
 * `completeLoop` is the owner bot's only state change, and it refuses while a
 * linked card is still queued or running, while an open decision sits on the
 * loop or a linked card, without a summary, or without one outcome line per
 * part of the goal. A card that is not finished but not needed any more must be
 * cancelled or unlinked first, so the review shows the truth.
 *
 * Close, send back, drop and reopen are a PERSON's: an admin of the loop's
 * workspace (an install admin is one everywhere) or the person who asked
 * (owner-approved default, design §14 q1). Never a bot, never the system, never
 * an agent key (the REST card adds "signed in in the browser" on top). Each is a
 * loop event plus an `activity_log` row (`metadata.kind = 'loop_<action>'`).
 * Nothing auto-closes a loop that shipped a change. obj 902832: the owner bot may
 * complete a loop whose cards shipped NOTHING as "Completed (FYI)" (archived at
 * once; the server checks the cards itself), and the person who closed a loop
 * may undo it for a few minutes (`close-cards.ts`).
 */
import type Database from 'better-sqlite3'
import { loopTransition, type LoopAction, type LoopOutcome, type LoopRow } from '../../../../shared/loops.js'
import { LoopError, requiredText, optionalText, nowIso, requireLoop, NOTE_MAX, SUMMARY_MAX, type LoopActor } from './core.js'
import { appendLoopEvent } from './events.js'
import { ensurePersonAskSql, hasNewerAskingRun, liveCardDecisionSql, personAnswerableSql } from '../decisions.js'

type Db = Database.Database

/** Card statuses that are still queued or running: "mark complete" waits for them. */
export const UNFINISHED_CARD_STATUSES = ['queue', 'planning', 'working', 'ai_review'] as const

const MAX_OUTCOMES = 20
const CRITERION_MAX = 500
const EVIDENCE_MAX = 2000
const MAX_REFS = 50

function refuseTransition(loop: LoopRow, action: LoopAction): never {
  throw new LoopError('invalid_transition', `Cannot ${action.replace('_', ' ')} L-${loop.id}: it is ${loop.state}`, { state: loop.state, action })
}

function parseOutcomes(raw: unknown): LoopOutcome[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new LoopError('invalid_input', 'outcomes must list one line per part of the goal: [{criterion, evidence}]')
  }
  if (raw.length > MAX_OUTCOMES) throw new LoopError('invalid_input', `At most ${MAX_OUTCOMES} outcome lines`)
  return raw.map((o, i): LoopOutcome => {
    if (!o || typeof o !== 'object') throw new LoopError('invalid_input', `outcomes[${i}] must be {criterion, evidence}`)
    const r = o as Record<string, unknown>
    const out: LoopOutcome = {
      criterion: requiredText(r.criterion, `outcomes[${i}].criterion`, CRITERION_MAX),
      evidence: requiredText(r.evidence, `outcomes[${i}].evidence`, EVIDENCE_MAX),
    }
    if (r.card_ids != null) {
      if (!Array.isArray(r.card_ids) || r.card_ids.length > MAX_REFS || !r.card_ids.every(n => Number.isSafeInteger(n) && (n as number) > 0)) {
        throw new LoopError('invalid_input', `outcomes[${i}].card_ids must be card numbers`)
      }
      out.card_ids = r.card_ids as number[]
    }
    if (r.pr_urls != null) {
      if (!Array.isArray(r.pr_urls) || r.pr_urls.length > MAX_REFS || !r.pr_urls.every(u => typeof u === 'string' && /^https:\/\/\S{1,500}$/.test(u))) {
        throw new LoopError('invalid_input', `outcomes[${i}].pr_urls must be https links`)
      }
      out.pr_urls = r.pr_urls as string[]
    }
    return out
  })
}

function tableHasColumn(db: Db, table: string, col: string): boolean {
  try {
    return (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).some(c => c.name === col)
  } catch {
    return false
  }
}

/**
 * Open decisions on the loop itself (once card 3 adds `decisions.loop_id`) or on any linked card.
 * obj 902432: `personOnly` keeps only REAL decisions (what makes a loop "Needs
 * you"); without it every open decision counts (what blocks "mark complete").
 * obj 902783: card decisions follow current `loop_cards` membership (so a card
 * unlinked/moved out of a loop never leaves a stale count behind), and
 * `personOnly` applies the same live-card / live-loop rule as Needs you
 * (`liveCardDecisionSql` + `hasNewerAskingRun`) so loop badges never count
 * stale decisions on finished/cancelled/deleted cards.
 */
export function openDecisionIdsForLoop(db: Db, loopId: number, opts: { personOnly?: boolean } = {}): number[] {
  if (!tableHasColumn(db, 'decisions', 'objective_id')) return []
  const hasLoopCol = tableHasColumn(db, 'decisions', 'loop_id')
  const onLoop = hasLoopCol ? ' OR (d.objective_id IS NULL AND d.loop_id = @loop)' : ''
  if (!opts.personOnly) {
    return (db.prepare(
      `SELECT d.id FROM decisions d
       WHERE d.state = 'open'
         AND (d.objective_id IN (SELECT objective_id FROM loop_cards WHERE loop_id = @loop)${onLoop})
       ORDER BY d.id`,
    ).all({ loop: loopId }) as Array<{ id: number }>).map(r => r.id)
  }
  ensurePersonAskSql(db)
  const hasObj = tableHasColumn(db, 'objectives', 'id')
  const hasStatus = hasObj && tableHasColumn(db, 'objectives', 'status')
  const hasRoutine = hasObj && tableHasColumn(db, 'objectives', 'routine_id')
  const objJoin = hasObj ? 'LEFT JOIN objectives o ON o.id = d.objective_id' : ''
  const loopJoin = hasLoopCol ? 'LEFT JOIN loops l ON l.id = d.loop_id' : ''
  const cardLive = hasObj ? liveCardDecisionSql(db, 'o') : '1=1'
  const loopLive = hasLoopCol ? "l.state IN ('open', 'review')" : '1=1'
  const liveClause = `((d.objective_id IS NOT NULL AND ${cardLive}) OR (d.objective_id IS NULL AND ${loopLive}))`
  const rows = db.prepare(
    `SELECT d.id, d.objective_id${hasStatus ? ', o.status AS card_status' : ''}${hasRoutine ? ', o.routine_id AS card_routine_id' : ''}
       FROM decisions d ${objJoin} ${loopJoin}
      WHERE d.state = 'open'
        AND (d.objective_id IN (SELECT objective_id FROM loop_cards WHERE loop_id = @loop)${onLoop})
        AND ${personAnswerableSql('d')}
        AND ${liveClause}
      ORDER BY d.id`,
  ).all({ loop: loopId }) as Array<{ id: number; objective_id: number | null; card_status?: string | null; card_routine_id?: number | null }>
  return rows
    .filter(r => !(r.objective_id != null && r.card_status === 'done' && hasNewerAskingRun(db, r.objective_id, r.card_routine_id ?? null)))
    .map(r => r.id)
}

export function unfinishedCardsForLoop(db: Db, loopId: number): Array<{ id: number; status: string }> {
  const marks = UNFINISHED_CARD_STATUSES.map(() => '?').join(', ')
  return db.prepare(
    `SELECT o.id, o.status FROM loop_cards lc JOIN objectives o ON o.id = lc.objective_id
     WHERE lc.loop_id = ? AND o.deleted_at IS NULL AND o.status IN (${marks}) ORDER BY o.id`,
  ).all(loopId, ...UNFINISHED_CARD_STATUSES) as Array<{ id: number; status: string }>
}

export interface CompleteLoopInput {
  actor: LoopActor
  summary: unknown
  outcomes: unknown
  /**
   * obj 902832 (L-27 C3 option A): complete as "Completed (FYI)". The loop is
   * archived (state `closed`, `completion_kind = 'fyi'`) and never waits in
   * Ready to close. Refused when a linked card shipped a change or still needs
   * a sign-off: the server checks that itself ({@link fyiRefusals}).
   */
  fyi?: unknown
}

/**
 * Why a loop may NOT be completed as FYI (obj 902832): every linked card that
 * has a pull request (any state: a PR is a change someone signs off), is still
 * waiting in `review`, or is not provably read-only on the server's own record
 * (`cardShippedNothing`). Empty = nothing shipped, FYI is allowed.
 */
export function fyiRefusals(db: Db, loopId: number, cardShippedNothing: (cardId: number) => boolean): Array<{ id: number; reason: string }> {
  const cards = db.prepare(
    `SELECT o.id, o.status, o.create_pr, o.pr_number, o.pr_url FROM loop_cards lc JOIN objectives o ON o.id = lc.objective_id
      WHERE lc.loop_id = ? AND o.deleted_at IS NULL ORDER BY o.id`,
  ).all(loopId) as Array<{ id: number; status: string; create_pr: number | null; pr_number: number | null; pr_url: string | null }>
  const hasPrRow = db.prepare('SELECT 1 FROM objective_prs WHERE objective_id = ? LIMIT 1')
  const out: Array<{ id: number; reason: string }> = []
  for (const c of cards) {
    if (c.status === 'cancelled') continue
    if (c.pr_number != null || (typeof c.pr_url === 'string' && c.pr_url.trim() !== '') || hasPrRow.get(c.id)) {
      out.push({ id: c.id, reason: 'has a pull request' })
    } else if (c.status === 'review') {
      out.push({ id: c.id, reason: 'is waiting for a sign-off' })
    } else {
      let clean = false
      try { clean = cardShippedNothing(c.id) } catch { clean = false }
      if (!clean) out.push({ id: c.id, reason: 'may have written, sent or spent something outside itself' })
    }
  }
  return out
}

/**
 * open → review. The owner bot only. With `fyi` (obj 902832): open → closed as
 * "Completed (FYI)"; `cardShippedNothing` is the server's own read-only check
 * per card (no default = every card counts as having shipped, so FYI is refused).
 */
export function completeLoop(db: Db, loopId: number, input: CompleteLoopInput, cardShippedNothing: (cardId: number) => boolean = () => false): LoopRow {
  return db.transaction((): LoopRow => {
    const loop = requireLoop(db, loopId)
    const a = input.actor
    if (a.type !== 'bot' || a.slug !== loop.owner_bot) {
      throw new LoopError('not_owner', `Only the owner bot (${loop.owner_bot}) marks L-${loop.id} complete`)
    }
    if (loopTransition('complete', loop.state) == null) refuseTransition(loop, 'complete')
    const summary = requiredText(input.summary, 'summary', SUMMARY_MAX)
    const outcomes = parseOutcomes(input.outcomes)
    const running = unfinishedCardsForLoop(db, loop.id)
    if (running.length) {
      throw new LoopError(
        'cards_running',
        `L-${loop.id} still has unfinished cards: ${running.map(c => `#${c.id} (${c.status})`).join(', ')}. Finish, cancel or unlink them first.`,
        { card_ids: running.map(c => c.id) },
      )
    }
    const decisions = openDecisionIdsForLoop(db, loop.id)
    if (decisions.length) {
      throw new LoopError('open_decisions', `L-${loop.id} has open decisions: ${decisions.map(d => `#${d}`).join(', ')}. They need an answer first.`, { decision_ids: decisions })
    }
    const at = nowIso()
    if (input.fyi != null && typeof input.fyi !== 'boolean') throw new LoopError('invalid_input', 'fyi must be true or false')
    if (input.fyi === true) {
      const shipped = fyiRefusals(db, loop.id, cardShippedNothing)
      if (shipped.length) {
        throw new LoopError(
          'fyi_not_allowed',
          `L-${loop.id} cannot be completed as FYI: ${shipped.map(c => `#${c.id} ${c.reason}`).join('; ')}. Mark it complete the normal way so a person signs it off.`,
          { card_ids: shipped.map(c => c.id) },
        )
      }
      db.prepare(
        `UPDATE loops SET state = 'closed', completion_kind = 'fyi', completed_at = ?, completion_summary = ?, completion_outcomes = ?,
           closed_at = ?, closed_by_user_id = NULL, close_note = NULL, updated_at = ? WHERE id = ?`,
      ).run(at, summary, JSON.stringify(outcomes), at, at, loop.id)
      appendLoopEvent(db, { loopId: loop.id, actor: a, kind: 'marked_complete', body: summary, at, meta: { outcomes, fyi: true } })
      return requireLoop(db, loop.id)
    }
    db.prepare("UPDATE loops SET state = 'review', completion_kind = NULL, completed_at = ?, completion_summary = ?, completion_outcomes = ?, updated_at = ? WHERE id = ?")
      .run(at, summary, JSON.stringify(outcomes), at, loop.id)
    appendLoopEvent(db, { loopId: loop.id, actor: a, kind: 'marked_complete', body: summary, at, meta: { outcomes } })
    return requireLoop(db, loop.id)
  })()
}

// ── a person's actions ───────────────────────────────────────────────────────

/**
 * May this person close, send back, drop or reopen this loop? An install
 * admin, an admin of the loop's workspace, or the person who asked.
 */
export function mayPersonCloseLoop(db: Db, loop: Pick<LoopRow, 'workspace' | 'requested_by_user_id'>, userId: number): boolean {
  if (!Number.isInteger(userId) || userId <= 0) return false
  if (loop.requested_by_user_id != null && loop.requested_by_user_id === userId) return true
  const install = db.prepare("SELECT 1 FROM users WHERE id = ? AND role = 'admin'").get(userId)
  if (install) return true
  return !!db.prepare("SELECT 1 FROM user_workspaces WHERE user_id = ? AND workspace = ? AND role = 'admin'").get(userId, loop.workspace)
}

function requireClosingPerson(db: Db, loop: LoopRow, a: LoopActor, action: LoopAction): number {
  if (a.type !== 'person') {
    throw new LoopError('not_allowed', `Only a person may ${action.replace('_', ' ')} a loop; a bot raises a decision instead`)
  }
  if (a.keyId != null) throw new LoopError('not_allowed', `An agent key may not ${action.replace('_', ' ')} a loop`)
  if (!mayPersonCloseLoop(db, loop, a.userId)) {
    throw new LoopError('not_allowed', `Only an admin of ${loop.workspace} or the person who asked may ${action.replace('_', ' ')} L-${loop.id}`)
  }
  return a.userId
}

type PersonLoopAction = 'close' | 'send_back' | 'drop' | 'reopen'

const ACTIVITY_TITLE: Record<PersonLoopAction, string> = {
  close: 'Loop closed',
  send_back: 'Loop sent back',
  drop: 'Loop dropped',
  reopen: 'Loop reopened',
}

const ACTIVITY_KIND: Record<PersonLoopAction, string> = {
  close: 'loop_closed',
  send_back: 'loop_sent_back',
  drop: 'loop_dropped',
  reopen: 'loop_reopened',
}

function logActivity(db: Db, loop: LoopRow, action: PersonLoopAction, userId: number, note: string | null): void {
  try {
    db.prepare(
      `INSERT INTO activity_log (project, workspace, event_type, title, detail, metadata)
       VALUES ('operationkit', ?, 'decision', ?, ?, ?)`,
    ).run(
      loop.workspace,
      `${ACTIVITY_TITLE[action]}: L-${loop.id} ${loop.title}`.slice(0, 300),
      note,
      JSON.stringify({ kind: ACTIVITY_KIND[action], loop_id: loop.id, user_id: userId }),
    )
  } catch {
    /* the state change and its loop event are written; the feed line is best-effort */
  }
}

export interface PersonActionInput {
  actor: LoopActor
  note?: unknown
  /** Extra facts for the event (close: which linked cards it marked done, obj 902832). */
  meta?: Record<string, unknown>
}

/** May this actor close this loop now? Throws the same refusals `closeLoop` does (obj 902832: checked before any card moves). */
export function assertPersonMayClose(db: Db, loop: LoopRow, actor: LoopActor): void {
  requireClosingPerson(db, loop, actor, 'close')
  if (loopTransition('close', loop.state) == null) refuseTransition(loop, 'close')
}

/** review → closed. Note optional. */
export function closeLoop(db: Db, loopId: number, input: PersonActionInput): LoopRow {
  const note = optionalText(input.note, 'note', NOTE_MAX)
  return db.transaction((): LoopRow => {
    const loop = requireLoop(db, loopId)
    const userId = requireClosingPerson(db, loop, input.actor, 'close')
    if (loopTransition('close', loop.state) == null) refuseTransition(loop, 'close')
    const at = nowIso()
    db.prepare("UPDATE loops SET state = 'closed', closed_at = ?, closed_by_user_id = ?, close_note = ?, updated_at = ? WHERE id = ?")
      .run(at, userId, note, at, loop.id)
    appendLoopEvent(db, { loopId: loop.id, actor: input.actor, kind: 'closed', body: note, at, meta: input.meta ?? null })
    logActivity(db, loop, 'close', userId, note)
    return requireLoop(db, loop.id)
  })()
}

/** review → open. Note REQUIRED: it is what the owner bot is woken with. */
export function sendBackLoop(db: Db, loopId: number, input: PersonActionInput): LoopRow {
  const note = requiredText(input.note, 'note', NOTE_MAX)
  return db.transaction((): LoopRow => {
    const loop = requireLoop(db, loopId)
    const userId = requireClosingPerson(db, loop, input.actor, 'send_back')
    if (loopTransition('send_back', loop.state) == null) refuseTransition(loop, 'send_back')
    const at = nowIso()
    db.prepare(
      `UPDATE loops SET state = 'open', sent_back_count = sent_back_count + 1,
         completed_at = NULL, completion_summary = NULL, completion_outcomes = NULL, updated_at = ? WHERE id = ?`,
    ).run(at, loop.id)
    appendLoopEvent(db, {
      loopId: loop.id, actor: input.actor, kind: 'sent_back', body: note, at,
      meta: { round: loop.sent_back_count + 1, previous_completed_at: loop.completed_at },
    })
    logActivity(db, loop, 'send_back', userId, note)
    return requireLoop(db, loop.id)
  })()
}

/** open or review → dropped ("not doing this"). Note REQUIRED. */
export function dropLoop(db: Db, loopId: number, input: PersonActionInput): LoopRow {
  const note = requiredText(input.note, 'note', NOTE_MAX)
  return db.transaction((): LoopRow => {
    const loop = requireLoop(db, loopId)
    const userId = requireClosingPerson(db, loop, input.actor, 'drop')
    if (loopTransition('drop', loop.state) == null) refuseTransition(loop, 'drop')
    const at = nowIso()
    db.prepare("UPDATE loops SET state = 'dropped', closed_at = ?, closed_by_user_id = ?, close_note = ?, updated_at = ? WHERE id = ?")
      .run(at, userId, note, at, loop.id)
    appendLoopEvent(db, { loopId: loop.id, actor: input.actor, kind: 'dropped', body: note, at, meta: { from: loop.state } })
    logActivity(db, loop, 'drop', userId, note)
    return requireLoop(db, loop.id)
  })()
}

/** closed or dropped → open. Note optional. The old completion stays in the timeline. */
export function reopenLoop(db: Db, loopId: number, input: PersonActionInput): LoopRow {
  const note = optionalText(input.note, 'note', NOTE_MAX)
  return db.transaction((): LoopRow => {
    const loop = requireLoop(db, loopId)
    const userId = requireClosingPerson(db, loop, input.actor, 'reopen')
    if (loopTransition('reopen', loop.state) == null) refuseTransition(loop, 'reopen')
    const at = nowIso()
    db.prepare(
      `UPDATE loops SET state = 'open', closed_at = NULL, closed_by_user_id = NULL, close_note = NULL,
         completed_at = NULL, completion_summary = NULL, completion_outcomes = NULL, completion_kind = NULL, updated_at = ? WHERE id = ?`,
    ).run(at, loop.id)
    appendLoopEvent(db, { loopId: loop.id, actor: input.actor, kind: 'reopened', body: note, at, meta: { from: loop.state } })
    logActivity(db, loop, 'reopen', userId, note)
    return requireLoop(db, loop.id)
  })()
}
