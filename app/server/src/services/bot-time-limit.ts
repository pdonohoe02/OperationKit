/**
 * A time limit a BOT asks for when it files a card (obj 902644).
 *
 * Before this, a card a bot filed from chat could only start by itself when an
 * admin had saved a workspace job time limit; the chat tools had no way to give
 * a card a limit, so every such card came back to the owner as a "what run
 * limit should this card get?" decision.
 *
 * Now `create_objective` and `repo_session_start` take `time_limit_minutes`.
 * The value is pinned on the card with `setObjectiveCeiling`, i.e. the SAME
 * per-card ceiling `resolveConfiguredCeiling` already reads first, so the start
 * guard (`guardAutoStartCeiling`) and the runner stop (`enforceRunningCeiling`)
 * honour it with no second code path.
 *
 * The cap is the admin's and this file holds no number (owner decision #405,
 * option C: an install-wide default cap saved as a setting, a workspace may
 * override it):
 *
 *   1. `settings.job_bot_time_limit_cap_ms:<workspace>` when an admin saved one
 *      for that workspace (Automations > System > Queue auto-start, the workspace's
 *      "Longest limit a bot may set").
 *   2. else `settings.job_bot_time_limit_cap_ms`, the install-wide default cap
 *      (same page, "Longest limit a bot may set, all workspaces").
 *   3. else the workspace's own job time limit (`job_wallclock_ceiling_ms:<ws>`,
 *      then the global one): a bot may ask for LESS than the admin's limit,
 *      never more.
 *   4. else there is no cap, and a bot may not set a limit at all (fail closed):
 *      with nothing configured an unattended start stays an admin's call.
 *
 * A request above the cap is refused with the cap in the message; it is never
 * clamped silently, so the bot (and the person reading the chat) knows.
 */
import type { Database } from 'better-sqlite3'
import { readSetting } from '../lib/settings.js'
import { isFiniteCeiling, parseFiniteCeiling, resolveConfiguredCeiling, setObjectiveCeiling } from './job-accounting.js'

const MINUTE_MS = 60_000

/** Where an admin sets the workspace limit, in the words of the app. One string, used by every message. */
export const JOB_TIME_LIMIT_SETTING_PATH = 'Automations > System > Queue auto-start > Job time limit (minutes)'
/** Where an admin sets the cap on what a bot may ask for. */
export const BOT_TIME_LIMIT_CAP_SETTING_PATH = 'Automations > System > Queue auto-start > Longest limit a bot may set (minutes)'
/** Where an admin sets the install-wide default cap every workspace without its own cap uses. */
export const DEFAULT_BOT_TIME_LIMIT_CAP_SETTING_PATH = 'Automations > System > Queue auto-start > Longest limit a bot may set, all workspaces (minutes)'

/** The install-wide default cap (decision #405). No row = not set; nothing seeds it. */
export const DEFAULT_BOT_TIME_LIMIT_CAP_KEY = 'job_bot_time_limit_cap_ms'

export function botTimeLimitCapKey(workspace: string): string {
  return `${DEFAULT_BOT_TIME_LIMIT_CAP_KEY}:${workspace}`
}

/** The install-wide default cap in whole minutes, or null when none is saved. */
export function resolveDefaultBotTimeLimitCap(db: Database): number | null {
  const ms = parseFiniteCeiling(readSetting(db, DEFAULT_BOT_TIME_LIMIT_CAP_KEY))
  return ms === null ? null : Math.floor(ms / MINUTE_MS)
}

export interface BotTimeLimitCap {
  /** Whole minutes a bot may ask for at most, or null when a bot may not set a limit here. */
  minutes: number | null
  /**
   * `cap` = the workspace's own cap; `default_cap` = the install-wide default cap;
   * `time_limit` = the workspace (or global) job time limit stands in; `none`.
   */
  source: 'cap' | 'default_cap' | 'time_limit' | 'none'
}

/** The most a bot may ask for in this workspace. Never invents a number. */
export function resolveBotTimeLimitCap(db: Database, workspace: string | null | undefined): BotTimeLimitCap {
  if (workspace) {
    const capMs = parseFiniteCeiling(readSetting(db, botTimeLimitCapKey(workspace)))
    if (capMs !== null) return { minutes: Math.floor(capMs / MINUTE_MS), source: 'cap' }
  }
  const defaultCap = resolveDefaultBotTimeLimitCap(db)
  if (defaultCap !== null) return { minutes: defaultCap, source: 'default_cap' }
  if (workspace) {
    const wsMs = parseFiniteCeiling(readSetting(db, `job_wallclock_ceiling_ms:${workspace}`))
    if (wsMs !== null) return { minutes: Math.floor(wsMs / MINUTE_MS), source: 'time_limit' }
  }
  const globalMs = parseFiniteCeiling(readSetting(db, 'job_wallclock_ceiling_ms'))
  if (globalMs !== null) return { minutes: Math.floor(globalMs / MINUTE_MS), source: 'time_limit' }
  return { minutes: null, source: 'none' }
}

const CAP_SOURCE_WORDS: Record<BotTimeLimitCap['source'], string> = {
  cap: 'the admin\'s cap for bots in this workspace',
  default_cap: 'the admin\'s cap for bots in all workspaces',
  time_limit: 'the workspace job time limit',
  none: 'no cap',
}
const CAP_SOURCE_PATH: Record<BotTimeLimitCap['source'], string> = {
  cap: BOT_TIME_LIMIT_CAP_SETTING_PATH,
  default_cap: DEFAULT_BOT_TIME_LIMIT_CAP_SETTING_PATH,
  time_limit: JOB_TIME_LIMIT_SETTING_PATH,
  none: DEFAULT_BOT_TIME_LIMIT_CAP_SETTING_PATH,
}

export type BotTimeLimitCheck =
  | { ok: true; minutes: number | null }
  | { ok: false; code: 'invalid_time_limit' | 'time_limit_above_cap' | 'time_limit_no_cap'; error: string }

/**
 * Check the `time_limit_minutes` a bot passed. Absent → `{ ok, minutes: null }`
 * (the workspace limit, if any, applies as before). Present → a whole number of
 * minutes, at least 1, at most the workspace's cap.
 */
export function checkBotTimeLimit(db: Database, workspace: string, raw: unknown): BotTimeLimitCheck {
  if (raw === undefined || raw === null || raw === '') return { ok: true, minutes: null }
  const n = typeof raw === 'string' && /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : raw
  if (typeof n !== 'number' || !Number.isInteger(n) || n < 1) {
    return { ok: false, code: 'invalid_time_limit', error: 'time_limit_minutes must be a whole number of minutes, 1 or more. The card was NOT filed.' }
  }
  const cap = resolveBotTimeLimitCap(db, workspace)
  if (cap.minutes === null || cap.minutes < 1) {
    return {
      ok: false,
      code: 'time_limit_no_cap',
      error:
        `A bot cannot set a time limit in ${workspace} yet: an admin has saved no cap for bots (for this workspace or for all workspaces) and no job time limit there. ` +
        `An admin sets one at ${DEFAULT_BOT_TIME_LIMIT_CAP_SETTING_PATH} or ${JOB_TIME_LIMIT_SETTING_PATH}. Leave time_limit_minutes out to file the card without a limit. The card was NOT filed.`,
    }
  }
  if (n > cap.minutes) {
    return {
      ok: false,
      code: 'time_limit_above_cap',
      error:
        `time_limit_minutes ${n} is above the most a bot may set in ${workspace}: ${cap.minutes} minutes ` +
        `(${CAP_SOURCE_WORDS[cap.source]}). ` +
        `Ask for ${cap.minutes} or less; only an admin can raise it, at ${CAP_SOURCE_PATH[cap.source]}. The card was NOT filed.`,
    }
  }
  return { ok: true, minutes: n }
}

/**
 * Pin a checked bot limit on the card as the card's own limit. The card's own
 * cost ceiling is kept when it has one; otherwise the workspace's advisory cost
 * ceiling is carried over, because a card row replaces the workspace row whole
 * in `resolveConfiguredCeiling`. `workspace` must be the CARD's own workspace.
 */
export function pinBotTimeLimit(db: Database, objectiveId: number, workspace: string | null, minutes: number, botSlug: string): void {
  const own = db
    .prepare('SELECT cost_ceiling_usd FROM objective_job_accounting WHERE objective_id = ?')
    .get(objectiveId) as { cost_ceiling_usd: number | null } | undefined
  const costUsd = isFiniteCeiling(own?.cost_ceiling_usd) ? own!.cost_ceiling_usd : resolveConfiguredCeiling(db, 0, workspace).costUsd
  setObjectiveCeiling(db, objectiveId, { wallclockMs: minutes * MINUTE_MS, costUsd, source: `bot:${botSlug}` })
}

/** One sentence for an "already filed" note when the limit a replay carried was not put on the card. */
export function limitNotAppliedLine(db: Database, objectiveId: number, status: string, minutes: number): string {
  const why = status !== 'queue'
    ? `the card is ${status}, and a limit is only added while a card waits in queue`
    : cardHasOwnTimeLimit(db, objectiveId)
      ? 'the card already has a time limit of its own'
      : 'the card was left as it is'
  return ` The ${minutes}-minute time limit you passed was NOT applied: ${why}.`
}

/** True when the card carries its own finite time limit (set by anyone). */
export function cardHasOwnTimeLimit(db: Database, objectiveId: number): boolean {
  const row = db
    .prepare('SELECT wallclock_ceiling_ms FROM objective_job_accounting WHERE objective_id = ?')
    .get(objectiveId) as { wallclock_ceiling_ms: number | null } | undefined
  return isFiniteCeiling(row?.wallclock_ceiling_ms)
}

/**
 * One line a bot is told when its card was filed but will not start by itself
 * for lack of a limit: why, where an admin fixes it, and what the bot can do.
 */
export function noTimeLimitLine(db: Database, workspace: string, tool: string): string {
  const cap = resolveBotTimeLimitCap(db, workspace)
  const self = cap.minutes !== null && cap.minutes >= 1
    ? `You can set one yourself: call ${tool} again for the SAME card (same title and description, or the same idempotency_key) with time_limit_minutes (up to ${cap.minutes}); the limit is put on this card, no second card is filed.`
    : `A bot cannot set one here until an admin saves a cap for bots (${DEFAULT_BOT_TIME_LIMIT_CAP_SETTING_PATH}) or a job time limit (then pass time_limit_minutes).`
  return `it has no time limit: none on the card and none saved for ${workspace} (an admin sets the workspace one at ${JOB_TIME_LIMIT_SETTING_PATH}). ${self}`
}

/** The tool argument, defined once for every chat tool that files a card. */
export const TIME_LIMIT_MINUTES_ARG = {
  type: 'integer',
  minimum: 1,
  description:
    'Optional. Stop this card after this many minutes of running, counted across every attempt. It becomes the card\'s own time limit, ' +
    'so the card can start by itself in a workspace with no saved limit. You may ask for at most the workspace\'s cap (the result names it when you go over; nothing is filed then). ' +
    'Leave it out to use the workspace\'s job time limit. Pick what the job needs, not the maximum.',
} as const

/** Appended to the description of every tool that files a card. */
export const TIME_LIMIT_TOOL_HINT =
  'A card only starts by itself when it has a time limit: the workspace\'s saved one, or one you pass as time_limit_minutes (within the admin\'s cap). ' +
  'Do not ask the person for a run limit per card; pass time_limit_minutes instead.'
