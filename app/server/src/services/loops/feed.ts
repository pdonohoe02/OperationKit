/**
 * Loop reads for the REST API (obj 902218, docs/design/LOOPS.md §5.1, §9, §10.1).
 *
 *  - `listLoopFeed`: feed rows (loop + display status + card counts by group +
 *    latest update + requester + owner + helpers), newest activity first,
 *    cursor-paged on `last_activity_at` (or `last_bot_activity_at` when the
 *    feed is one owner bot's).
 *  - `loopSummaryCounts`: counts per display status (the nav badge and strip).
 *  - `loopDetailFor`: one loop with helpers, linked cards (only the ones the
 *    viewer may open; the rest as a count), open decisions and the first
 *    timeline page.
 *  - `loopTimelineFor`: older timeline pages.
 *
 * Every display status comes from the shared `loopDisplayStatus()`, fed by the
 * same needs-you signals the bot pages use (`cardSignals`), so every surface
 * agrees. A loop's status is loop-level data: it counts every linked card,
 * including ones this viewer cannot open, but never names those cards.
 *
 * Visibility is decided by `access.ts`; nothing here widens it.
 */
import type Database from 'better-sqlite3'
import { clip } from '@operationkit/shared'
import {
  emptyLoopCardCounts, formatLoopId, loopCanUnstick, loopCardGroup, loopDisplayStatus, loopMatchesStatusFilter, loopStatusLabel, LOOP_FYI_LABEL,
  type BotLoopCounts, type LoopCardCounts, type LoopCardGroup, type LoopDisplayStatus, type LoopEventRow,
  type LoopFeedRow, type LoopLatestUpdate, type LoopRow, type LoopStatusFilter, type LoopSummary,
} from '../../../../shared/loops.js'

export type { BotLoopCounts, LoopFeedRow, LoopLatestUpdate, LoopSummary } from '../../../../shared/loops.js'
import type { BotsHandlingKind } from '../../../../shared/person-ask.js'
import { CARD_COLS, cardSignals, type CardRow } from '../agent-chat/bot-work.js'
import { resolvePublicBaseUrl } from '../../lib/public-url.js'
import { activeHelpers } from './core.js'
import { mayPersonCloseLoop, openDecisionIdsForLoop } from './lifecycle.js'
import { listLoopEvents } from './events.js'
import { loopVisibility, visibleCardIds, type LoopViewer } from './access.js'

type Db = Database.Database

export const FEED_DEFAULT_LIMIT = 20
export const FEED_MAX_LIMIT = 50
const FEED_BATCH = 100
const FEED_SCAN_CAP = 1000
const TIMELINE_PAGE = 50
const SUMMARY_SCAN_CAP = 2000
const UPDATE_KINDS = ['update', 'helper_reply', 'marked_complete', 'sent_back'] as const
const FINAL_SUMMARY_MAX = 1200

export function loopUrl(id: number): string {
  return `${resolvePublicBaseUrl()}/loops/${id}`
}

// ── per-loop status (shared by feed, summary and detail) ────────────────────

export interface LoopCardSignal {
  row: CardRow
  needs_you: string[]
  /** obj 902432: what the bots are handling on the card without asking (null = nothing). */
  bots_handling: BotsHandlingKind | null
  group: LoopCardGroup
  /** obj 902452: the card's open answerable decisions, shown inline with their buttons. */
  decision_ids: number[]
}

export interface LoopStatusInfo {
  display_status: LoopDisplayStatus
  open_decision_ids: number[]
  card_counts: LoopCardCounts
  cards: LoopCardSignal[]
  /** Linked cards per id, so the detail can add link metadata. */
  links: Map<number, { linked_by: string | null; inherited_from: number | null; linked_at: string }>
}

export function chunks<T>(xs: T[], n = 500): T[][] {
  const out: T[][] = []
  for (let i = 0; i < xs.length; i += n) out.push(xs.slice(i, i + n))
  return out
}

/** Display status, card counts and open decisions for a set of loops, batched. */
export function loopStatuses(db: Db, loops: LoopRow[]): Map<number, LoopStatusInfo> {
  const out = new Map<number, LoopStatusInfo>()
  if (loops.length === 0) return out
  const ids = loops.map(l => l.id)
  const links: Array<{ objective_id: number; loop_id: number; linked_by: string | null; inherited_from: number | null; linked_at: string }> = []
  for (const c of chunks(ids)) {
    links.push(...(db.prepare(
      `SELECT objective_id, loop_id, linked_by, inherited_from, linked_at FROM loop_cards WHERE loop_id IN (${c.map(() => '?').join(',')}) ORDER BY objective_id`,
    ).all(...c) as typeof links))
  }
  const cardIds = links.map(x => x.objective_id)
  const rows: CardRow[] = []
  for (const c of chunks(cardIds)) {
    rows.push(...(db.prepare(`SELECT ${CARD_COLS} FROM objectives WHERE id IN (${c.map(() => '?').join(',')}) AND deleted_at IS NULL`).all(...c) as CardRow[]))
  }
  const byId = new Map(rows.map(r => [r.id, r]))
  let signals: ReturnType<typeof cardSignals> = new Map()
  // obj 902452: every card in a loop is its owner bot's to run. A review stage or
  // a bare needs_review with no answerable decision goes back to that bot
  // ("Bots handling"); a person sees a card under Needs you only with a question
  // they can answer right there (or a blocker / secret / ceiling / approval).
  try { signals = cardSignals(db as never, rows, { allBotOwned: true }) } catch { /* signals unreadable: no card needs a person */ }

  for (const l of loops) {
    out.set(l.id, { display_status: 'working', open_decision_ids: [], card_counts: emptyLoopCardCounts(), cards: [], links: new Map() })
  }
  for (const link of links) {
    const info = out.get(link.loop_id)
    const row = byId.get(link.objective_id)
    if (!info || !row) continue
    const sig = signals.get(row.id)
    const needs = sig?.needs_you ?? []
    const botsHandling = sig?.bots_handling ?? null
    const group = loopCardGroup(row.status, needs.length > 0, botsHandling != null)
    info.cards.push({ row, needs_you: needs, bots_handling: botsHandling, group, decision_ids: sig?.decision_ids ?? [] })
    info.links.set(row.id, { linked_by: link.linked_by, inherited_from: link.inherited_from, linked_at: link.linked_at })
    info.card_counts[group] += 1
    info.card_counts.total += 1
  }
  for (const l of loops) {
    const info = out.get(l.id)!
    // obj 902432: only REAL decisions make a loop "Needs you".
    try { info.open_decision_ids = openDecisionIdsForLoop(db, l.id, { personOnly: true }) } catch { info.open_decision_ids = [] }
    info.display_status = loopDisplayStatus({
      state: l.state,
      health: l.health,
      unstick_stage: l.unstick_stage ?? null,
      open_decisions: info.open_decision_ids.length,
      cards_needing_person: info.card_counts.needs_you,
    })
  }
  return out
}

// ── shared row shape ────────────────────────────────────────────────────────

export function usernames(db: Db, ids: Array<number | null>): Map<number, string> {
  const want = [...new Set(ids.filter((x): x is number => x != null))]
  const out = new Map<number, string>()
  for (const c of chunks(want)) {
    for (const r of db.prepare(`SELECT id, username FROM users WHERE id IN (${c.map(() => '?').join(',')})`).all(...c) as Array<{ id: number; username: string }>) {
      out.set(r.id, r.username)
    }
  }
  return out
}

function latestUpdate(db: Db, loopId: number): LoopLatestUpdate | null {
  const r = db.prepare(
    `SELECT id, at, actor_type, actor, kind, body FROM loop_events
      WHERE loop_id = ? AND kind IN (${UPDATE_KINDS.map(() => '?').join(',')}) ORDER BY id DESC LIMIT 1`,
  ).get(loopId, ...UPDATE_KINDS) as LoopLatestUpdate | undefined
  return r ?? null
}

export function feedRow(db: Db, v: LoopViewer, l: LoopRow, info: LoopStatusInfo, names: Map<number, string>): LoopFeedRow {
  const requester = l.requested_by_user_id
  return {
    id: l.id,
    ref: formatLoopId(l.id),
    url: loopUrl(l.id),
    workspace: l.workspace,
    title: l.title,
    goal: l.goal,
    state: l.state,
    display_status: info.display_status,
    // obj 902832: a loop its owner bot completed as FYI reads "Completed (FYI)", never "Closed".
    status_label: l.state === 'closed' && l.completion_kind === 'fyi' ? LOOP_FYI_LABEL : loopStatusLabel(info.display_status, {
      personName: requester != null ? names.get(requester) ?? null : null,
      viewerIsPerson: requester != null && requester === v.userId,
    }),
    health: l.health,
    stuck_reason: l.stuck_reason,
    unstick_stage: l.state === 'open' ? l.unstick_stage ?? null : null,
    needs_person_reason: l.state === 'open' && l.unstick_stage === 'person' ? l.unstick_reason ?? null : null,
    can_unstick: loopCanUnstick(l),
    owner_bot: l.owner_bot,
    helpers: activeHelpers(db, l.id),
    requested_by: requester != null ? { id: requester, username: names.get(requester) ?? null } : null,
    origin_kind: l.origin_kind,
    card_counts: info.card_counts,
    open_decisions: info.open_decision_ids.length,
    latest_update: latestUpdate(db, l.id),
    last_activity_at: l.last_activity_at,
    last_bot_activity_at: l.last_bot_activity_at,
    created_at: l.created_at,
    updated_at: l.updated_at,
    completed_at: l.completed_at,
    closed_at: l.closed_at,
    completion_kind: l.completion_kind ?? null,
  }
}

// ── feed ────────────────────────────────────────────────────────────────────

export interface LoopFeedFilters {
  workspace?: string
  ownerBot?: string
  helperBot?: string
  /** One or more filters; a loop passes when it matches any. Default ['active']. */
  status?: LoopStatusFilter[]
  requestedBy?: number
  q?: string
  before?: string
  limit?: number
}

/** Opaque cursor: the sort timestamp and id of the last row returned. */
export function encodeFeedCursor(t: string, id: number): string {
  return Buffer.from(JSON.stringify([t, id]), 'utf8').toString('base64url')
}

export function decodeFeedCursor(raw: string): { t: string; id: number } | null {
  try {
    const v = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as unknown
    if (Array.isArray(v) && typeof v[0] === 'string' && Number.isSafeInteger(v[1]) && v[0].length <= 40) return { t: v[0], id: v[1] }
  } catch { /* fall through */ }
  return null
}

/** Stored states a set of status filters can match: lets SQL skip the rest. */
function statesFor(filters: LoopStatusFilter[]): string[] | null {
  const s = new Set<string>()
  for (const f of filters) {
    if (f === 'all') return null
    if (f === 'active' || f === 'needs_person') { s.add('open'); s.add('review') }
    else if (f === 'open' || f === 'needs_you' || f === 'stuck' || f === 'working') s.add('open')
    else s.add(f)
  }
  return [...s]
}

export function listLoopFeed(db: Db, v: LoopViewer, f: LoopFeedFilters): { loops: LoopFeedRow[]; next_before: string | null } {
  const vis = loopVisibility(v, f.workspace)
  if (!vis) return { loops: [], next_before: null }
  const limit = Math.max(1, Math.min(FEED_MAX_LIMIT, Math.floor(f.limit ?? FEED_DEFAULT_LIMIT)))
  const filters = f.status && f.status.length ? f.status : (['active'] as LoopStatusFilter[])
  const sortCol = f.ownerBot ? 'COALESCE(l.last_bot_activity_at, l.created_at)' : 'COALESCE(l.last_activity_at, l.created_at)'
  const where: string[] = [vis.sql]
  const params: unknown[] = [...vis.params]
  const states = statesFor(filters)
  if (states) {
    where.push(`l.state IN (${states.map(() => '?').join(',')})`)
    params.push(...states)
  }
  if (f.ownerBot) { where.push('l.owner_bot = ?'); params.push(f.ownerBot) }
  if (f.helperBot) { where.push('EXISTS (SELECT 1 FROM loop_bots b WHERE b.loop_id = l.id AND b.bot_slug = ? AND b.removed_at IS NULL)'); params.push(f.helperBot) }
  if (f.requestedBy != null) { where.push('l.requested_by_user_id = ?'); params.push(f.requestedBy) }
  if (f.q) {
    const like = `%${f.q.replace(/[\\%_]/g, m => `\\${m}`)}%`
    where.push("(l.title LIKE ? ESCAPE '\\' OR l.goal LIKE ? ESCAPE '\\')")
    params.push(like, like)
  }
  let cursor = f.before ? decodeFeedCursor(f.before) : null
  const picked: Array<{ loop: LoopRow; info: LoopStatusInfo; sort: string }> = []
  let scanned = 0
  let exhausted = false
  let lastScanned: { t: string; id: number } | null = null

  while (picked.length <= limit && scanned < FEED_SCAN_CAP) {
    const cw = cursor ? ` AND (${sortCol} < ? OR (${sortCol} = ? AND l.id < ?))` : ''
    const cp = cursor ? [cursor.t, cursor.t, cursor.id] : []
    const batch = db.prepare(
      `SELECT l.*, ${sortCol} AS __sort FROM loops l WHERE ${where.join(' AND ')}${cw}
        ORDER BY __sort DESC, l.id DESC LIMIT ${FEED_BATCH}`,
    ).all(...params, ...cp) as Array<LoopRow & { __sort: string }>
    if (batch.length === 0) { exhausted = true; break }
    scanned += batch.length
    const infos = loopStatuses(db, batch)
    for (const l of batch) {
      lastScanned = { t: l.__sort, id: l.id }
      const info = infos.get(l.id)!
      if (filters.some(x => loopMatchesStatusFilter(x, l.state, info.display_status))) {
        picked.push({ loop: l, info, sort: l.__sort })
        if (picked.length > limit) break
      }
    }
    if (batch.length < FEED_BATCH && picked.length <= limit) { exhausted = true; break }
    cursor = lastScanned
  }

  const page = picked.slice(0, limit)
  let next: string | null = null
  if (picked.length > limit) {
    const last = page[page.length - 1]
    next = encodeFeedCursor(last.sort, last.loop.id)
  } else if (!exhausted && lastScanned) {
    // Scan cap hit with rows left: hand back where the scan stopped so the client can go on.
    next = encodeFeedCursor(lastScanned.t, lastScanned.id)
  }
  const names = usernames(db, page.map(p => p.loop.requested_by_user_id))
  return { loops: page.map(p => feedRow(db, v, p.loop, p.info, names)), next_before: next }
}

// ── summary ─────────────────────────────────────────────────────────────────

function ownerCounts(map: Record<string, BotLoopCounts>, slug: string): BotLoopCounts {
  return (map[slug] ??= { active: 0, needs_you: 0, review: 0, closable_review: 0, closed: 0 })
}

/**
 * L-27 A5+C4(A): matches `mayPersonCloseLoop` in `lifecycle.ts` without extra
 * DB queries when `v.memberships` already carries the workspace role.
 */
function canViewerCloseLoop(db: Db, v: LoopViewer, l: Pick<LoopRow, 'workspace' | 'requested_by_user_id'>): boolean {
  if (v.role === 'admin') return true
  if (l.requested_by_user_id != null && l.requested_by_user_id === v.userId) return true
  const mem = v.memberships.find(m => m.workspace === l.workspace)
  if (mem && mem.role !== undefined) return mem.role === 'admin'
  return mayPersonCloseLoop(db, l, v.userId)
}

/**
 * `ownerBot` (obj 902222) narrows the counts to one bot's own loops: the status
 * strip on that bot's Loops tab. Visibility is unchanged; it only filters.
 */
export function loopSummaryCounts(db: Db, v: LoopViewer, workspace?: string, ownerBot?: string): LoopSummary {
  const counts: Record<LoopDisplayStatus, number> = { needs_you: 0, stuck: 0, working: 0, review: 0, closed: 0, dropped: 0 }
  const vis0 = loopVisibility(v, workspace)
  const byOwner: Record<string, BotLoopCounts> = {}
  if (!vis0) return { workspace: workspace ?? null, counts, closable_review: 0, needs_person: 0, active: 0, truncated: false, by_owner: byOwner }
  const vis = ownerBot ? { sql: `${vis0.sql} AND l.owner_bot = ?`, params: [...vis0.params, ownerBot] } : vis0
  const active = db.prepare(
    `SELECT l.* FROM loops l WHERE ${vis.sql} AND l.state IN ('open', 'review') ORDER BY l.id DESC LIMIT ${SUMMARY_SCAN_CAP + 1}`,
  ).all(...vis.params) as LoopRow[]
  const truncated = active.length > SUMMARY_SCAN_CAP
  const rows = active.slice(0, SUMMARY_SCAN_CAP)
  const infos = loopStatuses(db, rows)
  let closableReview = 0
  for (const l of rows) {
    const status = infos.get(l.id)!.display_status
    counts[status] += 1
    const o = ownerCounts(byOwner, l.owner_bot)
    o.active += 1
    if (status === 'needs_you') o.needs_you += 1
    if (status === 'review') {
      o.review += 1
      if (canViewerCloseLoop(db, v, l)) {
        closableReview += 1
        o.closable_review = (o.closable_review ?? 0) + 1
      }
    }
  }
  for (const r of db.prepare(
    `SELECT l.state AS state, l.owner_bot AS owner_bot, COUNT(*) AS n FROM loops l WHERE ${vis.sql} AND l.state IN ('closed', 'dropped') GROUP BY l.state, l.owner_bot`,
  ).all(...vis.params) as Array<{ state: 'closed' | 'dropped'; owner_bot: string; n: number }>) {
    counts[r.state] += r.n
    if (r.state === 'closed') ownerCounts(byOwner, r.owner_bot).closed += r.n
  }
  // L-27 A5+C4(A): exclude `review` loops a non-admin viewer cannot close from `needs_person`.
  return {
    workspace: workspace ?? null,
    counts,
    closable_review: closableReview,
    needs_person: counts.needs_you + closableReview,
    active: rows.length,
    truncated,
    by_owner: byOwner,
  }
}

// ── detail + timeline ───────────────────────────────────────────────────────

function parseJson(raw: string | null): unknown {
  if (!raw) return null
  try { return JSON.parse(raw) } catch { return null }
}

/**
 * Timeline items as the viewer may see them: an item about a card they cannot
 * open keeps its kind, actor and time, but loses the card id, body and meta
 * (`hidden_card: true`), so nothing about that card leaks.
 */
function shapeEvents(db: Db, v: LoopViewer, loop: LoopRow, events: LoopEventRow[]): Array<Record<string, unknown>> {
  const cardIds = new Set<number>()
  for (const e of events) {
    if (e.objective_id != null) cardIds.add(e.objective_id)
    const meta = parseJson(e.meta) as { children?: unknown } | null
    if (meta && Array.isArray(meta.children)) for (const c of meta.children) if (Number.isSafeInteger(c)) cardIds.add(c as number)
  }
  const visible = visibleCardIds(db, v, [...cardIds], loop.workspace)
  return events.map(e => {
    if (e.objective_id != null && !visible.has(e.objective_id)) {
      return { id: e.id, loop_id: e.loop_id, at: e.at, actor_type: e.actor_type, actor: e.actor, kind: e.kind, hidden_card: true }
    }
    const meta = parseJson(e.meta) as Record<string, unknown> | null
    if (meta && Array.isArray(meta.children)) meta.children = (meta.children as unknown[]).filter(c => visible.has(c as number))
    return { ...e, meta }
  })
}

export function loopTimelineFor(db: Db, v: LoopViewer, loop: LoopRow, before?: number | null): { events: Array<Record<string, unknown>>; next_before: number | null } {
  const rows = listLoopEvents(db, loop.id, { before: before ?? null, limit: TIMELINE_PAGE + 1 })
  const page = rows.slice(0, TIMELINE_PAGE)
  return {
    events: shapeEvents(db, v, loop, page),
    next_before: rows.length > TIMELINE_PAGE ? page[page.length - 1].id : null,
  }
}

function prStates(db: Db, ids: number[]): Map<number, Array<{ pr_number: number; pr_url: string | null; repo: string | null; state: string }>> {
  const out = new Map<number, Array<{ pr_number: number; pr_url: string | null; repo: string | null; state: string }>>()
  for (const c of chunks(ids)) {
    try {
      for (const r of db.prepare(
        `SELECT objective_id, pr_number, pr_url, repo, state FROM objective_prs WHERE objective_id IN (${c.map(() => '?').join(',')}) ORDER BY id`,
      ).all(...c) as Array<{ objective_id: number; pr_number: number; pr_url: string | null; repo: string | null; state: string }>) {
        const { objective_id, ...pr } = r
        out.set(objective_id, [...(out.get(objective_id) ?? []), pr])
      }
    } catch { /* no PR table */ }
  }
  return out
}

/** The loop page's data. The caller has already checked the viewer may see `loop`. */
export function loopDetailFor(db: Db, v: LoopViewer, loop: LoopRow): Record<string, unknown> {
  const info = loopStatuses(db, [loop]).get(loop.id)!
  const names = usernames(db, [loop.requested_by_user_id, loop.closed_by_user_id])
  const row = feedRow(db, v, loop, info, names)
  const allIds = info.cards.map(c => c.row.id)
  const visible = visibleCardIds(db, v, allIds, loop.workspace)
  const prs = prStates(db, [...visible])
  const cards = info.cards.filter(c => visible.has(c.row.id)).map(c => {
    const link = info.links.get(c.row.id)
    return {
      id: c.row.id,
      title: c.row.title,
      status: c.row.status,
      group: c.group,
      needs_you: c.needs_you,
      bots_handling: c.bots_handling,
      decision_ids: c.decision_ids,
      parent_id: c.row.parent_id,
      pr_url: c.row.pr_url,
      pr_number: c.row.pr_number,
      prs: prs.get(c.row.id) ?? [],
      // The card's final summary, for the review view (design §9.4: "final summaries one tap away").
      final_summary: c.row.status === 'done' || c.row.status === 'cancelled'
        ? (c.row.last_session_summary ? clip(c.row.last_session_summary, FINAL_SUMMARY_MAX, { trim: true }) : null)
        : null,
      inherited_from: link?.inherited_from ?? null,
      linked_by: link?.linked_by ?? null,
      linked_at: link?.linked_at ?? null,
      updated_at: c.row.updated_at,
    }
  })
  // Open decisions: the loop's own and those on cards the viewer can open. All of
  // them count toward the status above; a hidden card's decision is a number only.
  const decisions: Array<Record<string, unknown>> = []
  for (const id of info.open_decision_ids) {
    try {
      const d = db.prepare('SELECT * FROM decisions WHERE id = ?').get(id) as Record<string, unknown> | undefined
      if (!d) continue
      const oid = d.objective_id == null ? null : Number(d.objective_id)
      if (oid != null && !visible.has(oid)) continue
      decisions.push({ id: d.id, objective_id: oid, loop_id: d.loop_id ?? null, created_at: d.created_at ?? null })
    } catch { /* decisions table absent */ }
  }
  const helpers = db.prepare('SELECT bot_slug, added_by, added_at, removed_at FROM loop_bots WHERE loop_id = ? ORDER BY added_at, bot_slug').all(loop.id)
  // Every goal change, oldest first, so the page and the review view can show the
  // original goal even when the change is older than the first timeline page (§9.3, §9.4).
  const goalChanges = (db.prepare(
    "SELECT id, at, actor_type, actor, meta FROM loop_events WHERE loop_id = ? AND kind = 'goal_changed' ORDER BY id",
  ).all(loop.id) as Array<{ id: number; at: string; actor_type: string; actor: string; meta: string | null }>).map(e => {
    const meta = (parseJson(e.meta) ?? {}) as { old_goal?: unknown; new_goal?: unknown }
    return {
      id: e.id,
      at: e.at,
      actor_type: e.actor_type,
      actor: e.actor,
      old_goal: typeof meta.old_goal === 'string' ? meta.old_goal : null,
      new_goal: typeof meta.new_goal === 'string' ? meta.new_goal : null,
    }
  })
  return {
    ...row,
    context: loop.context,
    origin_ref: loop.origin_ref,
    origin_excerpt: loop.origin_excerpt,
    origin_why: loop.origin_why,
    completion_summary: loop.completion_summary,
    completion_outcomes: parseJson(loop.completion_outcomes),
    close_note: loop.close_note,
    closed_by: loop.closed_by_user_id != null ? { id: loop.closed_by_user_id, username: names.get(loop.closed_by_user_id) ?? null } : null,
    sent_back_count: loop.sent_back_count,
    stuck_since: loop.stuck_since,
    helper_history: helpers,
    goal_changes: goalChanges,
    cards,
    hidden_cards: info.cards.length - cards.length,
    decisions,
    hidden_decisions: info.open_decision_ids.length - decisions.length,
    timeline: loopTimelineFor(db, v, loop),
  }
}
