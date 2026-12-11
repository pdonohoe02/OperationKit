/**
 * Loops service core (obj 902217, docs/design/LOOPS.md §3, §4, §10).
 *
 * Shared by every file in services/loops/: the typed refusal, the actor shape,
 * the loop read, and the settings (read at point of use, never cached).
 *
 * Deliberately has NO imports from the rest of the server beyond the shared
 * types: `linkInheritedLoop` (cards.ts) is called from every card insert path,
 * so this module must never pull a route, the WebSocket layer or the DB
 * singleton into those files' import graphs. Every function takes the `db`.
 */
import type Database from 'better-sqlite3'
import type { LoopRow, LoopState } from '../../../../shared/loops.js'
import { readSettingTrimmed } from '../../lib/settings.js'

type Db = Database.Database

/** Refusal codes. Each maps to one HTTP status for the REST card (card 2). */
export type LoopErrorCode =
  | 'invalid_input' // 400
  | 'not_found' // 404 (also a card in another workspace: its existence never leaks)
  | 'not_allowed' // 403: this actor may not do this to this loop
  | 'not_owner' // 403: only the owner bot may do this
  | 'not_active' // 409: the loop is closed or dropped
  | 'invalid_transition' // 409: e.g. close an open loop
  | 'card_in_other_loop' // 409: details.loop_id names the other loop
  | 'cards_running' // 409: complete refused, details.card_ids
  | 'open_decisions' // 409: complete refused, details.decision_ids
  | 'fyi_not_allowed' // 409: complete as FYI refused, details.card_ids (obj 902832)

const STATUS: Record<LoopErrorCode, number> = {
  invalid_input: 400,
  not_found: 404,
  not_allowed: 403,
  not_owner: 403,
  not_active: 409,
  invalid_transition: 409,
  card_in_other_loop: 409,
  cards_running: 409,
  open_decisions: 409,
  fyi_not_allowed: 409,
}

export class LoopError extends Error {
  readonly code: LoopErrorCode
  readonly status: number
  readonly details: Record<string, unknown>
  constructor(code: LoopErrorCode, message: string, details: Record<string, unknown> = {}) {
    super(message)
    this.name = 'LoopError'
    this.code = code
    this.status = STATUS[code]
    this.details = details
  }
}

/**
 * Who is acting. The acting BOT is always server-derived by the caller (the
 * chat bot running the turn, the wake's bot, or a key's checked `as_bot`);
 * this service never infers a bot from text. `keyId` / `keyLabel` are
 * recorded on the event when an agent key wrote it (design §5.1).
 */
export type LoopActor =
  | { type: 'person'; userId: number; keyId?: number | null; keyLabel?: string | null }
  | { type: 'bot'; slug: string; actsForUserId?: number | null; keyId?: number | null; keyLabel?: string | null }
  | { type: 'system'; job: string }

/** The `loop_events.actor` value: user id, bot slug, or the system job name. */
export function actorName(a: LoopActor): string {
  if (a.type === 'person') return String(a.userId)
  if (a.type === 'bot') return a.slug
  return a.job
}

/** The `linked_by` / `added_by` stamp: `user:<id>`, `bot:<slug>`, `system:<job>`. */
export function actorStamp(a: LoopActor): string {
  if (a.type === 'person') return `user:${a.userId}`
  if (a.type === 'bot') return `bot:${a.slug}`
  return `system:${a.job}`
}

/** Key provenance for an event's meta (design §5.1). Empty when no key wrote it. */
export function actorKeyMeta(a: LoopActor): Record<string, unknown> {
  if (a.type === 'system') return {}
  const out: Record<string, unknown> = {}
  if (a.keyId != null) out.key_id = a.keyId
  if (a.keyLabel) out.key_label = a.keyLabel
  if (a.type === 'bot' && a.actsForUserId != null) out.acts_for_user_id = a.actsForUserId
  return out
}

/** A chat slug: lowercase letters, digits and dashes (the agent-file rule). */
const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/

export function checkBotSlug(raw: unknown, field = 'bot'): string {
  const s = typeof raw === 'string' ? raw.trim() : ''
  if (!SLUG_RE.test(s)) throw new LoopError('invalid_input', `${field} must be a bot chat slug (lowercase letters, digits and dashes)`)
  return s
}

/** Trimmed non-empty text, at most `max` chars; otherwise a 400. */
export function requiredText(raw: unknown, field: string, max: number): string {
  const s = typeof raw === 'string' ? raw.trim() : ''
  if (!s) throw new LoopError('invalid_input', `${field} is required`)
  if (s.length > max) throw new LoopError('invalid_input', `${field} is longer than ${max} characters`)
  return s
}

/** Trimmed text or null; longer than `max` is a 400. */
export function optionalText(raw: unknown, field: string, max: number): string | null {
  if (raw == null) return null
  if (typeof raw !== 'string') throw new LoopError('invalid_input', `${field} must be text`)
  const s = raw.trim()
  if (!s) return null
  if (s.length > max) throw new LoopError('invalid_input', `${field} is longer than ${max} characters`)
  return s
}

export const TITLE_MAX = 200
export const GOAL_MAX = 2000
export const CONTEXT_MAX = 4000
export const WHY_MAX = 500
export const NOTE_MAX = 2000
export const SUMMARY_MAX = 4000

/** ISO timestamp with milliseconds, the same shape the column defaults write. */
export function nowIso(): string {
  return new Date().toISOString()
}

/** `datetime('now')`-shaped ('YYYY-MM-DD HH:MM:SS', UTC) or ISO → epoch ms; null when unreadable. */
export function parseDbTime(s: string | null | undefined): number | null {
  if (!s) return null
  const iso = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d+)?$/.test(s) ? `${s.replace(' ', 'T')}Z` : s
  const ms = Date.parse(iso)
  return Number.isFinite(ms) ? ms : null
}

export function getLoop(db: Db, id: number): LoopRow | null {
  return (db.prepare('SELECT * FROM loops WHERE id = ?').get(id) as LoopRow | undefined) ?? null
}

export function requireLoop(db: Db, id: number): LoopRow {
  const l = Number.isInteger(id) && id > 0 ? getLoop(db, id) : null
  if (!l) throw new LoopError('not_found', `Loop ${id} not found`)
  return l
}

/** Open or in review: the states in which a loop's cards, helpers and owner may change. */
export function isActiveState(s: LoopState): boolean {
  return s === 'open' || s === 'review'
}

export function requireActive(l: LoopRow): void {
  if (!isActiveState(l.state)) {
    throw new LoopError('not_active', `Loop L-${l.id} is ${l.state}; a person must reopen it first`, { state: l.state })
  }
}

/** A bot actor must be the loop's owner bot. A person or the system passes. */
export function requireOwnerOrPerson(l: LoopRow, a: LoopActor, what: string): void {
  if (a.type === 'bot' && a.slug !== l.owner_bot) {
    throw new LoopError('not_owner', `Only the owner bot (${l.owner_bot}) may ${what} on L-${l.id}`)
  }
}

/** Active (not removed) helper slugs of a loop. */
export function activeHelpers(db: Db, loopId: number): string[] {
  return (db.prepare('SELECT bot_slug FROM loop_bots WHERE loop_id = ? AND removed_at IS NULL ORDER BY added_at, bot_slug').all(loopId) as Array<{ bot_slug: string }>).map(r => r.bot_slug)
}

// ── settings (read at point of use) ──────────────────────────────────────────

/** The kill switch. OFF unless the row says exactly '1' (no row = off). */
export function loopsEnabled(db: Db): boolean {
  return readSettingTrimmed(db, 'loops_enabled') === '1'
}

function positiveNumberSetting(db: Db, key: string, fallback: number): number {
  const n = Number(readSettingTrimmed(db, key))
  return Number.isFinite(n) && n > 0 ? n : fallback
}

/** No progress for this many hours = stuck (owner-approved default 48). */
export function loopsStuckAfterHours(db: Db): number {
  return positiveNumberSetting(db, 'loops_stuck_after_hours', 48)
}

/** High Agency bots get a nudge wake on an open loop idle this long (default 12). */
export function loopsIdleNudgeHours(db: Db): number {
  return positiveNumberSetting(db, 'loops_idle_nudge_hours', 12)
}

/** A loop wake also posts to the bot chat only when this is '1' (owner-approved default: off). */
export function loopsWakePostToChat(db: Db): boolean {
  return readSettingTrimmed(db, 'loops_wake_post_to_chat') === '1'
}
