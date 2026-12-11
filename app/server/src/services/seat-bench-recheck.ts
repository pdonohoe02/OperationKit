/**
 * Throttled auto-recheck before refusing a start (obj 902607, client issue #15).
 *
 * A Claude seat that hit its usage limit is benched until the reset time in the
 * error. When the person resets usage on Claude's side (or the bench was wrong),
 * the board kept saying "all Claude seats are unavailable" until that time.
 *
 * So before a start is refused because EVERY Claude seat is down and at least one
 * is cooling down after a usage limit, the scheduler re-tests ONE seat: the one
 * whose reset is soonest, at most once per seat per 15 minutes. The probe and
 * what it changes are exactly the slot health check's (`checkSlot`): a served
 * turn clears the bench, a real limit keeps it (with the reset the probe reports),
 * a dead sign-in parks it, anything else leaves it alone.
 *
 * Throttle state is in memory: a restart may allow one extra probe per seat,
 * which costs a few subscription tokens and no money.
 */
import type { SlotCheckOutcome } from '@operationkit/shared'
import { claudePoolSummary, isClaudeRotationSlot, listSeatRecords, type AccountSlot, type ClaudePoolSummary } from './account-router.js'
import { checkSlot } from './account-health-check.js'
import { seatHealth } from './seat-pool.js'

/** At most one automatic recheck per seat in this window. */
export const AUTO_RECHECK_INTERVAL_MS = 15 * 60_000

const lastAutoRecheck = new Map<string, number>()

/** Tests only. */
export function resetAutoRecheckThrottle(): void {
  lastAutoRecheck.clear()
}

export interface AutoRecheckResult {
  /** True when a probe actually ran. */
  attempted: boolean
  seatId: string | null
  outcome: SlotCheckOutcome | null
  /** True when the seat is back in rotation (the start can be retried). */
  cleared: boolean
  /** Why nothing ran. */
  skipped?: 'seat_available' | 'no_limit_bench' | 'throttled'
}

export interface AutoRecheckDeps {
  now?: number
  seats?: () => AccountSlot[]
  pool?: () => ClaudePoolSummary
  check?: (seatId: string) => Promise<SlotCheckOutcome>
}

/**
 * The seat to re-test: an enabled Claude rotation seat cooling down after a
 * usage limit (not a short empty-reply rest), soonest reset first.
 */
export function soonestLimitBenchedSeat(seats: AccountSlot[], now: number): AccountSlot | null {
  let best: AccountSlot | null = null
  let bestAt = Infinity
  for (const s of seats) {
    if (!isClaudeRotationSlot(s)) continue
    if (seatHealth(s, now) !== 'cooling_down') continue
    if (s.cooldownReason === 'empty_turn') continue
    const at = Date.parse(s.rateLimitResetsAt!)
    if (at < bestAt) { best = s; bestAt = at }
  }
  return best
}

export async function recheckSoonestBenchedSeat(deps: AutoRecheckDeps = {}): Promise<AutoRecheckResult> {
  const now = deps.now ?? Date.now()
  const pool = (deps.pool ?? (() => claudePoolSummary()))()
  if (pool.available > 0) return { attempted: false, seatId: null, outcome: null, cleared: false, skipped: 'seat_available' }
  const seat = soonestLimitBenchedSeat((deps.seats ?? listSeatRecords)(), now)
  if (!seat) return { attempted: false, seatId: null, outcome: null, cleared: false, skipped: 'no_limit_bench' }
  const last = lastAutoRecheck.get(seat.id)
  if (last !== undefined && now - last < AUTO_RECHECK_INTERVAL_MS) {
    return { attempted: false, seatId: seat.id, outcome: null, cleared: false, skipped: 'throttled' }
  }
  // Stamp BEFORE the probe: two starts refused at once share one probe.
  lastAutoRecheck.set(seat.id, now)
  let outcome: SlotCheckOutcome
  try {
    outcome = await (deps.check ?? checkSlot)(seat.id)
  } catch {
    outcome = 'inconclusive'
  }
  const cleared = outcome === 'healthy' || outcome === 'unparked'
  console.log(`[seat-recheck] All Claude seats were down; re-tested ${seat.id} (reset was ${seat.rateLimitResetsAt}): ${outcome}${cleared ? ' — back in rotation' : ''}`)
  return { attempted: true, seatId: seat.id, outcome, cleared }
}

/**
 * The refusal text when no Claude seat can take a card: names the earliest
 * reset and where an admin re-tests a seat by hand.
 */
export function allClaudeSeatsDownMessage(objectiveId: number, earliestReset: string | null): string {
  const reset = earliestReset ? ` The earliest resets at ${earliestReset.replace('T', ' ').replace(/\.\d+Z$|Z$/, '')} UTC.` : ''
  return `All Claude seats are unavailable.${reset} If usage was reset on Claude's side, an admin can press Check now on the seat in Settings → Models to put it back. Objective ${objectiveId} queued for auto-retry.`
}
