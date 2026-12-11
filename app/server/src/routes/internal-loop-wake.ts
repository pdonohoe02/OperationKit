/**
 * A High Agency wake works the loops its bot owns (obj 902224, card 5 of
 * docs/design/LOOPS.md §5.2, §8.5).
 *
 *   GET    /api/internal/loops?owned_by_bot=<its slug>     its open loops (feed rows)
 *   POST   /api/internal/loops                            start one (origin `wake`, no requester; at most ONE per wake)
 *   GET    /api/internal/loops/:id                        one loop in full
 *   POST   /api/internal/loops/:id/updates                {body}
 *   POST   /api/internal/loops/:id/cards                  {card_ids, include_children?, move?}
 *   DELETE /api/internal/loops/:id/cards/:cardId          [?include_children=true]
 *   POST   /api/internal/loops/:id/helpers                {bot}
 *   DELETE /api/internal/loops/:id/helpers/:slug
 *   POST   /api/internal/loops/:id/handoff                {to_bot, note, keep_old_owner_as_helper?}
 *   POST   /api/internal/loops/:id/complete               {summary, outcomes}
 *
 * Only a High Agency wake may call these: the caller must present the
 * `X-CC-Session-Token` of a live card that `resolveHighAgencyWake` accepts
 * (filed by the bot's `high-agency:<slug>` routine, worked by that bot, in the
 * bot's High Agency workspace, the bot still allowed there). Anyone else gets a
 * 403 — a person uses `/api/loops`, a worker its own card's
 * `/api/internal/objectives/:id/loop`. A jailed wake is admitted by the gate
 * through `HIGH_AGENCY_WAKE_ROUTES` (lib/high-agency-wake-scope.ts); every
 * handler re-checks here.
 *
 * Rules (the same file decides as for chat tools and REST: services/loops/access.ts):
 *  - the ACTING BOT is the wake's bot, acting for the person who switched High
 *    Agency on (`run_as_user_id`, else the wake card's assignee);
 *  - its view is that person's ∩ the bot's workspace list ∩ the wake's ONE workspace;
 *  - a loop must be OWNED by the wake's bot (`loops.owner_bot`): another bot's
 *    loop — even one it helps on — or another workspace's is a 403;
 *  - cards it links (or starts a loop with) must be cards ITS bot owns
 *    (`botMayActOnOwnCard`, the same own-card rule as the wake's card routes);
 *  - at most ONE new loop per wake (`MAX_NEW_LOOPS_PER_WAKE`): a second is a
 *    409 `wake_loop_limit`; the same `idempotency_key` replays the first;
 *  - the loop's first card is filed with `POST /api/internal/objectives` and
 *    `loop_id` (routes/internal-create.ts), checked by `wakeCardLoopLink` here
 *    and linked in the same transaction as the insert;
 *  - no close, send back, drop or reopen: a person does those in the browser.
 *  - `POST /api/decisions` with `loop_id` already accepts a wake on its own
 *    loop (routes/decisions.ts `loopVisible`, card 3), so it is not repeated here.
 *
 * 403 `loops_disabled` while `settings.loops_enabled` is off.
 */
import type { Request, Response, Router } from 'express'
import { completionNote, hostCardShippedNothing } from '../services/loops/complete-host.js'
import type Database from 'better-sqlite3'
import { getDb } from '../db/index.js'
import { resolveCardSessionCaller, sandboxWakeOf, withSandboxCardGuard } from '../lib/card-session-scope.js'
import { sessionTokenFromHeaders } from '../lib/session-trust.js'
import { botMayActOnOwnCard, resolveHighAgencyWake, wakeMayActOnLoop, type HighAgencyWake } from '../lib/high-agency-wake-scope.js'
import { formatLoopId, parseLoopId, LOOP_STATUS_FILTERS, type LoopStatusFilter } from '../../../shared/loops.js'
import {
  LoopError, loopsEnabled, requireLoop, createLoop, postLoopUpdate, linkCards, unlinkCard, addHelper, removeHelper,
  handoffLoop, completeLoop, type LoopActor,
} from '../services/loops/index.js'
import { requireActive } from '../services/loops/core.js'
import { defaultLoopBotDeps, loopBotRefusal, loopViewerForBot, writeRefusal, type LoopBotDeps, type LoopViewer } from '../services/loops/access.js'
import { listLoopFeed, loopDetailFor, loopUrl, FEED_MAX_LIMIT } from '../services/loops/feed.js'
import { findLoopByFingerprint, findPossibleDuplicateLoop, loopKeyFingerprint, parseLoopIdempotencyKey, sameLoopTitle } from '../services/loops/dedupe.js'
import { enqueueLoopWake } from '../services/agent-chat/loop-wakes.js'

/** A High Agency wake starts at most this many new loops (design §8.5: "at most one new loop and its first card"). */
export const MAX_NEW_LOOPS_PER_WAKE = 1

/** `loops.origin_ref` of a loop a wake started. */
export function wakeOriginRef(wakeCardId: number): string {
  return `wake:${wakeCardId}`
}

/** Query params `GET /loops` accepts; anything else is a 400. */
export const WAKE_LOOP_LIST_PARAMS = ['owned_by_bot', 'workspace', 'status', 'limit'] as const

/** Test seam: the bot lookups (installed bots, bot workspace lists). */
let botDeps: LoopBotDeps = defaultLoopBotDeps
export function setWakeLoopBotDepsForTest(deps: LoopBotDeps | null): void {
  botDeps = deps ?? defaultLoopBotDeps
}

interface WakeCaller {
  db: Database.Database
  wake: HighAgencyWake
  viewer: LoopViewer
  actor: LoopActor
  userId: number
}

function refuse(res: Response, status: number, code: string, error: string): null {
  res.status(status).json({ error, code })
  return null
}

function sendError(res: Response, err: unknown): void {
  if (err instanceof LoopError) {
    res.status(err.status).json({ error: err.message, code: err.code, ...err.details })
    return
  }
  console.error('[internal-loop-wake] route error:', (err as Error)?.message ?? err)
  res.status(500).json({ error: 'Internal error', code: 'internal' })
}

/** The person a wake acts for: whoever switched High Agency on, else the wake card's assignee. */
function wakePerson(db: Database.Database, wake: HighAgencyWake): number | null {
  try {
    const ha = db.prepare('SELECT run_as_user_id FROM agent_chat_high_agency WHERE lower(slug) = ?').get(wake.slug) as { run_as_user_id: number | null } | undefined
    if (ha?.run_as_user_id != null) return Number(ha.run_as_user_id)
  } catch { /* fall back to the card */ }
  try {
    const card = db.prepare('SELECT assigned_user_id FROM objectives WHERE id = ?').get(wake.cardId) as { assigned_user_id: number | null } | undefined
    return card?.assigned_user_id != null ? Number(card.assigned_user_id) : null
  } catch {
    return null
  }
}

/** Resolve the calling wake, or answer the refusal and return null. */
function wakeCaller(req: Request, res: Response): WakeCaller | null {
  const db = getDb()
  if (!loopsEnabled(db)) return refuse(res, 403, 'loops_disabled', 'Loops are switched off on this install (settings.loops_enabled)')
  const headers = req.headers as Record<string, string | string[] | undefined>
  if (!sessionTokenFromHeaders(headers)) return refuse(res, 401, 'session_token_required', 'X-CC-Session-Token (CC_SESSION_TOKEN) is required')
  let wake = sandboxWakeOf(res)
  if (!wake) {
    const card = resolveCardSessionCaller(headers, db)
    if (!card) return refuse(res, 403, 'bad_token', 'The session token is not valid for a live card')
    wake = resolveHighAgencyWake(card, db)
  }
  if (!wake) return refuse(res, 403, 'not_high_agency_wake', 'Only a High Agency wake works loops through this route. A person uses /api/loops; a worker reads its card\'s loop at /api/internal/objectives/:id/loop.')
  const userId = wakePerson(db, wake)
  if (userId == null) return refuse(res, 403, 'no_person', `Nobody is set as the person ${wake.slug}'s High Agency acts for`)
  const viewer = loopViewerForBot(db, { userId, slug: wake.slug, workspaces: [wake.workspace] }, botDeps)
  if (!viewer) return refuse(res, 403, 'no_person', 'The person this wake acts for no longer exists')
  return { db, wake, viewer, userId, actor: { type: 'bot', slug: wake.slug, actsForUserId: userId } }
}

export type WakeCardLoopLink =
  | { ok: true; loopId: number; actor: LoopActor }
  | { ok: false; status: number; code: string; error: string }

/**
 * May wake `wake` file a new card straight into loop `rawLoopId`
 * (`POST /api/internal/objectives` with `loop_id`)? The same rules as the wake's
 * own link route: loops on, a person to act for, the bot may still write in the
 * workspace, the loop is ITS bot's in its workspace, and the loop is open. The
 * acting bot is the wake's bot, never a body field.
 */
export function wakeCardLoopLink(db: Database.Database, wake: HighAgencyWake, rawLoopId: unknown): WakeCardLoopLink {
  const no = (status: number, code: string, error: string): WakeCardLoopLink => ({ ok: false, status, code, error })
  if (!loopsEnabled(db)) return no(403, 'loops_disabled', 'Loops are switched off on this install (settings.loops_enabled)')
  const loopId = parseLoopId(rawLoopId)
  if (!loopId) return no(400, 'invalid_input', 'loop_id must be a loop number')
  const userId = wakePerson(db, wake)
  if (userId == null) return no(403, 'no_person', `Nobody is set as the person ${wake.slug}'s High Agency acts for`)
  const viewer = loopViewerForBot(db, { userId, slug: wake.slug, workspaces: [wake.workspace] }, botDeps)
  if (!viewer) return no(403, 'no_person', 'The person this wake acts for no longer exists')
  const ok = wakeMayActOnLoop(wake, loopId, db)
  if (!ok.ok) {
    if (ok.reason === 'not_found') return no(404, 'not_found', `Loop ${formatLoopId(loopId)} not found`)
    return no(403, 'not_owned', `${formatLoopId(loopId)} is not a loop ${wake.slug} owns in ${wake.workspace}`)
  }
  const why = writeRefusal(db, viewer, wake.workspace, botDeps)
  if (why) return no(403, 'not_allowed', why)
  try {
    requireActive(requireLoop(db, loopId))
  } catch (err) {
    if (err instanceof LoopError) return no(err.status, err.code, err.message)
    throw err
  }
  return { ok: true, loopId, actor: { type: 'bot', slug: wake.slug, actsForUserId: userId } }
}

/** The loop named in the path, owned by the wake's bot in its workspace; else the refusal. */
function ownedLoop(req: Request, res: Response, c: WakeCaller, write: boolean) {
  const id = parseLoopId(req.params.id)
  if (!id) return refuse(res, 400, 'invalid_input', 'The loop id must be a loop number')
  const ok = wakeMayActOnLoop(c.wake, id, c.db)
  if (!ok.ok) {
    if (ok.reason === 'not_found') return refuse(res, 404, 'not_found', `Loop ${formatLoopId(id)} not found`)
    return refuse(res, 403, 'not_owned', `${formatLoopId(id)} is not a loop ${c.wake.slug} owns in ${c.wake.workspace}`)
  }
  if (write) {
    const why = writeRefusal(c.db, c.viewer, c.wake.workspace, botDeps)
    if (why) return refuse(res, 403, 'not_allowed', why)
  }
  return requireLoop(c.db, id)
}

function cardIdList(raw: unknown): number[] {
  if (!Array.isArray(raw)) return []
  return raw.map(v => (typeof v === 'string' ? Number(v.replace(/^#/, '')) : v)).filter((n): n is number => Number.isSafeInteger(n) && (n as number) > 0)
}

/** Every card named must be one the wake's bot owns, in its workspace. Throws "not found" otherwise. */
function requireOwnCards(c: WakeCaller, raw: unknown): void {
  for (const id of cardIdList(raw)) {
    if (!botMayActOnOwnCard(c.wake, id, c.db).ok) throw new LoopError('not_found', `Card #${id} is not a card ${c.wake.slug} owns in ${c.wake.workspace}`, { card_id: id })
  }
}

function body(req: Request): Record<string, unknown> {
  return req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? (req.body as Record<string, unknown>) : {}
}

function boolOf(v: unknown, fallback: boolean): boolean {
  if (v === undefined || v === null || v === '') return fallback
  if (v === true || v === 'true' || v === '1' || v === 1) return true
  if (v === false || v === 'false' || v === '0' || v === 0) return false
  throw new LoopError('invalid_input', 'Expected true or false')
}

const checkBot = (slug: string, ws: string) => loopBotRefusal(slug, ws, botDeps)

export function registerInternalLoopWakeRoutes(router: Router): void {
  router.get('/loops', withSandboxCardGuard((req, res) => {
    const unknown = Object.keys(req.query).filter(k => !(WAKE_LOOP_LIST_PARAMS as readonly string[]).includes(k))
    if (unknown.length) {
      res.status(400).json({ error: `Unknown query parameter(s): ${unknown.join(', ')}`, code: 'unknown_params', unknown_params: unknown, supported_params: WAKE_LOOP_LIST_PARAMS })
      return
    }
    const c = wakeCaller(req, res)
    if (!c) return
    const q = req.query
    if (typeof q.owned_by_bot !== 'string' || q.owned_by_bot.trim().toLowerCase() !== c.wake.slug) {
      refuse(res, 403, 'out_of_scope_query', `owned_by_bot must be ${c.wake.slug}: a wake lists only its own bot's loops`)
      return
    }
    if (q.workspace !== undefined && (typeof q.workspace !== 'string' || (q.workspace.trim() !== '' && q.workspace.trim() !== c.wake.workspace))) {
      refuse(res, 403, 'out_of_scope_query', `workspace must be ${c.wake.workspace}`)
      return
    }
    try {
      let status: LoopStatusFilter[] | undefined
      if (q.status !== undefined) {
        if (typeof q.status !== 'string') throw new LoopError('invalid_input', 'status may be given once')
        status = q.status.split(',').map(s => s.trim()).filter(Boolean) as LoopStatusFilter[]
        const bad = status.filter(s => !(LOOP_STATUS_FILTERS as readonly string[]).includes(s))
        if (bad.length) throw new LoopError('invalid_input', `Unknown status: ${bad.join(', ')}`, { supported_status: LOOP_STATUS_FILTERS })
      }
      let limit: number | undefined
      if (q.limit !== undefined) {
        limit = Number(q.limit)
        if (!Number.isInteger(limit) || limit < 1 || limit > FEED_MAX_LIMIT) throw new LoopError('invalid_input', `limit must be 1-${FEED_MAX_LIMIT}`)
      }
      const out = listLoopFeed(c.db, c.viewer, { ownerBot: c.wake.slug, workspace: c.wake.workspace, status, limit })
      res.json({ bot: c.wake.slug, workspace: c.wake.workspace, loops: out.loops, more: out.next_before != null })
    } catch (err) {
      sendError(res, err)
    }
  }))

  router.post('/loops', withSandboxCardGuard((req, res) => {
    const c = wakeCaller(req, res)
    if (!c) return
    const b = body(req)
    if (b.workspace !== undefined && b.workspace !== null && b.workspace !== '' && (typeof b.workspace !== 'string' || b.workspace.trim() !== c.wake.workspace)) {
      refuse(res, 403, 'out_of_scope_query', `A wake starts loops only in its workspace ${c.wake.workspace}`)
      return
    }
    const why = writeRefusal(c.db, c.viewer, c.wake.workspace, botDeps)
    if (why) {
      refuse(res, 403, 'not_allowed', why)
      return
    }
    try {
      if (b.card_ids != null) requireOwnCards(c, b.card_ids)
      const ws = c.wake.workspace
      const key = parseLoopIdempotencyKey(b.idempotency_key)
      const title = typeof b.title === 'string' ? b.title : ''
      const fingerprint = key ? loopKeyFingerprint({ userId: c.userId, keyId: null, bot: c.wake.slug }, ws, key) : null
      const db = c.db
      const outcome = db.transaction(() => {
        if (fingerprint) {
          const prior = findLoopByFingerprint(db, ws, fingerprint)
          if (prior) {
            if (!sameLoopTitle(prior.title, title)) {
              throw new LoopError('invalid_input', `idempotency_key already started ${formatLoopId(prior.id)} "${prior.title}"; use a new key for different work`, { loop_id: prior.id })
            }
            return { reused: prior.id }
          }
        }
        // At most one new loop per wake (design §8.5). A replay of the first one
        // (same idempotency_key) was answered above and is not a second loop.
        const started = db.prepare("SELECT id, title FROM loops WHERE origin_kind = 'wake' AND origin_ref = ? ORDER BY id LIMIT ?")
          .all(wakeOriginRef(c.wake.cardId), MAX_NEW_LOOPS_PER_WAKE) as Array<{ id: number; title: string }>
        if (started.length >= MAX_NEW_LOOPS_PER_WAKE) return { limit: started[0] }
        if (!boolOf(b.file_anyway, false)) {
          const dup = findPossibleDuplicateLoop(db, c.viewer, ws, title)
          if (dup) return { duplicate: dup }
        }
        return {
          created: createLoop(db, {
            actor: c.actor,
            workspace: ws,
            title: b.title,
            goal: b.goal,
            context: b.context,
            requestedByUserId: null,
            originKind: 'wake',
            originRef: wakeOriginRef(c.wake.cardId),
            originWhy: b.origin_why,
            cardIds: b.card_ids,
            includeChildren: boolOf(b.include_children, true),
            eventMeta: fingerprint ? { idem: fingerprint } : undefined,
          }),
        }
      })()
      if ('reused' in outcome && outcome.reused != null) {
        res.status(200).json({ created: false, reused: true, ref: formatLoopId(outcome.reused), url: loopUrl(outcome.reused), loop: loopDetailFor(db, c.viewer, requireLoop(db, outcome.reused)) })
        return
      }
      if ('limit' in outcome && outcome.limit) {
        const l = outcome.limit
        res.status(409).json({
          error: `This wake already started ${formatLoopId(l.id)} "${l.title}". A wake starts at most ${MAX_NEW_LOOPS_PER_WAKE} new loop; file its first card with loop_id ${l.id}, or put the other project in your report.`,
          code: 'wake_loop_limit',
          loop: { id: l.id, ref: formatLoopId(l.id), title: l.title, url: loopUrl(l.id) },
        })
        return
      }
      if ('duplicate' in outcome && outcome.duplicate) {
        const d = outcome.duplicate
        res.status(409).json({
          error: `Possible duplicate ${formatLoopId(d.id)} "${d.title}" (${d.state}) is already open in ${ws}. Nothing was started. If it is the same work, post an update on it; if it is genuinely different, send file_anyway: true.`,
          code: 'possible_duplicate',
          possible_duplicate: { id: d.id, ref: formatLoopId(d.id), title: d.title, state: d.state, owner_bot: d.owner_bot, url: loopUrl(d.id) },
        })
        return
      }
      const created = (outcome as { created: ReturnType<typeof createLoop> }).created
      res.status(201).json({ created: true, ref: formatLoopId(created.loop.id), url: loopUrl(created.loop.id), cards: created.cards, loop: loopDetailFor(db, c.viewer, created.loop) })
    } catch (err) {
      sendError(res, err)
    }
  }))

  router.get('/loops/:id', withSandboxCardGuard((req, res) => {
    const c = wakeCaller(req, res)
    if (!c) return
    const loop = ownedLoop(req, res, c, false)
    if (!loop) return
    try {
      res.json(loopDetailFor(c.db, c.viewer, loop))
    } catch (err) {
      sendError(res, err)
    }
  }))

  router.post('/loops/:id/updates', withSandboxCardGuard((req, res) => {
    const c = wakeCaller(req, res)
    if (!c) return
    const loop = ownedLoop(req, res, c, true)
    if (!loop) return
    try {
      const r = postLoopUpdate(c.db, loop.id, { actor: c.actor, body: body(req).body })
      res.status(201).json({ ok: true, ...r, ref: formatLoopId(loop.id), url: loopUrl(loop.id) })
    } catch (err) {
      sendError(res, err)
    }
  }))

  router.post('/loops/:id/cards', withSandboxCardGuard((req, res) => {
    const c = wakeCaller(req, res)
    if (!c) return
    const loop = ownedLoop(req, res, c, true)
    if (!loop) return
    try {
      const b = body(req)
      requireOwnCards(c, b.card_ids)
      const r = linkCards(c.db, loop.id, b.card_ids, { actor: c.actor, includeChildren: boolOf(b.include_children, true), move: boolOf(b.move, false) })
      res.json({ ok: true, ...r, ref: formatLoopId(loop.id), url: loopUrl(loop.id) })
    } catch (err) {
      sendError(res, err)
    }
  }))

  router.delete('/loops/:id/cards/:cardId', withSandboxCardGuard((req, res) => {
    const c = wakeCaller(req, res)
    if (!c) return
    const loop = ownedLoop(req, res, c, true)
    if (!loop) return
    try {
      const cardId = Number(String(req.params.cardId).replace(/^#/, ''))
      if (!Number.isSafeInteger(cardId) || cardId <= 0) throw new LoopError('invalid_input', 'cardId must be a card number')
      const raw = body(req).include_children ?? req.query.include_children
      const r = unlinkCard(c.db, loop.id, cardId, { actor: c.actor, includeChildren: boolOf(typeof raw === 'string' || typeof raw === 'boolean' ? raw : undefined, false) })
      res.json({ ok: true, ...r, ref: formatLoopId(loop.id) })
    } catch (err) {
      sendError(res, err)
    }
  }))

  router.post('/loops/:id/helpers', withSandboxCardGuard((req, res) => {
    const c = wakeCaller(req, res)
    if (!c) return
    const loop = ownedLoop(req, res, c, true)
    if (!loop) return
    try {
      const r = addHelper(c.db, loop.id, body(req).bot, { actor: c.actor, checkBot })
      res.json({ ok: true, ...r, ref: formatLoopId(loop.id) })
    } catch (err) {
      sendError(res, err)
    }
  }))

  router.delete('/loops/:id/helpers/:slug', withSandboxCardGuard((req, res) => {
    const c = wakeCaller(req, res)
    if (!c) return
    const loop = ownedLoop(req, res, c, true)
    if (!loop) return
    try {
      const r = removeHelper(c.db, loop.id, req.params.slug, { actor: c.actor })
      res.json({ ok: true, ...r, ref: formatLoopId(loop.id) })
    } catch (err) {
      sendError(res, err)
    }
  }))

  router.post('/loops/:id/handoff', withSandboxCardGuard((req, res) => {
    const c = wakeCaller(req, res)
    if (!c) return
    const loop = ownedLoop(req, res, c, true)
    if (!loop) return
    try {
      const b = body(req)
      const after = handoffLoop(c.db, loop.id, {
        actor: c.actor,
        toBot: b.to_bot,
        note: b.note,
        keepOldOwnerAsHelper: boolOf(b.keep_old_owner_as_helper, true),
        checkBot,
      })
      // The new owner is woken with the note (design §5.1 handoff), as from chat.
      try {
        enqueueLoopWake(c.db, { loopId: after.id, kind: 'handoff', why: `${c.wake.slug} handed this loop to you from a High Agency wake`, userId: c.userId, causedByBot: c.wake.slug })
      } catch { /* the new owner still sees it in its loops block */ }
      res.json({ ok: true, ref: formatLoopId(after.id), owner_bot: after.owner_bot, url: loopUrl(after.id) })
    } catch (err) {
      sendError(res, err)
    }
  }))

  router.post('/loops/:id/complete', withSandboxCardGuard((req, res) => {
    const c = wakeCaller(req, res)
    if (!c) return
    const loop = ownedLoop(req, res, c, true)
    if (!loop) return
    try {
      const b = body(req)
      const after = completeLoop(c.db, loop.id, { actor: c.actor, summary: b.summary, outcomes: b.outcomes, fyi: b.fyi }, hostCardShippedNothing(c.db))
      res.json({ ok: true, ref: formatLoopId(after.id), state: after.state, url: loopUrl(after.id), note: completionNote(formatLoopId(after.id), after.state) })
    } catch (err) {
      sendError(res, err)
    }
  }))
}
