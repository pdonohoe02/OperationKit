/**
 * Closing a loop also closes its linked review cards, and Undo (obj 902832,
 * L-27 A7). Before this a person signed off twice: the loop, then every one of
 * its cards still sitting in `review`.
 *
 * `loopCloseCards` splits the loop's linked `review` cards into the ones the
 * close will mark done and the ones that stay open, each with why. A card is
 * NEVER closed this way when it has a pull request that is not merged, a
 * failed (or blocked) AI review, an open decision or a blocker. Those are
 * listed to the person instead.
 *
 * `closeLoopWithCards` is still a PERSON's action (`closeLoop` checks who).
 * The cards move through the caller's `closeCard`, which on the server is the
 * ordinary status change (`runStatusChange`): every gate a click on Done runs
 * applies. `undoCloseLoop` puts the loop back in review and the cards this
 * close marked done back in `review`, within LOOP_CLOSE_UNDO_WINDOW_MS, for the
 * person who closed it.
 */
import type Database from 'better-sqlite3'
import { LOOP_CLOSE_UNDO_WINDOW_MS, loopTransition, type LoopCloseCard, type LoopCloseCards, type LoopRow } from '../../../../shared/loops.js'
import { LoopError, nowIso, parseDbTime, requireLoop, type LoopActor } from './core.js'
import { appendLoopEvent } from './events.js'
import { assertPersonMayClose, closeLoop } from './lifecycle.js'
import { logObjectiveAudit } from '../objective-audit.js'

type Db = Database.Database

/** One `closeCard` answer: `ok`, or why the card stayed open. */
export type CloseCardResult = { ok: true } | { ok: false; error: string }
export type CloseCardFn = (cardId: number) => Promise<CloseCardResult> | CloseCardResult

interface ReviewCardRow {
  id: number
  title: string
  pr_number: number | null
  pr_url: string | null
  ai_review_verdict: string | null
  has_blockers: number | null
}

function unmergedPr(db: Db, c: ReviewCardRow): boolean {
  const prs = db.prepare('SELECT state FROM objective_prs WHERE objective_id = ?').all(c.id) as Array<{ state: string }>
  if (prs.some(p => p.state !== 'merged')) return true
  // A PR on the card with no stored row: its state is unknown, so it is not "merged".
  const hasPointer = c.pr_number != null || (typeof c.pr_url === 'string' && c.pr_url.trim() !== '')
  return hasPointer && prs.length === 0
}

/** The loop's linked cards in `review`: which the close marks done, which stay open and why. */
export function loopCloseCards(db: Db, loopId: number): LoopCloseCards {
  const rows = db.prepare(
    `SELECT o.id, o.title, o.pr_number, o.pr_url, o.ai_review_verdict, o.has_blockers
       FROM loop_cards lc JOIN objectives o ON o.id = lc.objective_id
      WHERE lc.loop_id = ? AND o.deleted_at IS NULL AND o.status = 'review' ORDER BY o.id`,
  ).all(loopId) as ReviewCardRow[]
  const out: LoopCloseCards = { eligible: [], held: [] }
  const openDecision = db.prepare("SELECT 1 FROM decisions WHERE objective_id = ? AND state = 'open' LIMIT 1")
  for (const c of rows) {
    const reasons: string[] = []
    if (unmergedPr(db, c)) reasons.push('its pull request is not merged')
    if (c.ai_review_verdict === 'fail') reasons.push('its AI review failed')
    if (c.ai_review_verdict === 'blocked') reasons.push('its AI review could not check the work')
    if (openDecision.get(c.id)) reasons.push('it has an open decision')
    if (Number(c.has_blockers) > 0) reasons.push('it has a blocker')
    const card: LoopCloseCard = { id: c.id, title: c.title, reasons }
    if (reasons.length) out.held.push(card)
    else out.eligible.push(card)
  }
  return out
}

export interface CloseLoopWithCardsInput {
  actor: LoopActor
  note?: unknown
  /** Also mark the eligible review cards done. */
  closeReviewCards: boolean
}

export interface CloseLoopWithCardsResult {
  loop: LoopRow
  /** Cards this close marked done. */
  closed_cards: number[]
  /** Review cards that stayed open, with why (ineligible, or the status change was refused). */
  held_cards: LoopCloseCard[]
}

/** review → closed, and (when asked) the eligible linked review cards → done. */
export async function closeLoopWithCards(db: Db, loopId: number, input: CloseLoopWithCardsInput, closeCard: CloseCardFn): Promise<CloseLoopWithCardsResult> {
  // Who may close, and from which state, is checked BEFORE any card moves.
  assertPersonMayClose(db, requireLoop(db, loopId), input.actor)
  const plan = loopCloseCards(db, loopId)
  const closed: number[] = []
  const held: LoopCloseCard[] = [...plan.held]
  if (input.closeReviewCards) {
    for (const c of plan.eligible) {
      let r: CloseCardResult
      try { r = await closeCard(c.id) } catch (err) { r = { ok: false, error: (err as Error)?.message ?? 'could not be closed' } }
      if (r.ok) closed.push(c.id)
      else held.push({ ...c, reasons: [r.error] })
    }
  }
  const loop = closeLoop(db, loopId, {
    actor: input.actor,
    note: input.note,
    meta: { closed_cards: closed, held_cards: held.map(h => h.id), close_review_cards: input.closeReviewCards },
  })
  return { loop, closed_cards: closed, held_cards: held }
}

export interface UndoCloseResult {
  loop: LoopRow
  /** Cards put back in `review`. */
  restored_cards: number[]
}

/**
 * closed → review, for the person who closed it, within the undo window. The
 * cards that close marked done (and that are still done) go back to `review`.
 */
export function undoCloseLoop(db: Db, loopId: number, input: { actor: LoopActor; now?: number }): UndoCloseResult {
  return db.transaction((): UndoCloseResult => {
    const loop = requireLoop(db, loopId)
    const a = input.actor
    if (a.type !== 'person' || a.keyId != null) throw new LoopError('not_allowed', 'Only the person who closed a loop may undo it')
    if (loopTransition('undo_close', loop.state) == null || loop.completion_kind === 'fyi') {
      throw new LoopError('invalid_transition', `Cannot undo the close of L-${loop.id}: it is ${loop.state}`, { state: loop.state, action: 'undo_close' })
    }
    if (loop.closed_by_user_id !== a.userId) throw new LoopError('not_allowed', `Only the person who closed L-${loop.id} may undo it`)
    const closedMs = parseDbTime(loop.closed_at)
    const now = input.now ?? Date.now()
    if (closedMs == null || now - closedMs > LOOP_CLOSE_UNDO_WINDOW_MS) {
      throw new LoopError('invalid_transition', `L-${loop.id} was closed too long ago to undo. Reopen it instead.`, { state: loop.state, action: 'undo_close', code_detail: 'undo_expired' })
    }
    const last = db.prepare("SELECT id, meta FROM loop_events WHERE loop_id = ? AND kind = 'closed' ORDER BY id DESC LIMIT 1").get(loop.id) as { id: number; meta: string | null } | undefined
    let cardIds: number[] = []
    try {
      const meta = last?.meta ? (JSON.parse(last.meta) as { closed_cards?: unknown }) : null
      if (Array.isArray(meta?.closed_cards)) cardIds = meta.closed_cards.filter((n): n is number => Number.isSafeInteger(n) && n > 0)
    } catch {
      cardIds = []
    }
    const restored: number[] = []
    const back = db.prepare(
      `UPDATE objectives SET status = 'review', updated_at = datetime('now')
        WHERE id = ? AND status = 'done' AND deleted_at IS NULL
          AND id IN (SELECT objective_id FROM loop_cards WHERE loop_id = ?)`,
    )
    for (const id of cardIds) {
      const card = db.prepare('SELECT title, workspace FROM objectives WHERE id = ?').get(id) as { title: string; workspace: string } | undefined
      if (!card || back.run(id, loop.id).changes === 0) continue
      restored.push(id)
      logObjectiveAudit(db, {
        objectiveId: id, eventType: 'status_change', fromStatus: 'done', toStatus: 'review', actor: 'user',
        pathway: 'loop-close-undo', titleSnapshot: card.title, workspace: card.workspace, reason: `undo of the close of L-${loop.id}`,
      })
    }
    const at = nowIso()
    db.prepare("UPDATE loops SET state = 'review', closed_at = NULL, closed_by_user_id = NULL, close_note = NULL, updated_at = ? WHERE id = ?").run(at, loop.id)
    appendLoopEvent(db, { loopId: loop.id, actor: a, kind: 'close_undone', at, meta: { restored_cards: restored, undone_event_id: last?.id ?? null } })
    return { loop: requireLoop(db, loop.id), restored_cards: restored }
  })()
}
