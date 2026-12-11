// ── Loop wakes: queue a turn of a loop's owner bot (obj 902221, docs/design/LOOPS.md §8.3) ──
//
// A loop wake is ONE turn of the loop's owner bot through the existing card-wake
// outbox (`bot_card_wakes`, obj 901328 / 901394), with `loop_id` set. Two shapes:
//
//   - a CARD wake on a card that is in a loop the woken bot owns: the existing
//     triggers (card ended, decision raised / answered on the card) queue it as
//     before and `enqueueCardWake` fills in `loop_id` (card-wake-routing.ts);
//   - a wake about the LOOP as a whole (`objective_id = 0`), queued here:
//       `decision_answered`  a person answered a loop-only decision (routes/decisions.ts)
//       `sent_back`          a person sent the loop back from review, with a note (routes/loops.ts)
//       `helper_reply`       a helper bot answered a message about the loop (bot-wake.ts)
//       `handoff`            the loop was handed to this bot (loop-tools.ts)
//       `stuck` / `idle`     the loop sweep (card 5) calls this too.
//
// The rules of card wakes are kept: debounce, one turn per bot + person +
// workspace batch (a batch never mixes loops), the per-loop window, the hourly
// cap, and an event the bot caused itself never wakes it. The answer of a loop
// wake is written on the loop's timeline as an `update`, not posted in the chat
// (`settings.loops_wake_post_to_chat`, default off) — card-wakes.ts.
//
// Nothing here runs while `settings.loops_enabled` is off.
import type Database from 'better-sqlite3'
import { getDb } from '../../db/index.js'
import { installedChatBots } from '../bots/card-owner.js'
import { loopsEnabled } from '../loops/core.js'
import { botMayUseWorkspace } from './bot-workspaces.js'
import { cardWakesGloballyEnabled, enqueueCardWake, firstPersonFor, getCardWakeSwitch, type EnqueuedCardWake, type RouteOptions } from './card-wake-routing.js'

/** Why a loop-only wake was queued. `need_kind` on the row is `loop_<kind>`. */
export const LOOP_WAKE_KINDS = ['decision_answered', 'sent_back', 'helper_reply', 'handoff', 'stuck', 'idle'] as const
export type LoopWakeKind = (typeof LOOP_WAKE_KINDS)[number]

export const LOOP_WAKE_PREFIX = 'loop_'
/** obj 902669: the `need_kind` of the wake that unsticks a loop (the sweep and the Unstick button). */
export const UNSTICK_WAKE_NEED = 'loop_stuck'

export function isLoopWakeKind(needKind: string): boolean {
  return needKind.startsWith(LOOP_WAKE_PREFIX) && (LOOP_WAKE_KINDS as readonly string[]).includes(needKind.slice(LOOP_WAKE_PREFIX.length))
}

export interface LoopWakeInput {
  loopId: number
  kind: LoopWakeKind
  /** One plain line: why the bot is woken. Server text (a person's note goes on the timeline, not here). */
  why: string
  /** The person the wake should act for, when one caused it (the answerer, the person who sent it back). */
  userId?: number | null
  /** A decision id, a bot message id, a loop event id: makes the event id unique and replay-safe. */
  sourceId?: number | null
  /** The bot that caused it, if any: never woken for its own doing. */
  causedByBot?: string | null
}

export type LoopWakeRoute =
  | { ok: true; slug: string; userId: number; workspace: string }
  | { ok: false; reason: string }

interface LoopLite { id: number; workspace: string; owner_bot: string; state: string; requested_by_user_id: number | null }

function lower(v: unknown): string {
  return String(v ?? '').trim().toLowerCase()
}

/**
 * Who a loop wake goes to, and for whom it acts. Re-checked at run time by the
 * drain. Fails closed: any refusal = no wake (the loop page and the prompt block
 * still show it).
 */
export function resolveLoopWakeRoute(db: Database.Database, loopId: number, preferUserId: number | null = null, opts: RouteOptions & { asBot?: string | null } = {}): LoopWakeRoute {
  try {
    if (!loopsEnabled(db)) return { ok: false, reason: 'loops are switched off' }
    if (!cardWakesGloballyEnabled(db)) return { ok: false, reason: 'card wakes are switched off' }
    const loop = db.prepare('SELECT id, workspace, owner_bot, state, requested_by_user_id FROM loops WHERE id = ?').get(loopId) as LoopLite | undefined
    if (!loop) return { ok: false, reason: 'the loop no longer exists' }
    if (loop.state !== 'open' && loop.state !== 'review') return { ok: false, reason: `the loop is ${loop.state}` }
    // obj 902669: `asBot` asks "could THIS bot be woken for the loop?" (the fallback bot, before the loop is handed to it).
    const want = opts.asBot ?? loop.owner_bot
    const bots = opts.chatBots ?? installedChatBots()
    const bot = bots.find(b => lower(b.slug) === lower(want))
    if (!bot) return { ok: false, reason: opts.asBot ? `${want} is not an installed chat bot` : `the owner bot ${want} is not an installed chat bot` }
    if (!getCardWakeSwitch(bot.slug, db).enabled) return { ok: false, reason: `${bot.slug} has card wakes switched off` }
    if (!botMayUseWorkspace(bot.slug, loop.workspace)) return { ok: false, reason: `${bot.slug} may not work in ${loop.workspace}` }
    const userId = firstPersonFor(db, [preferUserId, loop.requested_by_user_id], bot.slug, loop.workspace)
    if (userId == null) return { ok: false, reason: 'nobody shares the workspace with the bot' }
    return { ok: true, slug: bot.slug, userId, workspace: loop.workspace }
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) }
  }
}

/** Queue one wake about a loop as a whole. null = not queued (off, refused, or already queued for this event). */
export function enqueueLoopWake(db: Database.Database = getDb(), w: LoopWakeInput, now: Date = new Date(), opts: RouteOptions = {}): EnqueuedCardWake | null {
  const route = resolveLoopWakeRoute(db, w.loopId, w.userId ?? null, opts)
  if (!route.ok) {
    if (loopsEnabled(db)) console.log(`[loop-wakes] no ${w.kind} wake for L-${w.loopId}: ${route.reason}`)
    return null
  }
  const stamp = w.sourceId != null ? String(w.sourceId) : String(now.getTime())
  return enqueueCardWake(db, {
    event_id: `cc_loop_wake_${w.kind}_${w.loopId}_${stamp}`,
    slug: route.slug,
    objective_id: 0,
    loop_id: w.loopId,
    workspace: route.workspace,
    user_id: route.userId,
    source_event_id: w.sourceId ?? null,
    self_caused: !!w.causedByBot && lower(w.causedByBot) === lower(route.slug),
    need_kind: `${LOOP_WAKE_PREFIX}${w.kind}`,
    need_why: w.why,
  }, now)
}
