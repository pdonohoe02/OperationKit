/**
 * Unstick: a stuck loop is picked up by a bot, by itself or from the Unstick
 * button (obj 902669). ONE wake path: the loop wake kind `stuck` that the sweep
 * has queued since obj 902224 (`enqueueLoopWake`), now with a visible trail.
 *
 *   owner bot woken ──outcome──▶ handled
 *        │ refused, wake failed, or the wake ended with no outcome
 *        ▼
 *   fallback bot (the loop is handed to it, then it is woken) ──outcome──▶ handled
 *        │ none configured, refused, failed, or no outcome
 *        ▼
 *   needs a person, with the reason in plain words (the loop reads "Needs you")
 *
 * An OUTCOME is one of the four ways an unstick wake may end (`unstickOutcomeSince`):
 * the loop was marked complete, a card was filed / linked / restarted, a decision
 * was raised on the loop or a linked card, or the loop was handed off.
 *
 * Every step is written on the loop's timeline (`unstick_wake`, `unstick_failed`,
 * `handoff`, `needs_person`), never only in a server log. The state lives in four
 * nullable `loops` columns (`unstick_stage / _reason / _event_id / _wake_id`).
 *
 * A wake is the bot, never the person: nothing here approves, closes or drops
 * anything, and the wake turn itself refuses the approval tools
 * (`lib/unstick-wake.ts`). The outward calls are injected (`UnstickDeps`) so the
 * rules are tested without bot files; the host wiring is `unstick-host.ts`.
 */
import type Database from 'better-sqlite3'
import { formatLoopId, type LoopRow, type LoopUnstickStage } from '../../../../shared/loops.js'
import { LoopError, loopsEnabled, parseDbTime, requireLoop, type LoopActor } from './core.js'
import { appendLoopEvent } from './events.js'
import { handoffLoop } from './bots.js'

type Db = Database.Database

export const UNSTICK_JOB = 'loop-unstick'
export const UNSTICK_ACTOR: LoopActor = { type: 'system', job: UNSTICK_JOB }

export type UnstickWakeResult = { ok: true; wakeId: number | null } | { ok: false; reason: string }

/** What the unstick path calls outward. */
export interface UnstickDeps {
  /** Why `slug` cannot be woken for this loop right now, in plain words; null = it can. */
  wakeRefusal: (db: Db, loop: LoopRow, slug: string, userId: number | null) => string | null
  /** Queue the `stuck` loop wake for the loop's CURRENT owner bot. */
  wake: (db: Db, w: { loopId: number; why: string; sourceId: number; userId: number | null; now?: boolean }) => UnstickWakeResult
  /** A queued wake's status (`pending` / `running` / `done` / `failed` / `skipped`) and error, or null when the row is gone. */
  wakeState: (db: Db, wakeId: number) => { status: string; error: string | null } | null
  /** Make a pending wake due now (the Unstick button). */
  hurryWake?: (db: Db, wakeId: number) => void
  /** The workspace's fallback bots, best first. The owner is filtered out here. */
  fallbackBots: (db: Db, loop: LoopRow) => string[]
}

export type UnstickOutcome = 'complete' | 'card' | 'decision' | 'handoff'

export interface UnstickResult {
  loop_id: number
  /** Where the loop is now. null = nothing to do (not stuck, not open, loops off). */
  stage: LoopUnstickStage | null
  /** The bot that was woken (stage owner / fallback). */
  bot: string | null
  /** Why it needs a person (stage person), or why nothing was done. */
  reason: string | null
  /** True when a wake was queued or hurried by this call. */
  woken: boolean
  /** One plain line for the person who pressed the button. */
  message: string
}

const WAKE_IN_FLIGHT = new Set(['pending', 'running'])

function setStage(db: Db, loopId: number, v: { stage: LoopUnstickStage | null; reason?: string | null; eventId?: number | null; wakeId?: number | null }): void {
  db.prepare('UPDATE loops SET unstick_stage = ?, unstick_reason = ?, unstick_event_id = ?, unstick_wake_id = ? WHERE id = ?')
    .run(v.stage, v.reason ?? null, v.eventId ?? null, v.wakeId ?? null, loopId)
}

function headEventId(db: Db, loopId: number): number {
  return (db.prepare('SELECT COALESCE(MAX(id), 0) AS m FROM loop_events WHERE loop_id = ?').get(loopId) as { m: number }).m
}

function sentence(s: string): string {
  const t = s.trim().replace(/[.\s]+$/, '')
  return t ? `${t}.` : ''
}

/** The wake's one-line brief (`need_why`, kept under the outbox's 1,000 characters). */
export function unstickWakeWhy(loop: Pick<LoopRow, 'id' | 'stuck_reason'>): string {
  const reason = (loop.stuck_reason ?? 'it has not moved').slice(0, 300)
  return (
    `${formatLoopId(loop.id)} is stuck: ${reason}. You are woken to unstick it. End this wake with exactly ONE of: ` +
    '(1) complete_loop when the goal is met, with one outcome line and its evidence per part of the goal; ' +
    '(2) file the next card with loop_id, or restart a linked card; ' +
    '(3) raise a decision on the loop, only for a real owner decision; ' +
    '(4) handoff_loop to a bot better placed to finish it. Your final answer is the loop update: say which one and why.'
  )
}

/**
 * Which of the four outcomes happened on this loop after timeline event
 * `sinceEventId` (the attempt's `unstick_wake`). null = none: still stuck.
 */
export function unstickOutcomeSince(db: Db, loop: LoopRow, sinceEventId: number): UnstickOutcome | null {
  if (loop.state === 'review') return 'complete'
  const rows = db.prepare(
    "SELECT kind, actor_type, actor, at FROM loop_events WHERE loop_id = ? AND id > ? AND kind IN ('marked_complete', 'card_linked', 'decision_raised', 'handoff') ORDER BY id",
  ).all(loop.id, sinceEventId) as Array<{ kind: string; actor_type: string; actor: string }>
  for (const e of rows) {
    if (e.kind === 'marked_complete') return 'complete'
    if (e.kind === 'card_linked') return 'card'
    if (e.kind === 'decision_raised') return 'decision'
    // The fallback hand-off the unstick path made itself is not the bot's outcome.
    if (e.kind === 'handoff' && !(e.actor_type === 'system' && e.actor === UNSTICK_JOB)) return 'handoff'
  }
  // A linked card restarted (moved back to queue / planning / working) since the attempt began.
  const since = db.prepare('SELECT at FROM loop_events WHERE id = ?').get(sinceEventId) as { at: string } | undefined
  const sinceMs = parseDbTime(since?.at)
  if (sinceMs != null) {
    try {
      const moved = db.prepare(
        `SELECT oe.created_at FROM objective_events oe JOIN loop_cards lc ON lc.objective_id = oe.objective_id
          WHERE lc.loop_id = ? AND oe.kind = 'status' AND oe.to_value IN ('queue', 'planning', 'working') ORDER BY oe.id DESC LIMIT 50`,
      ).all(loop.id) as Array<{ created_at: string }>
      // objective_events is stamped to the second: a restart in the attempt's own second counts.
      if (moved.some(m => (parseDbTime(m.created_at) ?? 0) >= Math.floor(sinceMs / 1000) * 1000)) return 'card'
    } catch { /* no objective_events table: no restart seen */ }
  }
  return null
}

interface Attempt {
  trigger: 'sweep' | 'button'
  /** The person who pressed Unstick. */
  userId: number | null
  /** Used for the first timeline line of the attempt, so the timeline records who pressed. */
  firstActor: LoopActor
  used: boolean
}

function nextActor(a: Attempt): LoopActor {
  if (a.used) return UNSTICK_ACTOR
  a.used = true
  return a.firstActor
}

/** Try to wake `slug` (the loop's current owner). Returns the failure in plain words, or null on success. */
function wakeOwner(db: Db, loopId: number, stage: 'owner' | 'fallback', deps: UnstickDeps, a: Attempt): string | null {
  const loop = requireLoop(db, loopId)
  const slug = loop.owner_bot
  const refusal = deps.wakeRefusal(db, loop, slug, a.userId)
  if (refusal) return refusal
  const r = deps.wake(db, { loopId, why: unstickWakeWhy(loop), sourceId: headEventId(db, loopId), userId: a.userId, now: a.trigger === 'button' })
  if (!r.ok) return r.reason
  const eventId = appendLoopEvent(db, {
    loopId,
    actor: nextActor(a),
    kind: 'unstick_wake',
    body: `Woken to unstick: ${slug} was asked to get this loop moving${a.trigger === 'button' ? ' (Unstick was pressed)' : ''}. ${sentence(`Stuck because ${loop.stuck_reason ?? 'it has not moved'}`)}`,
    meta: { stage, bot: slug, trigger: a.trigger, wake_id: r.wakeId, ...(a.userId != null ? { requested_by_user_id: a.userId } : {}) },
  })
  setStage(db, loopId, { stage, eventId, wakeId: r.wakeId })
  return null
}

function noteFailure(db: Db, loopId: number, a: Attempt, stage: 'owner' | 'fallback', bot: string, why: string, step: string): void {
  appendLoopEvent(db, {
    loopId, actor: nextActor(a), kind: 'unstick_failed',
    body: sentence(why),
    meta: { stage, bot, step, trigger: a.trigger, ...(a.userId != null ? { requested_by_user_id: a.userId } : {}) },
  })
}

/** Hand the loop to the first fallback bot that can be woken, and wake it. Returns the failures when none could. */
function tryFallback(db: Db, loopId: number, deps: UnstickDeps, a: Attempt, tried: Set<string>, because: string): { ok: true; bot: string } | { ok: false; why: string } {
  const loop = requireLoop(db, loopId)
  const candidates = [...new Set(deps.fallbackBots(db, loop).map(s => s.trim().toLowerCase()).filter(Boolean))].filter(s => !tried.has(s) && s !== loop.owner_bot.toLowerCase())
  if (candidates.length === 0) return { ok: false, why: `there is no fallback bot for the ${loop.workspace} workspace` }
  const failures: string[] = []
  for (const slug of candidates) {
    tried.add(slug)
    const refusal = deps.wakeRefusal(db, loop, slug, a.userId)
    if (refusal) {
      noteFailure(db, loopId, a, 'fallback', slug, `Could not pass this loop to the fallback bot ${slug}: ${refusal}`, 'refused')
      failures.push(`the fallback bot ${slug} could not be woken (${refusal})`)
      continue
    }
    try {
      handoffLoop(db, loopId, { actor: UNSTICK_ACTOR, toBot: slug, note: `Passed to the fallback bot ${slug} because ${because}.`, keepOldOwnerAsHelper: true })
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err)
      noteFailure(db, loopId, a, 'fallback', slug, `Could not pass this loop to the fallback bot ${slug}: ${why}`, 'handoff_failed')
      failures.push(`the loop could not be passed to the fallback bot ${slug} (${why})`)
      continue
    }
    const failed = wakeOwner(db, loopId, 'fallback', deps, a)
    if (!failed) return { ok: true, bot: slug }
    noteFailure(db, loopId, a, 'fallback', slug, `The fallback bot ${slug} now owns this loop but could not be woken: ${failed}`, 'wake_failed')
    failures.push(`the fallback bot ${slug} could not be woken (${failed})`)
  }
  return { ok: false, why: failures.join(', and ') }
}

function needsPerson(db: Db, loopId: number, a: Attempt, reason: string): string {
  const text = sentence(reason)
  const eventId = appendLoopEvent(db, { loopId, actor: nextActor(a), kind: 'needs_person', body: `Needs a person: ${text}`, meta: { reason: text, trigger: a.trigger } })
  setStage(db, loopId, { stage: 'person', reason: text, eventId })
  return text
}

/** Owner failed (`ownerWhy`): fallback, then a person. Runs inside the caller's transaction. */
function escalate(db: Db, loopId: number, deps: UnstickDeps, a: Attempt, tried: Set<string>, ownerWhy: string): UnstickResult {
  const fb = tryFallback(db, loopId, deps, a, tried, ownerWhy)
  if (fb.ok) {
    return { loop_id: loopId, stage: 'fallback', bot: fb.bot, reason: null, woken: true, message: `Passed to the fallback bot ${fb.bot}, which was woken to unstick it.` }
  }
  const reason = needsPerson(db, loopId, a, `no bot could take this loop: ${ownerWhy}, and ${fb.why}`)
  return { loop_id: loopId, stage: 'person', bot: null, reason, woken: false, message: `This loop needs a person. ${reason}` }
}

function nothing(loopId: number, reason: string, stage: LoopUnstickStage | null = null): UnstickResult {
  return { loop_id: loopId, stage, bot: null, reason, woken: false, message: reason }
}

/**
 * Start (or restart) the unstick path for a loop: wake its owner bot; if that
 * cannot be done, the fallback bot; if that cannot either, mark it as needing a
 * person. The sweep calls it when a loop turns stuck; the Unstick button calls
 * it with the person who pressed.
 */
export function startUnstick(db: Db, loopId: number, deps: UnstickDeps, opts: { trigger: 'sweep' | 'button'; userId?: number | null }): UnstickResult {
  if (!loopsEnabled(db)) return nothing(loopId, 'Loops are switched off.')
  const userId = opts.userId ?? null
  const a: Attempt = { trigger: opts.trigger, userId, used: false, firstActor: opts.trigger === 'button' && userId != null ? { type: 'person', userId } : UNSTICK_ACTOR }
  return db.transaction((): UnstickResult => {
    const loop = requireLoop(db, loopId)
    if (loop.state !== 'open') throw new LoopError('not_active', `Loop L-${loop.id} is ${loop.state}; only an open loop can be unstuck`, { state: loop.state })
    if (loop.health !== 'stuck' && loop.unstick_stage !== 'person') return nothing(loopId, `${formatLoopId(loopId)} is not stuck.`, loop.unstick_stage ?? null)

    // A wake of this attempt is still on its way: do not queue a second one.
    if ((loop.unstick_stage === 'owner' || loop.unstick_stage === 'fallback') && loop.unstick_wake_id != null) {
      const st = deps.wakeState(db, loop.unstick_wake_id)
      if (st && WAKE_IN_FLIGHT.has(st.status)) {
        if (opts.trigger !== 'button') return nothing(loopId, `${loop.owner_bot} has already been woken.`, loop.unstick_stage)
        if (st.status === 'running') return { loop_id: loopId, stage: loop.unstick_stage, bot: loop.owner_bot, reason: null, woken: false, message: `${loop.owner_bot} is already working on it.` }
        deps.hurryWake?.(db, loop.unstick_wake_id)
        const eventId = appendLoopEvent(db, {
          loopId, actor: nextActor(a), kind: 'unstick_wake',
          body: `Woken to unstick: ${loop.owner_bot} was asked to get this loop moving now (Unstick was pressed).`,
          meta: { stage: loop.unstick_stage, bot: loop.owner_bot, trigger: 'button', wake_id: loop.unstick_wake_id, hurried: true, ...(userId != null ? { requested_by_user_id: userId } : {}) },
        })
        setStage(db, loopId, { stage: loop.unstick_stage, eventId, wakeId: loop.unstick_wake_id })
        return { loop_id: loopId, stage: loop.unstick_stage, bot: loop.owner_bot, reason: null, woken: true, message: `${loop.owner_bot} was woken to unstick it.` }
      }
    }

    const owner = loop.owner_bot
    const failed = wakeOwner(db, loopId, 'owner', deps, a)
    if (!failed) return { loop_id: loopId, stage: 'owner', bot: owner, reason: null, woken: true, message: `${owner} was woken to unstick it.` }
    noteFailure(db, loopId, a, 'owner', owner, `Could not wake ${owner} to unstick this loop: ${failed}`, 'refused')
    return escalate(db, loopId, deps, a, new Set([owner.toLowerCase()]), `its owner bot ${owner} could not be woken (${failed})`)
  })()
}

/**
 * One sweep step for one loop: start the path for a loop that is stuck and was
 * not picked up yet, settle a wake that ended (outcome → handled; none → the
 * next bot, then a person), and clear the state when the loop moved on.
 */
export function advanceUnstick(db: Db, loopId: number, deps: UnstickDeps): UnstickResult | null {
  if (!loopsEnabled(db)) return null
  const loop = requireLoop(db, loopId)
  const stage = loop.unstick_stage ?? null
  if (loop.state !== 'open') {
    if (stage) setStage(db, loopId, { stage: null })
    return null
  }
  if (stage == null) return loop.health === 'stuck' ? startUnstick(db, loopId, deps, { trigger: 'sweep' }) : null
  if (stage === 'handled') {
    // One automatic wake per stuck period: cleared only when the loop moved again.
    if (loop.health !== 'stuck') setStage(db, loopId, { stage: null })
    return null
  }
  const since = loop.unstick_event_id ?? 0
  if (stage === 'person') {
    if (unstickOutcomeSince(db, loop, since)) setStage(db, loopId, { stage: loop.health === 'stuck' ? 'handled' : null })
    return null
  }
  // owner / fallback: wait for the wake, then look at what it did.
  const st = loop.unstick_wake_id != null ? deps.wakeState(db, loop.unstick_wake_id) : null
  if (st && WAKE_IN_FLIGHT.has(st.status)) return null
  const outcome = unstickOutcomeSince(db, loop, since)
  if (outcome) {
    setStage(db, loopId, { stage: loop.health === 'stuck' ? 'handled' : null })
    return null
  }
  const bot = loop.owner_bot
  const why = !st
    ? `${bot}'s wake was lost`
    : st.status === 'done'
      ? `${bot} was woken but the loop is still stuck: its wake ended without completing the loop, filing or restarting a card, raising a decision or handing it off`
      : `${bot}'s wake ${st.status === 'skipped' ? 'did not run' : 'failed'}${st.error ? ` (${st.error.slice(0, 200)})` : ''}`
  const a: Attempt = { trigger: 'sweep', userId: null, used: true, firstActor: UNSTICK_ACTOR }
  return db.transaction((): UnstickResult => {
    noteFailure(db, loopId, a, stage, bot, why, st?.status === 'done' ? 'no_outcome' : 'wake_failed')
    if (stage === 'owner') return escalate(db, loopId, deps, a, new Set([bot.toLowerCase()]), why)
    const reason = needsPerson(db, loopId, a, `no bot could unstick this loop: ${why}`)
    return { loop_id: loopId, stage: 'person', bot: null, reason, woken: false, message: `This loop needs a person. ${reason}` }
  })()
}
