/**
 * Which cards belong to which loop (obj 902217, docs/design/LOOPS.md §6).
 *
 *  - One loop per card: `loop_cards.objective_id` is the PRIMARY KEY. Linking a
 *    card that is in another loop is refused with that loop's id; `move: true`
 *    moves it (a person: any two loops; a bot: only between two loops it owns).
 *  - Same workspace only: a card in another workspace is "not found", so its
 *    existence never leaks.
 *  - Children come along: `includeChildren` (default true) links the card's
 *    whole subtree that is not already in another loop, each with
 *    `inherited_from` = its own parent.
 *  - New children join automatically: every card insert path calls
 *    {@link linkInheritedLoop} right after the INSERT. `link-inherited.guard.test.ts`
 *    lists those call sites and fails when an insert that sets `parent_id` skips it.
 */
import type Database from 'better-sqlite3'
import { LoopError, actorStamp, requireActive, requireLoop, requireOwnerOrPerson, getLoop, isActiveState, type LoopActor } from './core.js'
import { appendLoopEvent } from './events.js'

type Db = Database.Database

/** Most cards one link call may name (children are not counted). */
export const MAX_LINK_CARDS = 100
/** Most descendants one card brings along. */
const MAX_SUBTREE = 1000

export interface LinkCardsOptions {
  actor: LoopActor
  includeChildren?: boolean
  move?: boolean
}

export interface LinkCardsResult {
  loop_id: number
  /** Named cards newly linked (or moved here). */
  linked: number[]
  /** Named cards already in this loop. */
  already: number[]
  /** Descendants linked because their ancestor was named. */
  inherited: number[]
  /** Descendants left alone because they are in another loop. */
  skipped_children: Array<{ id: number; loop_id: number }>
}

function cardIdsOf(raw: unknown): number[] {
  if (!Array.isArray(raw) || raw.length === 0) throw new LoopError('invalid_input', 'card_ids must be a non-empty list of card numbers')
  if (raw.length > MAX_LINK_CARDS) throw new LoopError('invalid_input', `At most ${MAX_LINK_CARDS} cards per call`)
  const out: number[] = []
  for (const v of raw) {
    const n = typeof v === 'string' ? Number(v.replace(/^#/, '')) : v
    if (typeof n !== 'number' || !Number.isSafeInteger(n) || n <= 0) throw new LoopError('invalid_input', `Not a card number: ${JSON.stringify(v)}`)
    if (!out.includes(n)) out.push(n)
  }
  return out
}

/** The loop a card is in, or null. */
export function loopIdOfCard(db: Db, cardId: number): number | null {
  const r = db.prepare('SELECT loop_id FROM loop_cards WHERE objective_id = ?').get(cardId) as { loop_id: number } | undefined
  return r ? r.loop_id : null
}

export interface LoopCardLink {
  objective_id: number
  loop_id: number
  linked_by: string | null
  inherited_from: number | null
  linked_at: string
}

export function listLoopCardLinks(db: Db, loopId: number): LoopCardLink[] {
  return db.prepare('SELECT * FROM loop_cards WHERE loop_id = ? ORDER BY objective_id').all(loopId) as LoopCardLink[]
}

/** Strict descendants of a card in one workspace (cycle-safe), with their own parent. */
function descendants(db: Db, cardId: number, workspace: string): Array<{ id: number; parent_id: number }> {
  return db.prepare(
    `WITH RECURSIVE sub(id, parent_id) AS (
       SELECT id, parent_id FROM objectives WHERE parent_id = ?
       UNION
       SELECT o.id, o.parent_id FROM objectives o JOIN sub ON o.parent_id = sub.id
     )
     SELECT sub.id, sub.parent_id FROM sub JOIN objectives o ON o.id = sub.id
     WHERE o.workspace = ? AND sub.id != ?
     ORDER BY sub.id LIMIT ${MAX_SUBTREE}`,
  ).all(cardId, workspace, cardId) as Array<{ id: number; parent_id: number }>
}

/**
 * Link cards to a loop. All-or-nothing: any refusal (a missing card, a card in
 * another loop without `move`) writes nothing.
 */
export function linkCards(db: Db, loopId: number, cardIdsRaw: unknown, opts: LinkCardsOptions): LinkCardsResult {
  const ids = cardIdsOf(cardIdsRaw)
  const includeChildren = opts.includeChildren !== false
  const actor = opts.actor
  const stamp = actorStamp(actor)

  return db.transaction((): LinkCardsResult => {
    const loop = requireLoop(db, loopId)
    requireActive(loop)
    requireOwnerOrPerson(loop, actor, 'link cards')

    const res: LinkCardsResult = { loop_id: loop.id, linked: [], already: [], inherited: [], skipped_children: [] }
    const cardInWs = db.prepare('SELECT id FROM objectives WHERE id = ? AND workspace = ?')
    const insert = db.prepare('INSERT INTO loop_cards (objective_id, loop_id, linked_by, inherited_from) VALUES (?, ?, ?, ?)')

    const movedFrom = new Map<number, number>()
    // Pass 1: the named cards (so a named child is linked as named, not inherited).
    for (const id of ids) {
      if (!cardInWs.get(id, loop.workspace)) throw new LoopError('not_found', `Card #${id} not found`, { card_id: id })
      const current = loopIdOfCard(db, id)
      if (current === loop.id) { res.already.push(id); continue }
      if (current != null) {
        if (!opts.move) {
          throw new LoopError('card_in_other_loop', `Card #${id} is already in loop L-${current}`, { card_id: id, loop_id: current })
        }
        const other = getLoop(db, current)
        // A closed / dropped loop's card list is history: a person reopens it before a card leaves it.
        if (other) requireActive(other)
        if (actor.type === 'bot' && other && other.owner_bot !== actor.slug) {
          throw new LoopError('not_allowed', `Card #${id} is in L-${current}, which ${actor.slug} does not own; a bot may only move a card between two loops it owns`, { card_id: id, loop_id: current })
        }
        db.prepare("UPDATE loop_cards SET loop_id = ?, linked_by = ?, inherited_from = NULL, linked_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE objective_id = ?").run(loop.id, stamp, id)
        syncOpenDecisionLoop(db, id, loop.id)
        appendLoopEvent(db, { loopId: current, actor, kind: 'card_unlinked', objectiveId: id, meta: { moved_to: loop.id } })
        movedFrom.set(id, current)
        res.linked.push(id)
        continue
      }
      insert.run(id, loop.id, stamp, null)
      res.linked.push(id)
    }

    // Pass 2: their subtrees.
    const inheritedBy = new Map<number, number[]>()
    if (includeChildren) {
      for (const id of ids) {
        for (const child of descendants(db, id, loop.workspace)) {
          const current = loopIdOfCard(db, child.id)
          if (current === loop.id) continue
          if (current != null) {
            if (!res.skipped_children.some(s => s.id === child.id)) res.skipped_children.push({ id: child.id, loop_id: current })
            continue
          }
          insert.run(child.id, loop.id, stamp, child.parent_id)
          res.inherited.push(child.id)
          inheritedBy.set(id, [...(inheritedBy.get(id) ?? []), child.id])
        }
      }
    }

    // One timeline item per named card that joined (a move also left one on the old loop).
    for (const id of res.linked) {
      const meta: Record<string, unknown> = {}
      const kids = inheritedBy.get(id) ?? []
      if (kids.length) meta.children = kids
      if (movedFrom.has(id)) meta.moved_from = movedFrom.get(id)
      appendLoopEvent(db, { loopId: loop.id, actor, kind: 'card_linked', objectiveId: id, meta: Object.keys(meta).length ? meta : null })
    }
    // Children inherited under a card that was already here get one item too.
    for (const id of res.already) {
      const kids = inheritedBy.get(id) ?? []
      if (kids.length) appendLoopEvent(db, { loopId: loop.id, actor, kind: 'card_linked', objectiveId: id, meta: { children: kids } })
    }
    return res
  })()
}

export interface UnlinkCardResult {
  loop_id: number
  unlinked: number[]
}

/**
 * Take a card out of its loop. Its inherited children stay unless
 * `includeChildren` is set (then every descendant in THIS loop leaves too).
 */
export function unlinkCard(db: Db, loopId: number, cardId: number, opts: { actor: LoopActor; includeChildren?: boolean }): UnlinkCardResult {
  const actor = opts.actor
  return db.transaction((): UnlinkCardResult => {
    const loop = requireLoop(db, loopId)
    requireActive(loop)
    requireOwnerOrPerson(loop, actor, 'unlink cards')
    if (loopIdOfCard(db, cardId) !== loop.id) throw new LoopError('not_found', `Card #${cardId} is not in L-${loop.id}`, { card_id: cardId })
    const out: number[] = [cardId]
    if (opts.includeChildren) {
      for (const child of descendants(db, cardId, loop.workspace)) {
        if (loopIdOfCard(db, child.id) === loop.id) out.push(child.id)
      }
    }
    const del = db.prepare('DELETE FROM loop_cards WHERE objective_id = ? AND loop_id = ?')
    for (const id of out) {
      del.run(id, loop.id)
      syncOpenDecisionLoop(db, id, null)
    }
    appendLoopEvent(db, { loopId: loop.id, actor, kind: 'card_unlinked', objectiveId: cardId, meta: out.length > 1 ? { children: out.slice(1) } : null })
    return { loop_id: loop.id, unlinked: out }
  })()
}

let warnedInherit = false

/** obj 902783: keep open card decisions' `loop_id` in sync when a card moves or leaves a loop. */
function syncOpenDecisionLoop(db: Db, objectiveId: number, loopId: number | null): void {
  try {
    db.prepare("UPDATE decisions SET loop_id = ?, updated_at = datetime('now') WHERE objective_id = ? AND state = 'open'").run(loopId, objectiveId)
  } catch { /* decisions table or loop_id column absent in minimal test fixtures */ }
}

/**
 * A new card whose parent is in a loop joins the same loop (design §6,
 * `linked_by = system:inherit`). Call it right after EVERY `INSERT INTO
 * objectives` that can set `parent_id`, inside the same transaction when there
 * is one. Returns the loop id it joined (or was already in), else null.
 *
 * Never throws: a loops problem must never fail a card insert. A DB without the
 * loops tables (an older test fixture) is a no-op. Only an open or in-review
 * loop takes new children; a closed or dropped loop is history, and a parent in
 * another workspace than the card is never followed.
 *
 * It does not read `loops_enabled`: with the switch off no loop exists, so it
 * does nothing; and a loop made while the switch was on keeps its subtree
 * whole if the switch is turned off and on again.
 */
export function linkInheritedLoop(db: Db, cardId: number | bigint): number | null {
  try {
    const id = Number(cardId)
    const card = db.prepare('SELECT id, parent_id, workspace FROM objectives WHERE id = ?').get(id) as
      | { id: number; parent_id: number | null; workspace: string }
      | undefined
    if (!card || card.parent_id == null) return null
    const own = loopIdOfCard(db, id)
    if (own != null) return own
    const link = db.prepare(
      'SELECT lc.loop_id, l.workspace, l.state FROM loop_cards lc JOIN loops l ON l.id = lc.loop_id WHERE lc.objective_id = ?',
    ).get(card.parent_id) as { loop_id: number; workspace: string; state: 'open' | 'review' | 'closed' | 'dropped' } | undefined
    if (!link || link.workspace !== card.workspace || !isActiveState(link.state)) return null
    return db.transaction((): number | null => {
      const r = db.prepare("INSERT OR IGNORE INTO loop_cards (objective_id, loop_id, linked_by, inherited_from) VALUES (?, ?, 'system:inherit', ?)")
        .run(id, link.loop_id, card.parent_id)
      if (r.changes === 0) return loopIdOfCard(db, id)
      appendLoopEvent(db, {
        loopId: link.loop_id,
        actor: { type: 'system', job: 'inherit' },
        kind: 'card_linked',
        objectiveId: id,
        meta: { inherited_from: card.parent_id },
      })
      return link.loop_id
    })()
  } catch (e) {
    const msg = (e as Error)?.message ?? ''
    // An older DB / fixture without the loops tables: quietly nothing to do.
    if (!/no such table: (loop_cards|loops|loop_events)/.test(msg) && !warnedInherit) {
      warnedInherit = true
      console.warn(`[loops] linkInheritedLoop(${String(cardId)}) skipped: ${msg}`)
    }
    return null
  }
}
