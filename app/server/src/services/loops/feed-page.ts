/**
 * The Feed page's data (obj 902316, Calm redesign 8/9): every loop the viewer
 * can see, in Operator's order (2026-12-05):
 *
 *   1. PINNED: loops that need a decision FROM THIS VIEWER (a decision on the
 *      Needs you badge that sits on the loop itself or on one of its cards),
 *      newest decision first. Returned on the first page only, capped at
 *      PINNED_MAX with the full count beside it.
 *   2. PAGED: every other loop, open first, then ready for review, then closed
 *      (closed and dropped together), each group by last worked on (newest
 *      first). A pinned loop is never repeated in the paged list.
 *
 * Paging is keyset, never offset: the cursor is the (group, last worked on, id)
 * of the last row sent, so a page never re-reads what came before it and the
 * whole table is never loaded. A loop whose activity changes mid-scroll moves
 * ABOVE the cursor and is not sent again; one that changes group (open → closed)
 * can come round once more further down, which the client drops by id.
 *
 * Visibility is `loopVisibility()` (access.ts), the same rule as every other
 * loop read. Display status, card counts and the latest update come from
 * feed.ts (`loopStatuses`, `feedRow`), so the Feed agrees with every surface.
 *
 * obj 902670: the Feed and the Needs you badge add up. The badge's decisions
 * (`decisionQueueEntries`, the one rule for "a decision this person can
 * answer") are split in two: the ones on an open / in-review loop the viewer
 * can see (those pin their loop, and are the only ones a pinned row counts),
 * and every other one (`decisions.outside`: a card in no loop, a card in a
 * closed or dropped loop, a loop the viewer cannot see). on_loops + outside is
 * the badge, always, because both halves come from the same list.
 *
 * The older `listLoopFeed` (GET /api/loops) is unchanged: bots, MCP tools and a
 * bot's Loops tab still read it.
 */
import type Database from 'better-sqlite3'
import {
  FEED_GROUPS,
  type FeedDecisionRef,
  type FeedDecisionSplit,
  type FeedGroup,
  type LoopRow,
  type PagedFeed,
  type PinnedFeedRow,
} from '../../../../shared/loops.js'
import { chunks, feedRow, loopStatuses, usernames, FEED_DEFAULT_LIMIT, FEED_MAX_LIMIT } from './feed.js'
import { loopVisibility, visibleCardIds, type LoopViewer } from './access.js'
import { LoopError } from './core.js'
import { decisionQueueIds } from '../decision-queue.js'

export {
  FEED_GROUPS,
  type FeedDecisionRef,
  type FeedDecisionSplit,
  type FeedGroup,
  type PagedFeed,
  type PagedFeedRow,
  type PinnedFeedRow,
} from '../../../../shared/loops.js'

type Db = Database.Database

export const PINNED_MAX = 50

const GROUP_STATES: Record<FeedGroup, string[]> = {
  active: ['open'],
  review: ['review'],
  closed: ['closed', 'dropped'],
}

/** "Last worked on": the loop's last activity, else when it was started. */
const SORT_SQL = 'COALESCE(l.last_activity_at, l.created_at)'

export interface FeedCursor {
  g: number
  t: string
  id: number
}

/** Opaque cursor: [group index, last worked on, id] of the last row sent. */
export function encodeFeedPageCursor(c: FeedCursor): string {
  return Buffer.from(JSON.stringify([c.g, c.t, c.id]), 'utf8').toString('base64url')
}

export function decodeFeedPageCursor(raw: string): FeedCursor | null {
  if (typeof raw !== 'string' || raw.length > 200) return null
  try {
    const v = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as unknown
    if (
      Array.isArray(v) && v.length === 3
      && Number.isInteger(v[0]) && v[0] >= 0 && v[0] < FEED_GROUPS.length
      && typeof v[1] === 'string' && v[1].length > 0 && v[1].length <= 40
      && Number.isSafeInteger(v[2]) && v[2] > 0
    ) return { g: v[0], t: v[1], id: v[2] }
  } catch { /* fall through */ }
  return null
}

function hasColumn(db: Db, table: string, col: string): boolean {
  try {
    return (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).some(c => c.name === col)
  } catch {
    return false
  }
}

/** The badge's decisions for this viewer, split by where the Feed shows them. */
interface BadgeSplit {
  /** Every decision on the badge. */
  total: number
  /** Open / in-review loops the viewer can see → the badge decisions on each (ascending ids). */
  byLoop: Map<number, number[]>
  /** Badge decisions on no such loop. */
  outside: number[]
}

/**
 * obj 902670: split the Needs you badge's decisions (the SAME list the badge
 * route counts, `decisionQueueIds`) into the ones on a loop the Feed can show
 * and the rest. A decision is "on" a loop when it was raised on the loop
 * itself or its card is linked to it, the loop is open or in review, and the
 * viewer may see the loop (filters do not count: a loop hidden by the page's
 * own filters is still an open loop). A key with a workspace list gets only
 * decisions in those workspaces. null = the decisions table is not readable
 * (nothing is pinned then, and the Feed says nothing about decisions).
 */
function badgeSplit(db: Db, v: LoopViewer): BadgeSplit | null {
  if (!hasColumn(db, 'decisions', 'objective_id') || !hasColumn(db, 'decisions', 'loop_id')) return null
  let ids: number[]
  try {
    ids = decisionQueueIds(db, { id: v.userId, role: v.role })
  } catch {
    return null
  }
  const rows: Array<{ id: number; loop_id: number | null; card_loop: number | null; workspace: string | null }> = []
  for (const c of chunks(ids)) {
    rows.push(...(db.prepare(
      `SELECT d.id, d.loop_id, lc.loop_id AS card_loop, COALESCE(o.workspace, l.workspace, d.workspace) AS workspace
         FROM decisions d
         LEFT JOIN objectives o ON o.id = d.objective_id
         LEFT JOIN loops l ON l.id = d.loop_id
         LEFT JOIN loop_cards lc ON lc.objective_id = d.objective_id
        WHERE d.id IN (${c.map(() => '?').join(',')})`,
    ).all(...c) as typeof rows))
  }
  const mine = v.allow ? rows.filter(r => !!r.workspace && v.allow!.includes(r.workspace)) : rows
  const candidates = [...new Set(mine.flatMap(r => [r.loop_id, r.card_loop]).filter((x): x is number => x != null))]
  const shown = new Set<number>()
  const vis = loopVisibility(v)
  if (vis) {
    for (const c of chunks(candidates)) {
      const found = db.prepare(
        `SELECT l.id FROM loops l WHERE ${vis.sql} AND l.state IN ('open', 'review') AND l.id IN (${c.map(() => '?').join(',')})`,
      ).all(...vis.params, ...c) as Array<{ id: number }>
      for (const f of found) shown.add(f.id)
    }
  }
  const byLoop = new Map<number, number[]>()
  const outside: number[] = []
  const seen = new Set<number>()
  for (const r of [...mine].sort((a, b) => a.id - b.id)) {
    if (seen.has(r.id)) continue
    seen.add(r.id)
    // The card's loop first: that is the row the decision's card shows under.
    const loopId = [r.card_loop, r.loop_id].find((x): x is number => x != null && shown.has(x))
    if (loopId == null) { outside.push(r.id); continue }
    byLoop.set(loopId, [...(byLoop.get(loopId) ?? []), r.id])
  }
  return { total: seen.size, byLoop, outside }
}

export interface PagedFeedFilters {
  workspace?: string
  ownerBot?: string
  requestedBy?: number
  cursor?: string | null
  limit?: number
}

function newestVisibleDecision(db: Db, v: LoopViewer, loop: LoopRow, ids: number[]): FeedDecisionRef | null {
  if (ids.length === 0) return null
  const rows = db.prepare(
    `SELECT id, objective_id, question, created_at FROM decisions WHERE id IN (${ids.map(() => '?').join(',')}) ORDER BY id DESC`,
  ).all(...ids) as Array<{ id: number; objective_id: number | null; question: string | null; created_at: string | null }>
  const cardIds = rows.map(r => r.objective_id).filter((x): x is number => x != null)
  const visible = visibleCardIds(db, v, cardIds, loop.workspace)
  const d = rows.find(r => r.objective_id == null || visible.has(r.objective_id))
  return d ? { id: d.id, question: (d.question ?? '').trim() || 'A decision is waiting', created_at: d.created_at } : null
}

export function listPagedLoopFeed(db: Db, v: LoopViewer, f: PagedFeedFilters): PagedFeed {
  const limit = Math.max(1, Math.min(FEED_MAX_LIMIT, Math.floor(f.limit ?? FEED_DEFAULT_LIMIT)))
  const cursor = f.cursor ? decodeFeedPageCursor(f.cursor) : null
  // A cursor that does not decode is a caller error, never a silent restart at page 1.
  if (f.cursor && !cursor) throw new LoopError('invalid_input', 'cursor is not a next_cursor from this feed')
  const split = badgeSplit(db, v)
  // First page only, like `pinned`. Counted before any filter, so it is the badge's own number.
  const decisions: FeedDecisionSplit | null = cursor || !split ? null : {
    total: split.total,
    on_loops: [...split.byLoop.values()].flat().sort((a, b) => a - b),
    outside: split.outside,
  }
  const empty: PagedFeed = { pinned: cursor ? null : [], pinned_total: cursor ? null : 0, decisions, loops: [], next_cursor: null, limit }
  const vis = loopVisibility(v, f.workspace)
  if (!vis) return empty
  const where: string[] = [vis.sql]
  const params: unknown[] = [...vis.params]
  if (f.ownerBot) { where.push('l.owner_bot = ?'); params.push(f.ownerBot) }
  if (f.requestedBy != null) { where.push('l.requested_by_user_id = ?'); params.push(f.requestedBy) }
  // Pinned = an open / in-review loop holding a decision this viewer can answer. Ids are our own integers.
  const pinIds = split ? [...split.byLoop.keys()] : []
  const pinnedSql = pinIds.length > 0 ? `l.id IN (${pinIds.join(',')})` : '0'

  // ── pinned (first page only) ──
  let pinned: PinnedFeedRow[] | null = null
  let pinnedTotal: number | null = null
  if (!cursor) {
    pinned = []
    pinnedTotal = 0
    if (split && pinIds.length > 0) {
      const all = db.prepare(`SELECT l.* FROM loops l WHERE ${where.join(' AND ')} AND ${pinnedSql}`).all(...params) as LoopRow[]
      pinnedTotal = all.length
      // Newest decision first, then newest loop.
      const newest = (l: LoopRow) => Math.max(...(split.byLoop.get(l.id) ?? [0]))
      const rows = all.sort((a, b) => newest(b) - newest(a) || b.id - a.id).slice(0, PINNED_MAX)
      const infos = loopStatuses(db, rows)
      const names = usernames(db, rows.map(r => r.requested_by_user_id))
      pinned = rows.map(l => {
        const mine = split.byLoop.get(l.id) ?? []
        // The row counts only the decisions this viewer can answer (the badge's), never every open one.
        return { ...feedRow(db, v, l, infos.get(l.id)!, names), open_decisions: mine.length, decision: newestVisibleDecision(db, v, l, mine) }
      })
    }
  }

  // ── paged: walk the groups from the cursor's, keyset inside each ──
  const picked: Array<{ loop: LoopRow; g: number; t: string }> = []
  for (let g = cursor ? cursor.g : 0; g < FEED_GROUPS.length && picked.length <= limit; g++) {
    const states = GROUP_STATES[FEED_GROUPS[g]]
    const cw = cursor && g === cursor.g ? ` AND (${SORT_SQL} < ? OR (${SORT_SQL} = ? AND l.id < ?))` : ''
    const cp = cursor && g === cursor.g ? [cursor.t, cursor.t, cursor.id] : []
    const rows = db.prepare(
      `SELECT l.*, ${SORT_SQL} AS __t FROM loops l
        WHERE ${where.join(' AND ')} AND l.state IN (${states.map(() => '?').join(',')}) AND NOT ${pinnedSql}${cw}
        ORDER BY ${SORT_SQL} DESC, l.id DESC LIMIT ${limit + 1 - picked.length}`,
    ).all(...params, ...states, ...cp) as Array<LoopRow & { __t: string }>
    for (const r of rows) {
      const { __t, ...loop } = r
      picked.push({ loop: loop as LoopRow, g, t: __t })
    }
  }
  const page = picked.slice(0, limit)
  const last = page[page.length - 1]
  const next = picked.length > limit && last ? encodeFeedPageCursor({ g: last.g, t: last.t, id: last.loop.id }) : null
  const infos = loopStatuses(db, page.map(p => p.loop))
  const names = usernames(db, page.map(p => p.loop.requested_by_user_id))
  return {
    pinned,
    pinned_total: pinnedTotal,
    decisions,
    loops: page.map(p => ({ ...feedRow(db, v, p.loop, infos.get(p.loop.id)!, names), group: FEED_GROUPS[p.g] })),
    next_cursor: next,
    limit,
  }
}
