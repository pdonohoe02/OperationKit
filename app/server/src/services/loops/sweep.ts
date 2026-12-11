/**
 * The loop sweep (obj 902224, card 5 of docs/design/LOOPS.md §8.6, §8.3, §11).
 *
 * No model. Host only, every 5 minutes, and a no-op while
 * `settings.loops_enabled` is not '1'. One pass does, in order:
 *
 *   1. MIRROR. New `objective_events` rows of linked cards become `card_status`
 *      events on their loop: a card moved to working / review / done /
 *      cancelled, or its PR opened or merged. Read forward from
 *      `settings.loops_card_event_cursor`; only events from after the card
 *      joined the loop, and only for loops that are open or in review. The card
 *      paths are not changed: the triggers that write `objective_events` stay
 *      the one source.
 *   2. HEALTH. Every open loop is re-checked. It is stuck when any of:
 *        a. a linked, unfinished card is stalled (`classifyAccountability`, obj
 *           900367, with the configured window) or blocked, and no decision is
 *           open on that card (a card waiting only on a secret is already an
 *           ask to a person, like a decision, so it does not count);
 *        b. no `update`, `card_status` or `card_linked` event for
 *           `loops_stuck_after_hours` (owner-approved default 48), measured from
 *           the loop's start (created / reopened / sent back) at the earliest;
 *        c. no unfinished linked card and no owner activity for 24 hours.
 *      A change writes `stuck` / `unstuck` with the reason. A loop that left
 *      `open` while stuck goes back to `ok` (`unstuck`). Then the UNSTICK step
 *      (obj 902669, unstick.ts): a stuck loop nobody picked up wakes its owner
 *      bot once per stuck period (`enqueueLoopWake` kind `stuck`, with a
 *      `unstick_wake` timeline line); a wake that could not be queued, failed,
 *      or ended with the loop still stuck passes the loop to the workspace's
 *      fallback bot, and after that marks it as needing a person, with the reason.
 *   3. IDLE NUDGES. An open, healthy loop whose owner bot has High Agency on
 *      (awake: switched on, routine enabled, not auto-paused) and that saw no
 *      activity at all for `loops_idle_nudge_hours` (12) gets ONE `idle` wake
 *      per quiet stretch (the wake id is keyed on the last activity time).
 *   4. DECISIONS. Loop-only decisions on a closed or dropped loop are withdrawn
 *      (`clearStaleDecisionsForLoop`, the card-3 stale rule).
 *   5. NOTIFICATIONS (§11). New loop events, read forward from
 *      `settings.loops_notify_event_cursor` (first run starts at the newest
 *      event, so history is never re-announced): `marked_complete` →
 *      `loops:review`, `stuck` → `loops:stuck`, `handoff` → `loops:handoff`
 *      (all ON by default since obj 902818 — a stall or handoff an install
 *      never visits the Feed to see is no longer silent). One review alert per
 *      loop per review round: closing, sending back or dropping the loop marks
 *      it read, and `unstuck` clears the stuck alert. The bell links to the
 *      loop page.
 *
 * Nothing here is sent to chat, email or Telegram. Writes: `loop_events`
 * (through `appendLoopEvent`, the only writer), `loops.health / stuck_reason /
 * stuck_since`, the two cursor settings, card-wake rows and alerts.
 */
import type Database from 'better-sqlite3'
import { formatLoopId, type LoopRow } from '../../../../shared/loops.js'
import { classifyAccountability } from '../../lib/accountability.js'
import { stalledWindowMinutes } from '../accountability.js'
import { loopsEnabled, loopsIdleNudgeHours, loopsStuckAfterHours, nowIso, parseDbTime, type LoopActor } from './core.js'
import { advanceUnstick, type UnstickDeps } from './unstick.js'
import { appendLoopEvent } from './events.js'
import { readSetting } from '../../lib/settings.js'

type Db = Database.Database

/** How often the host runs the sweep. */
export const LOOP_SWEEP_INTERVAL_MS = 5 * 60_000
/** "Nothing running and the owner idle" (design §8.6 rule c). */
export const LOOP_OWNER_IDLE_HOURS = 24
/** Settings keys of the two forward-only cursors. */
export const CARD_EVENT_CURSOR = 'loops_card_event_cursor'
export const NOTIFY_EVENT_CURSOR = 'loops_notify_event_cursor'

/** objective_events ids looked at per batch, and batches per pass (a backlog drains over a few passes). */
const MIRROR_ID_WINDOW = 5000
const MIRROR_MAX_BATCHES = 20
const NOTIFY_BATCH = 500

const SWEEP_ACTOR: LoopActor = { type: 'system', job: 'loop-sweep' }
/** Card statuses that are mirrored onto the loop (design §3 `card_status`). */
const MIRRORED_STATUSES = new Set(['working', 'review', 'done', 'cancelled'])
const FINISHED = new Set(['done', 'cancelled'])
/** Events that count as progress for rule b, and the start events it is measured from at the earliest. */
const PROGRESS_KINDS = ['update', 'card_status', 'card_linked']
const START_KINDS = ['created', 'reopened', 'sent_back']

/** What the sweep calls outward, injectable so a test needs no bot files, WebSocket or mailer. */
export interface LoopSweepDeps {
  /** Queue one loop-only idle wake; returns whether a row was written. (The stuck wake goes through `unstick`.) */
  wake: (db: Db, w: { loopId: number; kind: 'idle'; why: string; sourceId: number }) => boolean
  /** obj 902669: the unstick path (owner bot → fallback bot → a person). */
  unstick: UnstickDeps
  /** Raise one bell notification (`notify` in services/notifier.ts). */
  notify: (args: { severity: 'normal'; title: string; message: string; source: string; kind: string; dedup_key: string; url: string }) => void
  /** Mark every unread alert with this dedup key read. */
  resolveAlert: (dedupKey: string) => void
  /** Chat slugs (lower-case) of bots whose High Agency is awake. */
  awakeHighAgencyBots: (db: Db) => Set<string>
  /** Withdraw a closed / dropped loop's loop-only decisions; returns how many. */
  clearLoopDecisions: (db: Db, loopId: number) => number
  /** The loop page URL. */
  loopUrl: (id: number) => string
}

export interface LoopSweepResult {
  ran: boolean
  mirrored: number
  stuck: number[]
  unstuck: number[]
  /** obj 902669: loops whose owner (or fallback) bot was woken to unstick them in this pass. */
  woken: number[]
  /** Loops that no bot could take in this pass: they now need a person. */
  needs_person: number[]
  nudged: number[]
  decisions_withdrawn: number
  notified: number
}

// ── small helpers ───────────────────────────────────────────────────────────

function writeSetting(db: Db, key: string, value: string): void {
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value)
}

function cursorOf(db: Db, key: string): number | null {
  const raw = readSetting(db, key)
  if (raw == null || raw.trim() === '') return null
  const n = Number(raw)
  return Number.isSafeInteger(n) && n >= 0 ? n : null
}

export { parseDbTime }

function shortTitle(t: string | null | undefined, max = 80): string {
  const s = (t ?? '').replace(/\s+/g, ' ').trim() || '(untitled)'
  return s.length > max ? `${s.slice(0, max - 1)}…` : s
}

function hours(ms: number): number {
  return Math.floor(ms / 3_600_000)
}

function tableCols(db: Db, table: string): Set<string> {
  try {
    return new Set((db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map(c => c.name))
  } catch {
    return new Set()
  }
}

// ── 1. mirror card moves ─────────────────────────────────────────────────────

interface CardEventRow {
  id: number
  objective_id: number
  kind: string
  from_value: string | null
  to_value: string | null
  detail: string | null
  created_at: string
  loop_id: number
  linked_at: string
  title: string | null
}

/** What one `objective_events` row says on the loop, or null when it is not mirrored. */
export function mirrorLine(e: Pick<CardEventRow, 'objective_id' | 'kind' | 'from_value' | 'to_value' | 'detail' | 'title'>): { body: string; prUrl: string | null } | null {
  const card = `Card #${e.objective_id} "${shortTitle(e.title)}"`
  if (e.kind === 'status' && e.to_value && MIRRORED_STATUSES.has(e.to_value)) {
    return { body: `${card} moved to ${e.to_value}${e.from_value ? ` (was ${e.from_value})` : ''}.`, prUrl: null }
  }
  if (e.kind === 'pr') {
    const url = e.detail && /^https?:\/\//.test(e.detail) ? e.detail.slice(0, 500) : null
    if (e.from_value == null) return { body: `${card}: pull request opened.`, prUrl: url }
    if (e.to_value === 'merged') return { body: `${card}: pull request merged.`, prUrl: url }
  }
  return null
}

/**
 * First run (no cursor): start just before the first event that could belong
 * to a linked card, so a card linked before the sweep ever ran still has its
 * moves mirrored, without scanning the whole history.
 */
function initialCardCursor(db: Db): number {
  const earliest = db.prepare('SELECT MIN(linked_at) AS t FROM loop_cards').get() as { t: string | null }
  if (!earliest?.t) {
    const max = db.prepare('SELECT MAX(id) AS m FROM objective_events').get() as { m: number | null }
    return max?.m ?? 0
  }
  const first = db.prepare('SELECT MIN(id) AS m FROM objective_events WHERE datetime(created_at) >= datetime(?)').get(earliest.t) as { m: number | null }
  if (first?.m != null) return first.m - 1
  const max = db.prepare('SELECT MAX(id) AS m FROM objective_events').get() as { m: number | null }
  return max?.m ?? 0
}

export function mirrorCardEvents(db: Db): number {
  const top = (db.prepare('SELECT MAX(id) AS m FROM objective_events').get() as { m: number | null })?.m ?? 0
  let cursor = cursorOf(db, CARD_EVENT_CURSOR)
  if (cursor == null) {
    cursor = initialCardCursor(db)
    writeSetting(db, CARD_EVENT_CURSOR, String(cursor))
  }
  if (cursor > top) {
    // The events table was rebuilt or pruned under us: start again from its end.
    writeSetting(db, CARD_EVENT_CURSOR, String(top))
    return 0
  }
  const select = db.prepare(
    `SELECT oe.id, oe.objective_id, oe.kind, oe.from_value, oe.to_value, oe.detail, oe.created_at,
            lc.loop_id, lc.linked_at, o.title
       FROM objective_events oe
       JOIN loop_cards lc ON lc.objective_id = oe.objective_id
       JOIN loops l ON l.id = lc.loop_id
       LEFT JOIN objectives o ON o.id = oe.objective_id
      WHERE oe.id > ? AND oe.id <= ?
        AND oe.kind IN ('status', 'pr')
        AND l.state IN ('open', 'review')
        AND datetime(oe.created_at) >= datetime(lc.linked_at, '-1 second')
      ORDER BY oe.id`,
  )
  let mirrored = 0
  for (let batch = 0; batch < MIRROR_MAX_BATCHES && cursor < top; batch++) {
    const from = cursor
    const to = Math.min(top, from + MIRROR_ID_WINDOW)
    db.transaction(() => {
      for (const e of select.all(from, to) as CardEventRow[]) {
        const line = mirrorLine(e)
        if (!line) continue
        const atMs = parseDbTime(e.created_at)
        appendLoopEvent(db, {
          loopId: e.loop_id,
          actor: SWEEP_ACTOR,
          kind: 'card_status',
          body: line.body,
          objectiveId: e.objective_id,
          prUrl: line.prUrl,
          meta: { source: 'objective_events', objective_event_id: e.id, card_event: e.kind, from: e.from_value, to: e.to_value },
          at: atMs != null ? new Date(atMs).toISOString() : undefined,
        })
        mirrored++
      }
      writeSetting(db, CARD_EVENT_CURSOR, String(to))
    })()
    cursor = to
  }
  return mirrored
}

// ── 2. health ────────────────────────────────────────────────────────────────

interface LinkedCard {
  id: number
  status: string
  title: string | null
  deleted_at: string | null
  has_blockers: number | null
  blocked_reason: string | null
  ai_review_verdict: string | null
  needs_secret: string | null
  waiting_on: string | null
  next_check_at: string | null
  last_meaningful_progress_at: string | null
  updated_at: string | null
  session_id: string | null
}

function linkedCards(db: Db, loopId: number, cols: Set<string>): LinkedCard[] {
  const opt = (c: string) => (cols.has(c) ? `o.${c}` : `NULL AS ${c}`)
  return db.prepare(
    `SELECT o.id, o.status, o.title, ${opt('deleted_at')}, ${opt('has_blockers')}, ${opt('blocked_reason')}, ${opt('ai_review_verdict')},
            ${opt('needs_secret')}, ${opt('waiting_on')}, ${opt('next_check_at')}, ${opt('last_meaningful_progress_at')},
            ${opt('updated_at')}, ${opt('session_id')}
       FROM loop_cards lc JOIN objectives o ON o.id = lc.objective_id
      WHERE lc.loop_id = ? ORDER BY o.id`,
  ).all(loopId) as LinkedCard[]
}

function openDecisionCards(db: Db, ids: number[]): Set<number> {
  const out = new Set<number>()
  if (!ids.length) return out
  try {
    const rows = db.prepare(
      `SELECT DISTINCT objective_id FROM decisions WHERE state = 'open' AND objective_id IN (${ids.map(() => '?').join(',')})`,
    ).all(...ids) as Array<{ objective_id: number }>
    for (const r of rows) out.add(r.objective_id)
  } catch { /* no decisions table yet: no card has an open decision */ }
  return out
}

function lastEventAt(db: Db, loopId: number, kinds: string[], ownerBot?: string): number | null {
  const ownerSql = ownerBot ? ` OR (actor_type = 'bot' AND lower(actor) = lower(?))` : ''
  const row = db.prepare(
    `SELECT MAX(at) AS t FROM loop_events WHERE loop_id = ? AND (kind IN (${kinds.map(() => '?').join(',')})${ownerSql})`,
  ).get(loopId, ...kinds, ...(ownerBot ? [ownerBot] : [])) as { t: string | null }
  return parseDbTime(row?.t ?? null)
}

/** The first reason (design §8.6 order a → b → c) this open loop is stuck, or null. */
export function stuckReasonFor(
  db: Db,
  loop: Pick<LoopRow, 'id' | 'owner_bot' | 'created_at'>,
  now: Date,
  opts: { stuckAfterHours: number; stalledAfterMinutes: number | null; cols?: Set<string> },
): string | null {
  const cols = opts.cols ?? tableCols(db, 'objectives')
  const cards = linkedCards(db, loop.id, cols).filter(c => !c.deleted_at)
  const unfinished = cards.filter(c => !FINISHED.has(c.status))
  const asked = openDecisionCards(db, unfinished.map(c => c.id))

  // a. a stalled or blocked card nobody has asked about
  for (const c of unfinished) {
    if (asked.has(c.id)) continue
    const v = classifyAccountability(c, now, { stalledAfterMinutes: opts.stalledAfterMinutes })
    if (v.state === 'stalled') return `card #${c.id} "${shortTitle(c.title, 60)}" is stalled and no decision is open about it`
    if (v.state === 'blocked') {
      const onlySecret = !(Number(c.has_blockers) > 0) && c.ai_review_verdict !== 'blocked'
      if (!onlySecret) return `card #${c.id} "${shortTitle(c.title, 60)}" is blocked and no decision is open about it`
    }
  }

  const nowMs = now.getTime()
  const createdMs = parseDbTime(loop.created_at) ?? nowMs
  // b. no progress for the stuck window
  const progressMs = Math.max(createdMs, lastEventAt(db, loop.id, [...PROGRESS_KINDS, ...START_KINDS]) ?? 0)
  const windowMs = opts.stuckAfterHours * 3_600_000
  if (nowMs - progressMs >= windowMs) {
    return `no update, card move or new card for ${hours(nowMs - progressMs)} hours (limit ${opts.stuckAfterHours})`
  }

  // c. nothing running and the owner idle
  if (unfinished.length === 0) {
    const ownerMs = Math.max(createdMs, lastEventAt(db, loop.id, [...START_KINDS, 'handoff'], loop.owner_bot) ?? 0)
    if (nowMs - ownerMs >= LOOP_OWNER_IDLE_HOURS * 3_600_000) {
      return `no card is open and ${loop.owner_bot} has done nothing on it for ${hours(nowMs - ownerMs)} hours`
    }
  }
  return null
}

// ── the pass ─────────────────────────────────────────────────────────────────

export function runLoopSweep(db: Db, deps: LoopSweepDeps, now: Date = new Date()): LoopSweepResult {
  const out: LoopSweepResult = { ran: false, mirrored: 0, stuck: [], unstuck: [], woken: [], needs_person: [], nudged: [], decisions_withdrawn: 0, notified: 0 }
  if (!loopsEnabled(db)) return out
  out.ran = true

  // 1. mirror
  try {
    out.mirrored = mirrorCardEvents(db)
  } catch (err) {
    console.warn('[loop-sweep] mirror failed:', err instanceof Error ? err.message : err)
  }

  // 2. health
  const stuckAfterHours = loopsStuckAfterHours(db)
  const stalledAfterMinutes = stalledWindowMinutes(db)
  const cols = tableCols(db, 'objectives')
  const active = db.prepare("SELECT * FROM loops WHERE state = 'open' OR health = 'stuck' OR unstick_stage IS NOT NULL ORDER BY id").all() as LoopRow[]
  const stuckNow = new Set<number>()
  for (const loop of active) {
    try {
      const reason = loop.state === 'open' ? stuckReasonFor(db, loop, now, { stuckAfterHours, stalledAfterMinutes, cols }) : null
      if (reason) stuckNow.add(loop.id)
      if (reason && loop.health !== 'stuck') {
        const at = nowIso()
        db.transaction(() => {
          db.prepare("UPDATE loops SET health = 'stuck', stuck_reason = ?, stuck_since = ? WHERE id = ?").run(reason, at, loop.id)
          appendLoopEvent(db, { loopId: loop.id, actor: SWEEP_ACTOR, kind: 'stuck', body: `Stuck: ${reason}.`, meta: { reason } })
        })()
        out.stuck.push(loop.id)
      } else if (reason && loop.stuck_reason !== reason) {
        db.prepare('UPDATE loops SET stuck_reason = ? WHERE id = ?').run(reason, loop.id)
      } else if (!reason && loop.health === 'stuck') {
        const why = loop.state === 'open' ? 'moving again' : `the loop is ${loop.state}`
        db.transaction(() => {
          db.prepare("UPDATE loops SET health = 'ok', stuck_reason = NULL, stuck_since = NULL WHERE id = ?").run(loop.id)
          appendLoopEvent(db, { loopId: loop.id, actor: SWEEP_ACTOR, kind: 'unstuck', body: `No longer stuck: ${why}.`, meta: { was: loop.stuck_reason } })
        })()
        out.unstuck.push(loop.id)
      }
    } catch (err) {
      console.warn(`[loop-sweep] health check of ${formatLoopId(loop.id)} failed:`, err instanceof Error ? err.message : err)
    }
    // obj 902669: the unstick path. A loop that is stuck and not picked up yet wakes its
    // owner bot ONCE per stuck period; an ended wake is settled (outcome, fallback bot, person).
    try {
      const r = advanceUnstick(db, loop.id, deps.unstick)
      if (r?.woken) out.woken.push(loop.id)
      if (r?.stage === 'person') out.needs_person.push(loop.id)
    } catch (err) {
      console.warn(`[loop-sweep] unstick step of ${formatLoopId(loop.id)} failed:`, err instanceof Error ? err.message : err)
    }
  }

  // 3. idle nudges, only for owners with High Agency awake
  try {
    const awake = deps.awakeHighAgencyBots(db)
    if (awake.size) {
      const idleMs = loopsIdleNudgeHours(db) * 3_600_000
      for (const loop of active) {
        if (loop.state !== 'open' || stuckNow.has(loop.id) || !awake.has(loop.owner_bot.toLowerCase())) continue
        const lastMs = parseDbTime(loop.last_activity_at) ?? parseDbTime(loop.created_at)
        if (lastMs == null || now.getTime() - lastMs < idleMs) continue
        const queued = deps.wake(db, {
          loopId: loop.id,
          kind: 'idle',
          why: `${formatLoopId(loop.id)} has been quiet for ${hours(now.getTime() - lastMs)} hours. Check its cards, steer what stalled, and post one update if something changed.`,
          sourceId: Math.floor(lastMs / 1000),
        })
        if (queued) out.nudged.push(loop.id)
      }
    }
  } catch (err) {
    console.warn('[loop-sweep] idle nudges failed:', err instanceof Error ? err.message : err)
  }

  // 4. withdraw loop-only decisions on closed / dropped loops
  try {
    const ended = db.prepare(
      `SELECT DISTINCT d.loop_id FROM decisions d JOIN loops l ON l.id = d.loop_id
        WHERE d.state = 'open' AND d.objective_id IS NULL AND l.state IN ('closed', 'dropped')`,
    ).all() as Array<{ loop_id: number }>
    for (const r of ended) out.decisions_withdrawn += deps.clearLoopDecisions(db, r.loop_id)
  } catch (err) {
    // No decisions table / loop_id column yet: nothing to withdraw. Anything else is a real failure.
    const msg = err instanceof Error ? err.message : String(err)
    if (!/no such (table|column)/i.test(msg)) console.warn('[loop-sweep] loop decision withdrawal failed:', msg)
  }

  // 5. notifications
  try {
    out.notified = notifyLoopEvents(db, deps)
  } catch (err) {
    console.warn('[loop-sweep] notifications failed:', err instanceof Error ? err.message : err)
  }
  return out
}

/** Bell notification keys (design §11). */
export const LOOP_NOTIFY_SOURCE = 'loops'
export const reviewAlertKey = (loopId: number) => `loops:review:${loopId}`
export const stuckAlertKey = (loopId: number) => `loops:stuck:${loopId}`

function notifyLoopEvents(db: Db, deps: LoopSweepDeps): number {
  let cursor = cursorOf(db, NOTIFY_EVENT_CURSOR)
  if (cursor == null) {
    // First run: never announce history.
    const max = (db.prepare('SELECT MAX(id) AS m FROM loop_events').get() as { m: number | null })?.m ?? 0
    writeSetting(db, NOTIFY_EVENT_CURSOR, String(max))
    return 0
  }
  const rows = db.prepare(
    `SELECT e.id, e.loop_id, e.kind, e.actor, e.body, l.title, l.owner_bot
       FROM loop_events e JOIN loops l ON l.id = e.loop_id
      WHERE e.id > ? ORDER BY e.id LIMIT ?`,
  ).all(cursor, NOTIFY_BATCH) as Array<{ id: number; loop_id: number; kind: string; actor: string; body: string | null; title: string; owner_bot: string }>
  let sent = 0
  for (const e of rows) {
    const ref = formatLoopId(e.loop_id)
    const title = shortTitle(e.title)
    const url = deps.loopUrl(e.loop_id)
    switch (e.kind) {
      case 'marked_complete':
        deps.notify({
          severity: 'normal', source: LOOP_NOTIFY_SOURCE, kind: 'review', dedup_key: reviewAlertKey(e.loop_id), url,
          title: `${ref} ${title} is complete and waits for your review`,
          message: `${e.owner_bot} marked ${ref} "${title}" complete. Open it to close it or send it back.`,
        })
        sent++
        break
      case 'stuck':
        deps.notify({
          severity: 'normal', source: LOOP_NOTIFY_SOURCE, kind: 'stuck', dedup_key: stuckAlertKey(e.loop_id), url,
          title: `${ref} ${title} is stuck`,
          message: `${e.body ?? 'The loop is stuck.'} Its owner bot (${e.owner_bot}) is woken to unstick it; the loop page shows what happened.`,
        })
        sent++
        break
      case 'handoff':
        deps.notify({
          severity: 'normal', source: LOOP_NOTIFY_SOURCE, kind: 'handoff', dedup_key: `loops:handoff:${e.loop_id}:${e.id}`, url,
          title: `${ref} ${title} was handed to ${e.owner_bot}`,
          message: `${ref} "${title}" now belongs to ${e.owner_bot}.`,
        })
        sent++
        break
      case 'unstuck':
        deps.resolveAlert(stuckAlertKey(e.loop_id))
        break
      case 'closed':
      case 'sent_back':
      case 'dropped':
        deps.resolveAlert(reviewAlertKey(e.loop_id))
        if (e.kind !== 'sent_back') deps.resolveAlert(stuckAlertKey(e.loop_id))
        break
    }
    // Per event: a throw on a later event must not re-send the ones already delivered.
    writeSetting(db, NOTIFY_EVENT_CURSOR, String(e.id))
  }
  return sent
}
