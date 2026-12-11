/**
 * Host wiring for the unstick path (obj 902669; rules in unstick.ts). The sweep
 * (sweep-host.ts) and the Unstick button (routes/loops.ts) use the same deps, so
 * there is ONE wake path: `enqueueLoopWake` kind `stuck` on the card-wake outbox.
 *
 * The workspace's fallback bot: `settings.loops_fallback_bot:<workspace>`, else
 * `settings.loops_fallback_bot` (each a chat slug, or several separated by
 * commas, best first), else every bot whose High Agency is awake, by slug. A bot
 * is only used when it can actually be woken in the loop's workspace.
 */
import type Database from 'better-sqlite3'
import type { LoopRow } from '../../../../shared/loops.js'
import { readSetting } from '../../lib/settings.js'
import { sqlTime } from '../../lib/sqlite-util.js'
import { enqueueLoopWake, resolveLoopWakeRoute } from '../agent-chat/loop-wakes.js'
import type { RouteOptions } from '../agent-chat/card-wake-routing.js'
import { loadSupervisedBots } from '../high-agency-supervisor.js'
import type { UnstickDeps, UnstickWakeResult } from './unstick.js'

type Db = Database.Database

export const LOOPS_FALLBACK_BOT_SETTING = 'loops_fallback_bot'

function slugs(raw: string | null | undefined): string[] {
  return String(raw ?? '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean)
}

/** The fallback bots configured for a workspace, best first (no High Agency default). */
export function configuredFallbackBots(db: Db, workspace: string): string[] {
  return [...new Set([...slugs(readSetting(db, `${LOOPS_FALLBACK_BOT_SETTING}:${workspace}`)), ...slugs(readSetting(db, LOOPS_FALLBACK_BOT_SETTING))])]
}

function awakeHighAgencyBots(db: Db): string[] {
  try {
    return loadSupervisedBots(db).filter(b => b.awake).map(b => b.slug.toLowerCase()).sort()
  } catch {
    return []
  }
}

/** Queue the `stuck` wake for the loop's owner and say which outbox row carries it. */
export function queueStuckWake(db: Db, w: { loopId: number; why: string; sourceId: number; userId: number | null; now?: boolean }, opts: RouteOptions = {}): UnstickWakeResult {
  const route = resolveLoopWakeRoute(db, w.loopId, w.userId, opts)
  if (!route.ok) return { ok: false, reason: route.reason }
  const eventKey = `cc_loop_wake_stuck_${w.loopId}_${w.sourceId}`
  const queued = enqueueLoopWake(db, { loopId: w.loopId, kind: 'stuck', why: w.why, userId: w.userId, sourceId: w.sourceId }, new Date(), opts)
  const row = queued ?? (db.prepare('SELECT id, status, skip_reason FROM bot_card_wakes WHERE event_id = ?').get(eventKey) as { id: number; status: string; skip_reason: string | null } | undefined)
  if (!row) return { ok: false, reason: 'the wake could not be queued' }
  let id = row.id
  if (row.status === 'skipped') {
    // Folded into a wake that is already queued for this bot and loop (or carried past the hourly cap): that row is the wake.
    const live = db.prepare(
      "SELECT id FROM bot_card_wakes WHERE lower(slug) = lower(?) AND objective_id = 0 AND loop_id = ? AND status IN ('pending', 'running') ORDER BY id DESC LIMIT 1",
    ).get(route.slug, w.loopId) as { id: number } | undefined
    if (!live) return { ok: false, reason: (row.skip_reason ?? 'the wake was skipped').replace(/^[a-z_]+:\s*/, '') }
    id = live.id
  }
  if (w.now) hurryStuckWake(db, id)
  return { ok: true, wakeId: id }
}

/** The Unstick button: a queued wake is due now, not after the debounce. */
export function hurryStuckWake(db: Db, wakeId: number): void {
  db.prepare("UPDATE bot_card_wakes SET next_attempt_at = ? WHERE id = ? AND status = 'pending'").run(sqlTime(), wakeId)
}

export function hostUnstickDeps(opts: RouteOptions = {}): UnstickDeps {
  return {
    wakeRefusal: (db, loop: LoopRow, slug, userId) => {
      const r = resolveLoopWakeRoute(db, loop.id, userId, { ...opts, asBot: slug })
      return r.ok ? null : r.reason
    },
    wake: (db, w) => queueStuckWake(db, w, opts),
    wakeState: (db, wakeId) => {
      const r = db.prepare('SELECT status, skip_reason, last_error FROM bot_card_wakes WHERE id = ?').get(wakeId) as { status: string; skip_reason: string | null; last_error: string | null } | undefined
      return r ? { status: r.status, error: r.status === 'failed' ? r.last_error : r.status === 'skipped' ? r.skip_reason : null } : null
    },
    hurryWake: hurryStuckWake,
    fallbackBots: (db, loop) => {
      const configured = configuredFallbackBots(db, loop.workspace)
      return configured.length ? configured : awakeHighAgencyBots(db)
    },
  }
}
