/**
 * The ONE guarded path from a bot conversation to a board job (obj 900323).
 *
 * Every chat bot goes through here (obj 900960): a bot in the registry as its
 * validated owner, a bot outside it with `ownerBot: null`. The second kind gets
 * the same idempotency, duplicate guard, start decision and origin row; only the
 * registry check, the card's owner_bot and the footer differ.
 *
 * Gates G1-G4 and G12 all live here, because they are all the same decision:
 * *may this message become a card, and if so, exactly one card?*
 *
 * Order matters, and each step answers a question the next one may not re-ask:
 *
 *  1. **Authorize** (`bot-authorization.ts`) — person × bot × workspace, all
 *     supplied and all validated. Never inferred from a key label.
 *  2. **Idempotency** — `(thread_user_id, thread_agent_slug, idempotency_key)`
 *     is UNIQUE. A retried tool call, a double-submitted message and a provider
 *     that replays the same tool_use id all return the SAME card id with
 *     `reused: true`. This is exact-match replay protection, which the title
 *     guard below cannot provide.
 *  3. **Duplicate guard** — the existing `lib/objective-dedupe.ts` window, reused
 *     rather than reimplemented, so a bot that asks the same thing in different
 *     words-but-same-title does not open a second card. `force` overrides, and
 *     the refusal is recorded through the existing `recordDedupe` telemetry.
 *  4. **Job mode** — `read_only` only. The MVP ships no write mode at all; the
 *     column has a CHECK constraint so a future mode is a migration, not a typo.
 *  5. **Start decision** (`bot-job-start.ts`) — a bounded auto-start requires an
 *     EXPLICIT finite ceiling. No ceiling → the card is filed in `queue` with
 *     `start_mode = 'manual'`. Filing is not starting.
 *
 * The card is a perfectly ordinary board card. Nothing here is a parallel board:
 * it writes `objectives` + `agent_chat_cards` exactly as the existing chat tool
 * does, and adds ONE row (`bot_job_origins`) recording who asked and from where.
 */
import type { Database } from 'better-sqlite3'
import { getInitialStatus } from '@operationkit/shared'
import { depthForParent } from '../../lib/objective-depth.js'
import { linkInheritedLoop } from '../loops/cards.js'
import { findOpenDuplicate, isDuplicateGuardEnabled, recordDedupe } from '../../lib/objective-dedupe.js'
import { authorizeBotJob, type AuthorizeRefusal, type BotJobPrincipal } from './bot-authorization.js'
import { decideBotJobStart, type StartDecision } from './bot-job-start.js'
import { defaultModelIdIn } from '../model-registry.js'
import { cardHasOwnTimeLimit, checkBotTimeLimit, pinBotTimeLimit } from '../bot-time-limit.js'

/** The only job mode the MVP supports. Read-only is the whole security story. */
export const MVP_JOB_MODE = 'read_only' as const

export interface BotJobOrigin {
  objective_id: number
  thread_user_id: number
  thread_agent_slug: string
  owner_bot: string
  owner_user_id: number
  workspace: string
  job_mode: string
  idempotency_key: string
  start_mode: string
  created_at: string
}

export interface CreateBotJobInput {
  userId: number
  agentSlug: string
  /**
   * The registered bot that owns the card, or an explicit `null` for a chat bot
   * outside the bot registry (obj 900960). Null is refused when a registered
   * bot owns the thread, and it needs `chatBot`.
   */
  ownerBot: unknown
  /**
   * Only read when `ownerBot` is null: the unregistered chat bot's display
   * name (for the card footer) and the owner_bot to write on the card, which
   * the CALLER has already chosen (null = filed unowned).
   */
  chatBot?: { name: string; ownerBot: string | null }
  workspace: unknown
  title: string
  description: string
  /**
   * ONE checkable statement of what done looks like (obj 901496). Written to
   * the card's existing `completion_goal`, which the worker prompt already
   * renders as its hard requirement. Omitted → NULL, as before.
   */
  completionGoal?: string | null
  /**
   * obj 902644: the time limit the bot asks for, in whole minutes. Checked here
   * against the workspace's admin cap (`checkBotTimeLimit`; above the cap = refused,
   * nothing filed) and pinned as the card's OWN limit inside the filing
   * transaction, so the start decision below and the runner stop both read it
   * through the one resolver. On a replay it is put on the card already filed
   * only while that card is still queued and has no limit of its own.
   */
  timeLimitMinutes?: unknown
  /** Caller-stable key. A retry MUST reuse it; that is what makes G2 work. */
  idempotencyKey: string
  /** Who filled the card in (defaults to the requesting person). */
  agentContext?: string
  /** Model the card runs on (obj 900948). Omitted → the registry default, never the column default. */
  model?: string | null
  /**
   * File the card as a child of this card. The CALLER has already checked it
   * (visible to the person and the bot, same workspace, top-level, under the
   * child cap); here it is only written and depth derived from it.
   */
  parentId?: number | null
  /** Skip the title duplicate guard (never skips idempotency). */
  force?: boolean
  now?: Date
  /**
   * obj 902221: run inside the filing transaction, right after the insert (chat
   * create_objective links the card to its loop here). A throw rolls the card back.
   */
  afterInsert?: (db: Database, objectiveId: number) => void
}

export type CreateBotJobResult =
  | { ok: true; objectiveId: number; status: string; reused: boolean; reason: 'created' | 'idempotent_replay'; start: StartDecision; origin: BotJobOrigin }
  | { ok: false; code: AuthorizeRefusal | 'duplicate' | 'invalid' | 'invalid_time_limit' | 'time_limit_above_cap' | 'time_limit_no_cap'; error: string; existingId?: number }

function trimmed(v: unknown, max: number): string {
  return typeof v === 'string' ? v.trim().slice(0, max) : ''
}

export function getJobOrigin(db: Database, objectiveId: number): BotJobOrigin | null {
  return (db.prepare('SELECT * FROM bot_job_origins WHERE objective_id = ?').get(objectiveId) as BotJobOrigin | undefined) ?? null
}

export function findJobByIdempotency(db: Database, userId: number, agentSlug: string, key: string): BotJobOrigin | null {
  return (
    (db
      .prepare('SELECT * FROM bot_job_origins WHERE thread_user_id = ? AND thread_agent_slug = ? AND idempotency_key = ?')
      .get(userId, agentSlug, key) as BotJobOrigin | undefined) ?? null
  )
}

export function createBotJob(db: Database, input: CreateBotJobInput): CreateBotJobResult {
  const title = trimmed(input.title, 200)
  if (!title) return { ok: false, code: 'invalid', error: 'title is required' }
  const idempotencyKey = trimmed(input.idempotencyKey, 200)
  if (!idempotencyKey) {
    return { ok: false, code: 'invalid', error: 'idempotency_key is required — a bot job must be replay-safe by construction, not by hoping the caller never retries.' }
  }

  const auth = authorizeBotJob(db, {
    userId: input.userId,
    agentSlug: input.agentSlug,
    ownerBot: input.ownerBot,
    workspace: input.workspace,
  })
  if (!auth.ok) return { ok: false, code: auth.code, error: auth.error }
  const principal: BotJobPrincipal = auth.principal
  const chatBotName = trimmed(input.chatBot?.name, 200)
  if (!principal.bot && !chatBotName) {
    return { ok: false, code: 'invalid', error: 'chatBot.name is required when owner_bot is null' }
  }
  // What the card's owner_bot column gets: the registry id, or for a chat bot
  // outside the registry whatever the caller resolved (possibly nothing).
  const cardOwnerBot = principal.bot ? principal.bot.id : trimmed(input.chatBot?.ownerBot, 200) || null

  // obj 902644: a bot-set time limit is checked against the admin's cap BEFORE
  // anything is filed or changed.
  const limit = checkBotTimeLimit(db, principal.workspace, input.timeLimitMinutes)
  if (!limit.ok) return { ok: false, code: limit.code, error: limit.error }

  // (2) Exact replay. Checked BEFORE the title guard so a retry is a quiet
  // success rather than a "duplicate" refusal the caller has to interpret.
  const replay = findJobByIdempotency(db, principal.userId, principal.agentSlug, idempotencyKey)
  if (replay) {
    const row = db.prepare('SELECT status, workspace FROM objectives WHERE id = ?').get(replay.objective_id) as { status: string; workspace: string | null } | undefined
    // A retry that now names a limit puts it on the SAME card, when that card is
    // still waiting in queue with no limit of its own. Never a second card, and
    // never a change to a limit somebody already set or to a card that ran.
    if (limit.minutes !== null && row?.status === 'queue' && !cardHasOwnTimeLimit(db, replay.objective_id)) {
      // The replay lookup is not keyed by workspace, so the card found can sit in
      // ANOTHER workspace than the one this call names. The cap that counts is the
      // CARD's own workspace's: above it, refuse and pin nothing.
      const cardWorkspace = row.workspace || principal.workspace
      const own = checkBotTimeLimit(db, cardWorkspace, limit.minutes)
      if (!own.ok) {
        return { ok: false, code: own.code, error: own.error.replace('The card was NOT filed.', `Card #${replay.objective_id} (already filed, in ${cardWorkspace}) was NOT changed and nothing new was filed.`) }
      }
      pinBotTimeLimit(db, replay.objective_id, cardWorkspace, limit.minutes, principal.agentSlug)
      const start = decideBotJobStart(db, { objectiveId: replay.objective_id, workspace: cardWorkspace })
      db.prepare('UPDATE bot_job_origins SET start_mode = ? WHERE objective_id = ?').run(start.allowed ? 'auto' : 'manual', replay.objective_id)
      return { ok: true, objectiveId: replay.objective_id, status: row.status, reused: true, reason: 'idempotent_replay', start, origin: getJobOrigin(db, replay.objective_id)! }
    }
    return {
      ok: true,
      objectiveId: replay.objective_id,
      status: row?.status ?? 'unknown',
      reused: true,
      reason: 'idempotent_replay',
      start: { allowed: false, mode: replay.start_mode === 'auto' ? 'auto' : 'manual', code: 'replay', reason: 'Existing job returned unchanged; no second start.' },
      origin: replay,
    }
  }

  // (3) Same-title guard, reusing the board's own rules.
  if (!input.force && isDuplicateGuardEnabled(db)) {
    const twin = findOpenDuplicate(db, { title, workspace: principal.workspace, excludeParentId: input.parentId ?? null, now: input.now })
    if (twin) {
      recordDedupe({ event: 'duplicate_refused', existingId: twin.id, title, workspace: principal.workspace, source: 'bot_job create' })
      return {
        ok: false,
        code: 'duplicate',
        error: `An open card with this title already exists in ${principal.workspace} (#${twin.id}, ${twin.status}). Follow it up instead of filing a second one, or pass force to file anyway.`,
        existingId: twin.id,
      }
    }
  }

  // A chat bot outside the registry keeps the footer its cards always had: the
  // read-only job-mode line is a promise about REGISTERED bot jobs, and adding
  // it here would change what those workers are told they may do.
  const body = [
    trimmed(input.description, 20_000),
    '',
    ...(principal.bot
      ? [
          `— Filed from the ${principal.bot.name} conversation by ${principal.username}. Results go back to that same conversation.`,
          `— Job mode: ${MVP_JOB_MODE}. This job may READ; it may not send, post, purchase or delete.`,
        ]
      : [`— Requested in chat with "${chatBotName}" by ${principal.username}. They follow this card's status from that chat.`]),
  ].join('\n')

  const created = db.transaction((): { id: number; status: string } => {
    const status = getInitialStatus('task')
    const info = db
      .prepare(
        `INSERT INTO objectives (title, description, agent_context, workspace, category, parent_id, depth, assigned_user_id, created_by, type, status, origin, owner_bot, model, completion_goal)
         VALUES (?, ?, ?, ?, 'general', ?, ?, ?, ?, 'task', ?, 'agent_chat', ?, ?, ?)`,
      )
      .run(
        title,
        body,
        trimmed(input.agentContext, 60) || principal.agentSlug,
        principal.workspace,
        input.parentId ?? null,
        depthForParent(db, input.parentId ?? null),
        principal.userId,
        principal.userId,
        status,
        cardOwnerBot,
        (input.model && input.model.trim()) || defaultModelIdIn(db),
        trimmed(input.completionGoal, 2000) || null,
      )
    const id = Number(info.lastInsertRowid)
    linkInheritedLoop(db, id) // obj 902217: a child of a loop card joins its loop
    input.afterInsert?.(db, id)
    if (limit.minutes !== null) pinBotTimeLimit(db, id, principal.workspace, limit.minutes, principal.agentSlug)
    // The thread linkage the existing chat UI already reads.
    db.prepare('INSERT OR IGNORE INTO agent_chat_cards (objective_id, user_id, agent_slug) VALUES (?, ?, ?)').run(id, principal.userId, principal.agentSlug)
    // owner_bot is NOT NULL on this table: '' = a chat bot outside the registry
    // filed the card unowned. job_mode is the column's only allowed value.
    db.prepare(
      `INSERT INTO bot_job_origins (objective_id, thread_user_id, thread_agent_slug, owner_bot, owner_user_id, workspace, job_mode, idempotency_key, start_mode)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'manual')`,
    ).run(id, principal.userId, principal.agentSlug, cardOwnerBot ?? '', principal.userId, principal.workspace, MVP_JOB_MODE, idempotencyKey)
    return { id, status }
  })()

  // (5) Filing is not starting. The start decision is recorded on the origin row
  // so "why is this card sitting in queue" has an answer a person can read.
  const start = decideBotJobStart(db, { objectiveId: created.id, workspace: principal.workspace })
  db.prepare('UPDATE bot_job_origins SET start_mode = ? WHERE objective_id = ?').run(start.allowed ? 'auto' : 'manual', created.id)

  return {
    ok: true,
    objectiveId: created.id,
    status: created.status,
    reused: false,
    reason: 'created',
    start,
    origin: getJobOrigin(db, created.id)!,
  }
}
