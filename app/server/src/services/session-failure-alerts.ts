/**
 * One owner-bot alert per card per session-failure type (obj 902840).
 *
 * Card sessions that stop early (account usage limit, no output, a crash, a
 * stall, a full disk) are retried or resumed automatically. When a retry is not
 * possible the card's owner has to hear about it, but only ONCE per failure type:
 * on 2026-12-08 the usage limit sent one Telegram line per card (22 sessions on
 * 21 cards), and a card that stalled again after a restart woke its bot again.
 *
 * `alertOwnerBotOnce` is the one door:
 *   - the FIRST failure of a type on a card claims the (card, type) row in
 *     `session_failure_alerts` and alerts the card's OWNER BOT: an in-product card
 *     wake with a deterministic event id (`cc_failure_<card>_<type>`, so a replay
 *     cannot queue a second one). A card with no chat-bot owner (or card wakes
 *     off) gets one AlertBell alert with a per-card, per-type dedup key instead.
 *   - every later failure of that type only bumps `occurrences` / `last_at` and
 *     the caller's own activity line on the card. No alert, no wake, no message.
 *
 * `repeatStalledWakeSuppressed` lets the needs_agent ladder (agent-webhooks.ts)
 * drop the `stalled` wake of a card whose latest stall/crash flag was a REPEAT of
 * a type its owner bot was already told about. Never throws.
 */
import type Database from 'better-sqlite3'
import { initSessionFailureAlertSchema } from '../db/schema/session-failure-alerts.js'

export const SESSION_FAILURE_TYPES = ['usage_limit', 'no_output', 'crash', 'stall', 'disk_full'] as const
export type SessionFailureType = (typeof SESSION_FAILURE_TYPES)[number]

const TYPE_TEXT: Record<SessionFailureType, string> = {
  usage_limit: 'the AI account usage limit',
  no_output: 'a session that ended with no output',
  crash: 'a session that crashed mid-turn',
  stall: 'a stalled session',
  disk_full: 'a full server disk',
}

export interface FailureCard {
  id: number
  title?: string | null
  workspace?: string | null
  owner_bot?: string | null
  agent_context?: string | null
  assigned_user_id?: number | null
  created_by?: number | null
}

export interface FailureClaim {
  /** True only for the first failure of this type on this card. */
  first: boolean
  occurrences: number
}

const ensured = new WeakSet<Database.Database>()
function ensure(db: Database.Database): void {
  if (ensured.has(db)) return
  initSessionFailureAlertSchema(db)
  ensured.add(db)
}

function sqlNow(ms: number): string {
  return new Date(ms).toISOString().replace('T', ' ').slice(0, 19)
}

/** Claim (card, type). First call → `first: true`; later calls count. */
export function claimFailureAlert(
  db: Database.Database,
  objectiveId: number,
  type: SessionFailureType,
  reason: string,
  nowMs: number = Date.now(),
): FailureClaim {
  ensure(db)
  const at = sqlNow(nowMs)
  const ins = db.prepare(
    `INSERT OR IGNORE INTO session_failure_alerts (objective_id, failure_type, first_at, last_at, occurrences, last_reason)
     VALUES (?, ?, ?, ?, 1, ?)`,
  ).run(objectiveId, type, at, at, reason.slice(0, 500))
  if (ins.changes === 1) return { first: true, occurrences: 1 }
  db.prepare(
    `UPDATE session_failure_alerts SET occurrences = occurrences + 1, last_at = ?, last_reason = ?
      WHERE objective_id = ? AND failure_type = ?`,
  ).run(at, reason.slice(0, 500), objectiveId, type)
  const n = db.prepare('SELECT occurrences FROM session_failure_alerts WHERE objective_id = ? AND failure_type = ?')
    .pluck().get(objectiveId, type) as number | undefined
  return { first: false, occurrences: Number(n) || 2 }
}

/** How many times a (card, type) failure has been seen (0 = never). */
export function failureOccurrences(db: Database.Database, objectiveId: number, type: SessionFailureType): number {
  try {
    ensure(db)
    return Number(db.prepare('SELECT occurrences FROM session_failure_alerts WHERE objective_id = ? AND failure_type = ?')
      .pluck().get(objectiveId, type)) || 0
  } catch {
    return 0
  }
}

export interface OwnerBotRoute { ok: true; slug: string; userId: number; workspace: string }

export interface FailureAlertDeps {
  /** The card's owner chat bot, or null (no chat-bot owner / wakes off). */
  route?: (card: FailureCard) => OwnerBotRoute | null
  /** Queue one card wake for the owner bot. */
  wake?: (w: { eventId: string; route: OwnerBotRoute; objectiveId: number; why: string }) => void
  /** Fallback when there is no owner bot: one AlertBell alert. */
  alert?: (a: { title: string; message: string; dedupKey: string; url: string }) => void
  now?: () => number
}

/** `queued` = production delivery runs in the background (owner bot, else an alert). */
export type FailureAlertOutcome = 'owner_bot' | 'alert' | 'queued' | 'suppressed' | 'failed'

export function failureEventId(objectiveId: number, type: SessionFailureType): string {
  return `cc_failure_${objectiveId}_${type}`
}

/**
 * Alert the card's owner bot about a session failure, at most once per card per
 * failure type. Returns what happened. Never throws.
 */
export function alertOwnerBotOnce(
  db: Database.Database,
  card: FailureCard,
  type: SessionFailureType,
  reason: string,
  deps: FailureAlertDeps = {},
): FailureAlertOutcome {
  try {
    const nowMs = (deps.now ?? Date.now)()
    const claim = claimFailureAlert(db, card.id, type, reason, nowMs)
    if (!claim.first) return 'suppressed'
    const why = whyText(card.id, type, reason)
    if (deps.route || deps.wake || deps.alert) {
      return deliver(db, card, type, why, deps.route ?? (() => null), deps.wake ?? (() => {}), deps.alert ?? (() => {}))
    }
    // Production delivery is loaded lazily: the stall watchdog imports this
    // module and must stay free of the chat / notifier / websocket graph.
    void import('./session-failure-delivery.js')
      .then(m => deliver(db, card, type, why, m.ownerBotRoute, m.ownerBotWake(db), m.failureAlert))
      .catch(err => console.warn(`[session-failure] delivery for #${card.id} (${type}) failed: ${(err as Error)?.message ?? err}`))
    return 'queued'
  } catch (err) {
    console.warn(`[session-failure] alert for #${card.id} (${type}) failed: ${(err as Error)?.message ?? err}`)
    return 'failed'
  }
}

/**
 * The needs_agent ladder asks: is this card's `stalled` need a REPEAT of a stall
 * / crash its owner bot was already told about? True when the newest
 * stall-or-crash row for the card has been seen more than once.
 */
export function repeatStalledWakeSuppressed(db: Database.Database, objectiveId: number): boolean {
  try {
    ensure(db)
    const r = db.prepare(
      `SELECT occurrences FROM session_failure_alerts
        WHERE objective_id = ? AND failure_type IN ('stall', 'crash')
        ORDER BY last_at DESC, occurrences DESC LIMIT 1`,
    ).get(objectiveId) as { occurrences: number } | undefined
    return !!r && Number(r.occurrences) > 1
  } catch {
    return false
  }
}

function whyText(id: number, type: SessionFailureType, reason: string): string {
  return `Card #${id} stopped on ${TYPE_TEXT[type]}: ${reason}`.slice(0, 900) +
    ' You get this once per card for this kind of failure; later repeats only show on the card.'
}

function deliver(
  db: Database.Database,
  card: FailureCard,
  type: SessionFailureType,
  why: string,
  route: NonNullable<FailureAlertDeps['route']>,
  wake: NonNullable<FailureAlertDeps['wake']>,
  alert: NonNullable<FailureAlertDeps['alert']>,
): FailureAlertOutcome {
  try {
    const r = route(card)
    if (r) {
      wake({ eventId: failureEventId(card.id, type), route: r, objectiveId: card.id, why })
    } else {
      alert({
        title: `Card #${card.id}: ${TYPE_TEXT[type]}`,
        message: `${card.title ?? ''}\n${why}`.trim(),
        dedupKey: `session-failure:${card.id}:${type}`,
        url: `/objectives/${card.id}`,
      })
    }
    db.prepare('UPDATE session_failure_alerts SET delivered_to = ? WHERE objective_id = ? AND failure_type = ?')
      .run(r ? `bot:${r.slug}` : 'alert', card.id, type)
    return r ? 'owner_bot' : 'alert'
  } catch (err) {
    console.warn(`[session-failure] delivery for #${card.id} (${type}) failed: ${(err as Error)?.message ?? err}`)
    return 'failed'
  }
}
