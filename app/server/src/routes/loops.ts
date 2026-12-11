/**
 * Loops REST API (obj 902218, card 2 of docs/design/LOOPS.md §5.1, §10).
 * Mounted at `/api/loops`.
 *
 * Callers: a person (browser cookie or bearer token) or an agent key (the
 * Command Center connector, MCP tools forward here over loopback). Reads need
 * `board:read`, writes `board:write` (`middleware/agent-key-guard.ts`); close,
 * send back, drop and reopen are off the key surface entirely.
 *
 * The ACTING BOT for a write is never inferred from a key label: a key that
 * writes as a bot passes `as_bot`, which `services/loops/access.ts` checks
 * (installed chat bot, allowed in the loop's workspace, the key's person a
 * member there; or a REGISTERED outside bot such as "Operation Kit", obj
 * 902362). Without `as_bot` a key acts as its person. The key id and label
 * are recorded on every event it writes.
 *
 * Permissions (§10): a loop outside the caller's view is a 404, never a 403.
 * Close / send back / drop / reopen need a person signed in in the browser who
 * is an admin of the workspace or the person who asked. Only the owner bot
 * links cards, adds helpers, hands off or marks complete; a helper posts
 * updates only (enforced by the service, `services/loops/`).
 *
 * Kill switch: everything here answers `403 loops_disabled` until
 * `settings.loops_enabled = '1'` (it stays off until the UI cards ship),
 * except GET /api/loops/status (always 200 `{enabled}`).
 *
 * Not here: decisions on a loop (card 3), chat tools (card 4,
 * services/agent-chat/loop-tools.ts), the High Agency wake routes (card 5). A
 * send-back queues the owner's loop wake (card 4, services/agent-chat/loop-wakes.ts).
 */
import { Router, type Response } from 'express'
import { requireAuth, type AuthRequest } from '../middleware/auth.js'
import { getDb } from '../db/index.js'
import { LOOP_STATUS_FILTERS, parseLoopId, formatLoopId, loopStatusLabel, type LoopRow, type LoopStatusFilter } from '../../../shared/loops.js'
import {
  LoopError, loopsEnabled, requireLoop, createLoop, editLoop, postLoopUpdate, linkCards, unlinkCard,
  addHelper, removeHelper, handoffLoop, completeLoop, sendBackLoop, dropLoop, reopenLoop,
  loopCloseCards, closeLoopWithCards, undoCloseLoop, type CloseCardFn,
} from '../services/loops/index.js'
import { hostCardShippedNothing } from '../services/loops/complete-host.js'
import { runStatusChange } from '../services/objectives-status-service.js'
import {
  defaultLoopBotDeps, isBrowserPerson, loopBotRefusal, loopCallerForRequest, normalizeLoopBotArg, resolveLoopBotSlug, visibleCardIds,
  visibleLoop, writeRefusal, type LoopBotDeps, type LoopViewer,
} from '../services/loops/access.js'
import { decodeFeedCursor, listLoopFeed, loopDetailFor, loopStatuses, loopSummaryCounts, loopTimelineFor, loopUrl, FEED_MAX_LIMIT } from '../services/loops/feed.js'
import { decodeFeedPageCursor, listPagedLoopFeed } from '../services/loops/feed-page.js'
import { mayPersonCloseLoop } from '../services/loops/lifecycle.js'
import {
  findLoopByFingerprint, findPossibleDuplicateLoop, loopKeyFingerprint, parseLoopIdempotencyKey, sameLoopTitle,
} from '../services/loops/dedupe.js'
import type { LoopActor } from '../services/loops/core.js'
import { enqueueLoopWake } from '../services/agent-chat/loop-wakes.js'
import { startUnstick } from '../services/loops/unstick.js'
import { hostUnstickDeps } from '../services/loops/unstick-host.js'

/** Query params each GET accepts. Anything else is a 400 (same rule as obj 707003). */
export const LOOP_LIST_PARAMS = ['workspace', 'owner_bot', 'helper_bot', 'status', 'requested_by', 'q', 'before', 'limit', 'as_bot'] as const
export const LOOP_SUMMARY_PARAMS = ['workspace', 'owner_bot', 'as_bot'] as const
/** GET /api/loops/feed (obj 902316): the Feed page. Also the MCP `loop_feed` tool (obj 902338, board:read). */
export const LOOP_FEED_PAGE_PARAMS = ['workspace', 'owner_bot', 'requested_by', 'cursor', 'limit'] as const
export const LOOP_DETAIL_PARAMS = ['as_bot'] as const
export const LOOP_TIMELINE_PARAMS = ['before', 'as_bot'] as const
export const LOOP_DELETE_PARAMS = ['as_bot', 'include_children'] as const
export const LOOP_BY_CARD_PARAMS = ['ids', 'as_bot'] as const
/** Cards one `GET /api/loops/by-card` call may ask about (a board page at most). */
export const BY_CARD_MAX_IDS = 200

const WORKSPACE_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i
const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/

/** Test seam: the bot lookups (installed bots, bot workspace lists). */
let botDeps: LoopBotDeps = defaultLoopBotDeps
export function setLoopBotDepsForTest(deps: LoopBotDeps | null): void {
  botDeps = deps ?? defaultLoopBotDeps
}

const router: Router = Router()

/**
 * Whether loops are on, as a plain 200 (obj 902222, 902255). The nav, the bot page and the card
 * chips ask this first, so an install with loops off never sees a 403 on an ordinary page (the e2e cleanliness check
 * rejects one). Registered BEFORE the kill switch below; it reads nothing but the switch.
 */
router.get('/status', requireAuth, (req: AuthRequest, res) => {
  if (unknownParams(req, res, [])) return
  res.json({ enabled: loopsEnabled(getDb()) })
})

router.use(requireAuth, (_req, res, next) => {
  if (!loopsEnabled(getDb())) {
    res.status(403).json({ error: 'Loops are switched off on this install (settings.loops_enabled)', code: 'loops_disabled' })
    return
  }
  next()
})

// ── helpers ─────────────────────────────────────────────────────────────────

/** A refusal with its own code (not one of the service's LoopError codes). */
class LoopRouteRefusal extends Error {
  constructor(readonly status: number, readonly code: string, message: string, readonly details: Record<string, unknown> = {}) { super(message) }
}

function sendError(res: Response, err: unknown): void {
  if (err instanceof LoopRouteRefusal) {
    res.status(err.status).json({ error: err.message, code: err.code, ...err.details })
    return
  }
  if (err instanceof LoopError) {
    res.status(err.status).json({ error: err.message, code: err.code, ...err.details })
    return
  }
  console.error('[loops] route error:', (err as Error)?.message ?? err)
  res.status(500).json({ error: 'Internal error', code: 'internal' })
}

function unknownParams(req: AuthRequest, res: Response, allowed: readonly string[]): boolean {
  const unknown = Object.keys(req.query).filter(k => !allowed.includes(k))
  if (unknown.length === 0) return false
  res.status(400).json({ error: `Unknown query parameter(s): ${unknown.join(', ')}`, code: 'unknown_params', unknown_params: unknown, supported_params: allowed })
  return true
}

function single(v: unknown): string | undefined {
  if (v === undefined) return undefined
  if (typeof v !== 'string') throw new LoopError('invalid_input', 'Each query parameter may be given once')
  return v
}

function body(req: AuthRequest): Record<string, unknown> {
  return req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? (req.body as Record<string, unknown>) : {}
}

/** `as_bot` from the body (writes) or the query (reads, DELETE). */
function asBotOf(req: AuthRequest): unknown {
  const b = body(req).as_bot
  return b !== undefined ? b : req.query.as_bot
}

type Caller = { viewer: LoopViewer; actor: LoopActor }

function caller(req: AuthRequest, res: Response): Caller | null {
  const r = loopCallerForRequest(req, asBotOf(req), getDb(), botDeps)
  if (!r.ok) {
    res.status(r.status).json({ error: r.error, code: r.code })
    return null
  }
  return { viewer: r.viewer, actor: r.actor }
}

function notFound(res: Response, id: unknown): void {
  res.status(404).json({ error: `Loop ${String(id)} not found`, code: 'not_found' })
}

/** The loop the caller may see, else a 404 (never a 403: existence does not leak). */
function loopFor(req: AuthRequest, res: Response, c: Caller) {
  const id = parseLoopId(req.params.id)
  const loop = id ? visibleLoop(getDb(), c.viewer, id) : null
  if (!loop) notFound(res, req.params.id)
  return loop
}

/** Visible + the §10.3 write checks (person may act there; an acting bot is installed and allowed there). */
function writableLoop(req: AuthRequest, res: Response, c: Caller) {
  const loop = loopFor(req, res, c)
  if (!loop) return null
  const why = writeRefusal(getDb(), c.viewer, loop.workspace, botDeps)
  if (why) {
    res.status(403).json({ error: why, code: 'not_allowed' })
    return null
  }
  return loop
}

/** Every named card must be one the caller may open in the workspace; else "not found". */
function requireVisibleCards(c: Caller, raw: unknown, workspace: string): void {
  if (!Array.isArray(raw)) return // the service answers the shape error
  const ids = raw.map(v => (typeof v === 'string' ? Number(v.replace(/^#/, '')) : v)).filter((n): n is number => Number.isSafeInteger(n) && (n as number) > 0)
  const seen = visibleCardIds(getDb(), c.viewer, ids, workspace)
  const hidden = ids.find(id => !seen.has(id))
  if (hidden != null) throw new LoopError('not_found', `Card #${hidden} not found`, { card_id: hidden })
}

function detail(c: Caller, loopId: number) {
  const db = getDb()
  return loopDetailFor(db, c.viewer, requireLoop(db, loopId))
}

const checkBot = (slug: string, ws: string) => loopBotRefusal(slug, ws, botDeps)

/**
 * A bot filter (`owner_bot`, `helper_bot`): a registered bot's name ("Operation Kit") resolves
 * to the slug its loops are stored under (obj 902362); any other value must be a slug.
 */
function botFilter(raw: unknown, field: string): string | undefined {
  const v = single(raw)?.trim() || undefined
  if (!v) return undefined
  const resolved = resolveLoopBotSlug(v, botDeps)
  if (resolved) return resolved
  if (!SLUG_RE.test(v)) throw new LoopError('invalid_input', `${field} must be a bot chat slug or the name of a registered bot`)
  return v
}

/**
 * A workspace slug that names no workspace at all is a 404 (obj 902335), for every caller: a
 * typo is told apart from "you may not act there" (403) and from "no loops there" (an empty
 * list). Whether a workspace that EXISTS is visible stays the access file's rule.
 */
function requireKnownWorkspace(workspace: string | undefined): void {
  if (!workspace) return
  let found = false
  try { found = !!getDb().prepare('SELECT 1 FROM workspaces WHERE slug = ?').get(workspace) } catch { found = false }
  if (!found) throw new LoopRouteRefusal(404, 'workspace_not_found', `No workspace '${workspace}'`)
}

function boolOf(v: unknown, fallback: boolean): boolean {
  if (v === undefined || v === null || v === '') return fallback
  if (v === true || v === 'true' || v === '1' || v === 1) return true
  if (v === false || v === 'false' || v === '0' || v === 0) return false
  throw new LoopError('invalid_input', 'Expected true or false')
}

// ── reads ───────────────────────────────────────────────────────────────────

router.get('/', (req: AuthRequest, res) => {
  if (unknownParams(req, res, LOOP_LIST_PARAMS)) return
  const c = caller(req, res)
  if (!c) return
  try {
    const q = req.query
    const workspace = single(q.workspace)?.trim() || undefined
    if (workspace && !WORKSPACE_RE.test(workspace)) throw new LoopError('invalid_input', 'workspace is not a workspace slug')
    requireKnownWorkspace(workspace)
    const ownerBot = botFilter(q.owner_bot, 'owner_bot')
    const helperBot = botFilter(q.helper_bot, 'helper_bot')
    let status: LoopStatusFilter[] | undefined
    const rawStatus = single(q.status)
    if (rawStatus) {
      status = rawStatus.split(',').map(s => s.trim()).filter(Boolean) as LoopStatusFilter[]
      const bad = status.filter(s => !(LOOP_STATUS_FILTERS as readonly string[]).includes(s))
      if (bad.length) throw new LoopError('invalid_input', `Unknown status: ${bad.join(', ')}`, { supported_status: LOOP_STATUS_FILTERS })
    }
    let requestedBy: number | undefined
    const rawReq = single(q.requested_by)
    if (rawReq) {
      if (rawReq === 'me') requestedBy = c.viewer.userId
      else if (/^\d{1,12}$/.test(rawReq)) requestedBy = Number(rawReq)
      else throw new LoopError('invalid_input', 'requested_by must be a user id or "me"')
    }
    const qText = single(q.q)?.trim()
    if (qText && qText.length > 200) throw new LoopError('invalid_input', 'q is longer than 200 characters')
    const before = single(q.before)
    if (before && !decodeFeedCursor(before)) throw new LoopError('invalid_input', 'before is not a cursor from next_before')
    const rawLimit = single(q.limit)
    let limit: number | undefined
    if (rawLimit) {
      limit = Number(rawLimit)
      if (!Number.isInteger(limit) || limit < 1 || limit > FEED_MAX_LIMIT) throw new LoopError('invalid_input', `limit must be 1-${FEED_MAX_LIMIT}`)
    }
    const out = listLoopFeed(getDb(), c.viewer, { workspace, ownerBot, helperBot, status, requestedBy, q: qText || undefined, before, limit })
    res.json({ ...out, loops: withCanClose(req, c, out.loops) })
  } catch (err) {
    sendError(res, err)
  }
})

router.get('/summary', (req: AuthRequest, res) => {
  if (unknownParams(req, res, LOOP_SUMMARY_PARAMS)) return
  const c = caller(req, res)
  if (!c) return
  try {
    const workspace = single(req.query.workspace)?.trim() || undefined
    if (workspace && !WORKSPACE_RE.test(workspace)) throw new LoopError('invalid_input', 'workspace is not a workspace slug')
    requireKnownWorkspace(workspace)
    const ownerBot = botFilter(req.query.owner_bot, 'owner_bot')
    res.json(loopSummaryCounts(getDb(), c.viewer, workspace, ownerBot))
  } catch (err) {
    sendError(res, err)
  }
})

/**
 * `GET /api/loops/feed` (obj 902316, Calm redesign 8/9): the Feed page. Loops
 * that need a decision come back as `pinned` (first page only, with
 * `pinned_total`); every other loop is keyset-paged in `loops`: open first,
 * then ready for review, then closed, each by last worked on. `next_cursor`
 * fetches the next page; null = the end. Never the whole table (limit 1-50,
 * default 20). Same visibility as GET /api/loops (services/loops/access.ts).
 * obj 902670: the first page also carries `decisions` = the caller's Needs you
 * badge decisions split into `on_loops` (what the pinned rows show) and
 * `outside` (every other one), so the Feed and the badge always add up.
 */
router.get('/feed', (req: AuthRequest, res) => {
  if (unknownParams(req, res, LOOP_FEED_PAGE_PARAMS)) return
  const c = caller(req, res)
  if (!c) return
  try {
    const q = req.query
    const workspace = single(q.workspace)?.trim() || undefined
    if (workspace && !WORKSPACE_RE.test(workspace)) throw new LoopError('invalid_input', 'workspace is not a workspace slug')
    requireKnownWorkspace(workspace)
    const ownerBot = botFilter(q.owner_bot, 'owner_bot')
    let requestedBy: number | undefined
    const rawReq = single(q.requested_by)
    if (rawReq) {
      if (rawReq === 'me') requestedBy = c.viewer.userId
      else if (/^\d{1,12}$/.test(rawReq)) requestedBy = Number(rawReq)
      else throw new LoopError('invalid_input', 'requested_by must be a user id or "me"')
    }
    const cursor = single(q.cursor) || undefined
    if (cursor && !decodeFeedPageCursor(cursor)) throw new LoopError('invalid_input', 'cursor is not a next_cursor from this feed')
    const rawLimit = single(q.limit)
    let limit: number | undefined
    if (rawLimit) {
      limit = Number(rawLimit)
      if (!Number.isInteger(limit) || limit < 1 || limit > FEED_MAX_LIMIT) throw new LoopError('invalid_input', `limit must be 1-${FEED_MAX_LIMIT}`)
    }
    const page = listPagedLoopFeed(getDb(), c.viewer, { workspace, ownerBot, requestedBy, cursor, limit })
    res.json({ ...page, loops: withCanClose(req, c, page.loops) })
  } catch (err) {
    sendError(res, err)
  }
})

/**
 * `GET /api/loops/by-card?ids=1,2,3` (obj 902223, design §9.5): the loop each
 * card is in, for the "Part of loop" chip on the card page and board card.
 * Only cards the caller may open and loops the caller may see are answered; any
 * other id is simply absent (never a 403/404 per card, so nothing leaks).
 */
router.get('/by-card', (req: AuthRequest, res) => {
  if (unknownParams(req, res, LOOP_BY_CARD_PARAMS)) return
  const c = caller(req, res)
  if (!c) return
  try {
    const raw = single(req.query.ids) ?? ''
    const ids = [...new Set(raw.split(',').map(x => x.trim().replace(/^#/, '')).filter(Boolean).map(Number))]
    if (ids.length === 0 || ids.some(n => !Number.isSafeInteger(n) || n <= 0)) {
      throw new LoopError('invalid_input', 'ids must be a comma-separated list of card numbers')
    }
    if (ids.length > BY_CARD_MAX_IDS) throw new LoopError('invalid_input', `At most ${BY_CARD_MAX_IDS} card numbers per call`)
    const db = getDb()
    const links = db.prepare(
      `SELECT objective_id, loop_id FROM loop_cards WHERE objective_id IN (${ids.map(() => '?').join(',')})`,
    ).all(...ids) as Array<{ objective_id: number; loop_id: number }>
    const byLoop = new Map<number, number[]>()
    for (const l of links) byLoop.set(l.loop_id, [...(byLoop.get(l.loop_id) ?? []), l.objective_id])
    const loops: LoopRow[] = []
    for (const loopId of byLoop.keys()) {
      const loop = visibleLoop(db, c.viewer, loopId)
      if (loop) loops.push(loop)
    }
    const infos = loopStatuses(db, loops)
    const cards: Record<string, unknown> = {}
    for (const loop of loops) {
      const seen = visibleCardIds(db, c.viewer, byLoop.get(loop.id) ?? [], loop.workspace)
      const status = infos.get(loop.id)?.display_status ?? 'working'
      const entry = {
        id: loop.id,
        ref: formatLoopId(loop.id),
        title: loop.title,
        state: loop.state,
        display_status: status,
        status_label: loopStatusLabel(status, { viewerIsPerson: loop.requested_by_user_id === c.viewer.userId }),
      }
      for (const cardId of seen) cards[String(cardId)] = entry
    }
    res.json({ cards })
  } catch (err) {
    sendError(res, err)
  }
})

/**
 * What THIS caller may do on the loop page (obj 902223). Display hints only:
 * every write route re-checks on its own.
 *  - `can_close`: close / send back / drop / reopen (§10.2: a person in the
 *    browser who is an admin of the workspace or the person who asked).
 *  - `can_edit`: link / unlink cards, hand off, add helpers, post an update as
 *    a person (§10.3: a person who may act in the workspace; never a key's bot).
 */
/**
 * obj 902832: mark the feed rows this caller may close with one click (a person
 * in the browser, the loop in review). A display hint: the close route re-checks.
 */
function withCanClose<T extends { id: number; state: string; workspace: string; requested_by: { id: number } | null }>(req: AuthRequest, c: Caller, rows: T[]): Array<T & { can_close: boolean }> {
  const db = getDb()
  const person = c.actor.type === 'person' && c.actor.keyId == null && isBrowserPerson(req)
  return rows.map(r => ({
    ...r,
    can_close: person && r.state === 'review' && mayPersonCloseLoop(db, { workspace: r.workspace, requested_by_user_id: r.requested_by?.id ?? null }, c.viewer.userId),
  }))
}

function viewerFlags(req: AuthRequest, c: Caller, loop: LoopRow): { can_close: boolean; can_edit: boolean } {
  const db = getDb()
  const a = c.actor
  const person = a.type === 'person'
  return {
    can_close: a.type === 'person' && a.keyId == null && isBrowserPerson(req) && mayPersonCloseLoop(db, loop, c.viewer.userId),
    can_edit: person && !writeRefusal(db, c.viewer, loop.workspace, botDeps),
  }
}

router.get('/:id', (req: AuthRequest, res) => {
  if (unknownParams(req, res, LOOP_DETAIL_PARAMS)) return
  const c = caller(req, res)
  if (!c) return
  const loop = loopFor(req, res, c)
  if (!loop) return
  try {
    const viewer = viewerFlags(req, c, loop)
    // obj 902832: what "Also mark N review cards done" would do, for the person who may close.
    const closeCards = viewer.can_close && loop.state === 'review' ? loopCloseCards(getDb(), loop.id) : null
    res.json({ ...loopDetailFor(getDb(), c.viewer, loop), viewer, close_cards: closeCards })
  } catch (err) {
    sendError(res, err)
  }
})

router.get('/:id/timeline', (req: AuthRequest, res) => {
  if (unknownParams(req, res, LOOP_TIMELINE_PARAMS)) return
  const c = caller(req, res)
  if (!c) return
  const loop = loopFor(req, res, c)
  if (!loop) return
  try {
    const raw = single(req.query.before)
    let before: number | null = null
    if (raw) {
      if (!/^\d{1,15}$/.test(raw)) throw new LoopError('invalid_input', 'before must be an event id (next_before)')
      before = Number(raw)
    }
    res.json({ loop_id: loop.id, ...loopTimelineFor(getDb(), c.viewer, loop, before) })
  } catch (err) {
    sendError(res, err)
  }
})

// ── start a loop (with the duplicate guard) ─────────────────────────────────

function workspaceForCreate(c: Caller, raw: unknown): string {
  if (raw !== undefined && raw !== null && raw !== '') {
    if (typeof raw !== 'string' || !WORKSPACE_RE.test(raw.trim())) throw new LoopError('invalid_input', 'workspace is not a workspace slug')
    return raw.trim()
  }
  if (c.viewer.allow && c.viewer.allow.length === 1) return c.viewer.allow[0]
  if (c.viewer.role !== 'admin' && c.viewer.memberships.length === 1 && !c.viewer.allow) return c.viewer.memberships[0].workspace
  const usable = c.viewer.allow
    ?? (c.viewer.role === 'admin'
      ? (getDb().prepare('SELECT slug FROM workspaces ORDER BY slug').all() as Array<{ slug: string }>).map(r => r.slug)
      : c.viewer.memberships.map(m => m.workspace))
  throw new LoopRouteRefusal(400, 'workspace_required', `workspace is required (the slug of one workspace you may use: ${usable.join(', ') || 'none'})`, { workspaces: usable })
}

router.post('/', (req: AuthRequest, res) => {
  const c = caller(req, res)
  if (!c) return
  const db = getDb()
  try {
    const b = body(req)
    const workspace = workspaceForCreate(c, b.workspace)
    requireKnownWorkspace(workspace)
    const why = writeRefusal(db, c.viewer, workspace, botDeps)
    if (why) {
      res.status(403).json({ error: why, code: 'not_allowed' })
      return
    }
    // A person names the owner bot; it must pass the same bot checks. A bot owns what it starts.
    // The name may be an installed chat bot's slug or a REGISTERED outside bot's name, e.g. the
    // Grok assistant "Operation Kit" (obj 902362); the loop stores that bot's one registry slug.
    let ownerBot: unknown = b.owner_bot
    if (c.actor.type === 'person') {
      const raw = typeof b.owner_bot === 'string' ? b.owner_bot.trim() : ''
      const resolved = resolveLoopBotSlug(raw, botDeps)
      if (!resolved && !SLUG_RE.test(raw)) {
        throw new LoopError('invalid_input', 'owner_bot is required: the chat slug of the bot that will own the loop, or the name of a registered bot')
      }
      ownerBot = resolved ?? raw
      const refusal = checkBot(ownerBot as string, workspace)
      if (refusal) throw new LoopError('not_allowed', refusal, { bot: ownerBot })
    } else if (b.owner_bot != null && b.owner_bot !== '') {
      ownerBot = normalizeLoopBotArg(b.owner_bot, botDeps)
    }
    if (b.card_ids != null) requireVisibleCards(c, b.card_ids, workspace)
    const key = parseLoopIdempotencyKey(b.idempotency_key)
    const fileAnyway = boolOf(b.file_anyway, false)
    const title = typeof b.title === 'string' ? b.title : ''
    const fingerprint = key
      ? loopKeyFingerprint({ userId: c.viewer.userId, keyId: c.actor.type === 'system' ? null : c.actor.keyId ?? null, bot: c.viewer.bot }, workspace, key)
      : null

    const viaBrowser = isBrowserPerson(req)
    const keyLabel = c.actor.type !== 'system' ? c.actor.keyLabel ?? null : null
    const outcome = db.transaction(() => {
      if (fingerprint) {
        const prior = findLoopByFingerprint(db, workspace, fingerprint)
        if (prior) {
          if (!sameLoopTitle(prior.title, title)) {
            throw new LoopRouteRefusal(409, 'idempotency_key_reused', `idempotency_key already started ${formatLoopId(prior.id)} "${prior.title}"; use a new key for different work`, { loop_id: prior.id })
          }
          return { reused: prior.id }
        }
      }
      if (!fileAnyway) {
        const dup = findPossibleDuplicateLoop(db, c.viewer, workspace, title)
        if (dup) return { duplicate: dup }
      }
      const created = createLoop(db, {
        actor: c.actor,
        workspace,
        title: b.title,
        goal: b.goal,
        context: b.context,
        ownerBot,
        requestedByUserId: c.viewer.userId,
        originKind: viaBrowser ? 'manual' : 'api',
        originRef: viaBrowser ? null : `api:${keyLabel ?? 'bearer token'}`,
        originWhy: b.origin_why,
        cardIds: b.card_ids,
        includeChildren: boolOf(b.include_children, true),
        eventMeta: fingerprint ? { idem: fingerprint } : undefined,
      })
      return { created }
    })()

    if ('reused' in outcome && outcome.reused != null) {
      res.status(200).json({ created: false, reused: true, ref: formatLoopId(outcome.reused), url: loopUrl(outcome.reused), loop: detail(c, outcome.reused) })
      return
    }
    if ('duplicate' in outcome && outcome.duplicate) {
      const d = outcome.duplicate
      res.status(409).json({
        error: `Possible duplicate ${formatLoopId(d.id)} "${d.title}" (${d.state}) is already open in ${workspace}. Nothing was started. If it is the same work, post an update on it; if it is genuinely different, call again with file_anyway: true.`,
        code: 'possible_duplicate',
        possible_duplicate: { id: d.id, ref: formatLoopId(d.id), title: d.title, state: d.state, owner_bot: d.owner_bot, url: loopUrl(d.id) },
      })
      return
    }
    const created = (outcome as { created: ReturnType<typeof createLoop> }).created
    res.status(201).json({ created: true, ref: formatLoopId(created.loop.id), url: loopUrl(created.loop.id), cards: created.cards, loop: detail(c, created.loop.id) })
  } catch (err) {
    sendError(res, err)
  }
})

// ── owner bot / person writes ───────────────────────────────────────────────

router.patch('/:id', (req: AuthRequest, res) => {
  const c = caller(req, res)
  if (!c) return
  const loop = writableLoop(req, res, c)
  if (!loop) return
  try {
    const b = body(req)
    editLoop(getDb(), loop.id, { actor: c.actor, title: b.title, goal: b.goal, context: b.context })
    res.json({ ok: true, loop: detail(c, loop.id) })
  } catch (err) {
    sendError(res, err)
  }
})

router.post('/:id/updates', (req: AuthRequest, res) => {
  const c = caller(req, res)
  if (!c) return
  const loop = writableLoop(req, res, c)
  if (!loop) return
  try {
    const r = postLoopUpdate(getDb(), loop.id, { actor: c.actor, body: body(req).body })
    res.status(201).json({ ok: true, ...r, ref: formatLoopId(loop.id), url: loopUrl(loop.id) })
  } catch (err) {
    sendError(res, err)
  }
})

router.post('/:id/cards', (req: AuthRequest, res) => {
  const c = caller(req, res)
  if (!c) return
  const loop = writableLoop(req, res, c)
  if (!loop) return
  try {
    const b = body(req)
    requireVisibleCards(c, b.card_ids, loop.workspace)
    const r = linkCards(getDb(), loop.id, b.card_ids, { actor: c.actor, includeChildren: boolOf(b.include_children, true), move: boolOf(b.move, false) })
    res.json({ ok: true, ...r, ref: formatLoopId(loop.id), url: loopUrl(loop.id) })
  } catch (err) {
    sendError(res, err)
  }
})

router.delete('/:id/cards/:cardId', (req: AuthRequest, res) => {
  if (unknownParams(req, res, LOOP_DELETE_PARAMS)) return
  const c = caller(req, res)
  if (!c) return
  const loop = writableLoop(req, res, c)
  if (!loop) return
  try {
    const cardId = Number(String(req.params.cardId).replace(/^#/, ''))
    if (!Number.isSafeInteger(cardId) || cardId <= 0) throw new LoopError('invalid_input', 'cardId must be a card number')
    requireVisibleCards(c, [cardId], loop.workspace)
    const includeChildren = boolOf(body(req).include_children ?? single(req.query.include_children), false)
    const r = unlinkCard(getDb(), loop.id, cardId, { actor: c.actor, includeChildren })
    res.json({ ok: true, ...r, ref: formatLoopId(loop.id) })
  } catch (err) {
    sendError(res, err)
  }
})

router.post('/:id/helpers', (req: AuthRequest, res) => {
  const c = caller(req, res)
  if (!c) return
  const loop = writableLoop(req, res, c)
  if (!loop) return
  try {
    const r = addHelper(getDb(), loop.id, normalizeLoopBotArg(body(req).bot, botDeps), { actor: c.actor, checkBot })
    res.json({ ok: true, ...r, ref: formatLoopId(loop.id) })
  } catch (err) {
    sendError(res, err)
  }
})

router.delete('/:id/helpers/:slug', (req: AuthRequest, res) => {
  if (unknownParams(req, res, LOOP_DELETE_PARAMS)) return
  const c = caller(req, res)
  if (!c) return
  const loop = writableLoop(req, res, c)
  if (!loop) return
  try {
    const r = removeHelper(getDb(), loop.id, normalizeLoopBotArg(req.params.slug, botDeps), { actor: c.actor })
    res.json({ ok: true, ...r, ref: formatLoopId(loop.id) })
  } catch (err) {
    sendError(res, err)
  }
})

router.post('/:id/handoff', (req: AuthRequest, res) => {
  const c = caller(req, res)
  if (!c) return
  const loop = writableLoop(req, res, c)
  if (!loop) return
  try {
    const b = body(req)
    handoffLoop(getDb(), loop.id, {
      actor: c.actor,
      toBot: normalizeLoopBotArg(b.to_bot, botDeps),
      note: b.note,
      keepOldOwnerAsHelper: boolOf(b.keep_old_owner_as_helper, true),
      checkBot,
    })
    res.json({ ok: true, loop: detail(c, loop.id) })
  } catch (err) {
    sendError(res, err)
  }
})

router.post('/:id/complete', (req: AuthRequest, res) => {
  const c = caller(req, res)
  if (!c) return
  const loop = writableLoop(req, res, c)
  if (!loop) return
  try {
    const b = body(req)
    completeLoop(getDb(), loop.id, { actor: c.actor, summary: b.summary, outcomes: b.outcomes, fyi: b.fyi }, hostCardShippedNothing(getDb()))
    res.json({ ok: true, loop: detail(c, loop.id) })
  } catch (err) {
    sendError(res, err)
  }
})

// ── Unstick (obj 902669): a person asks the owner bot to pick a stuck loop up now ──

/**
 * POST /api/loops/:id/unstick. The same wake the sweep queues when a loop turns
 * stuck (services/loops/unstick.ts), right away: the owner bot, else the
 * workspace's fallback bot, else the loop is marked as needing a person, with
 * the reason. The timeline records who pressed. A person in the browser who can
 * see the loop and may act in its workspace; never a bot or an agent key (the
 * path is not on the agent-key allowlist, `loopScope`). Pressing it approves
 * nothing: the wake is the bot, and it cannot merge, deploy, decide, close or drop.
 */
router.post('/:id/unstick', (req: AuthRequest, res) => {
  const c = caller(req, res)
  if (!c) return
  const loop = writableLoop(req, res, c)
  if (!loop) return
  if (!isBrowserPerson(req) || c.actor.type !== 'person') {
    res.status(403).json({ error: 'Only a person signed in to the app in the browser can press Unstick.', code: 'browser_only' })
    return
  }
  try {
    const result = startUnstick(getDb(), loop.id, hostUnstickDeps(), { trigger: 'button', userId: c.actor.userId })
    if (result.stage == null) {
      res.status(409).json({ error: result.message, code: 'not_stuck' })
      return
    }
    res.json({ ok: true, unstick: result, loop: detail(c, loop.id) })
  } catch (err) {
    sendError(res, err)
  }
})

// ── a person's sign-off actions: browser only (§10.2) ───────────────────────

const BROWSER_ONLY = {
  error: 'Only a person signed in to the app in the browser can close, send back, drop or reopen a loop. A bot, an agent key or a delegated grant never can.',
  code: 'browser_only',
}

/** `close_review_cards`: true / false; absent = false (the app sends it, ticked by default). */
function closeReviewCardsFlag(raw: unknown): boolean {
  if (raw == null) return false
  if (typeof raw !== 'boolean') throw new LoopError('invalid_input', 'close_review_cards must be true or false')
  return raw
}

/**
 * How a loop close marks one linked review card done (obj 902832): the ordinary
 * status change, as the person, so every gate a click on Done runs applies
 * (ownership, CI-green, leases, session teardown, the human-terminal stamp).
 */
function cardCloser(req: AuthRequest): CloseCardFn {
  return async cardId => {
    const r = await runStatusChange(req, cardId, 'done', { actor: 'user', pathway: 'loop-close', humanTerminal: true })
    if (r.code >= 200 && r.code < 300) return { ok: true }
    const msg = (r.body as { error?: unknown } | undefined)?.error
    return { ok: false, error: typeof msg === 'string' && msg ? msg.slice(0, 300) : `could not be marked done (${r.code})` }
  }
}

/**
 * POST /api/loops/:id/close {note?, close_review_cards?}. A person's click
 * (§10.2). obj 902832: with `close_review_cards` the same action marks the
 * loop's eligible linked review cards done; a card with an unmerged pull
 * request, a failed review, an open decision or a blocker stays open and comes
 * back in `held_cards` with why.
 */
router.post('/:id/close', async (req: AuthRequest, res) => {
  const c = caller(req, res)
  if (!c) return
  const loop = loopFor(req, res, c)
  if (!loop) return
  if (!isBrowserPerson(req) || c.actor.type !== 'person') {
    res.status(403).json(BROWSER_ONLY)
    return
  }
  try {
    const b = body(req)
    const r = await closeLoopWithCards(getDb(), loop.id, { actor: c.actor, note: b.note, closeReviewCards: closeReviewCardsFlag(b.close_review_cards) }, cardCloser(req))
    res.json({ ok: true, loop: detail(c, loop.id), closed_cards: r.closed_cards, held_cards: r.held_cards })
  } catch (err) {
    sendError(res, err)
  }
})

/**
 * POST /api/loops/:id/undo-close. The Undo on the "Closed" toast: the person who
 * closed the loop, within a few minutes. The loop is back in review and the
 * cards that close marked done are back in `review`.
 */
router.post('/:id/undo-close', (req: AuthRequest, res) => {
  const c = caller(req, res)
  if (!c) return
  const loop = loopFor(req, res, c)
  if (!loop) return
  if (!isBrowserPerson(req) || c.actor.type !== 'person') {
    res.status(403).json(BROWSER_ONLY)
    return
  }
  try {
    const r = undoCloseLoop(getDb(), loop.id, { actor: c.actor })
    res.json({ ok: true, loop: detail(c, loop.id), restored_cards: r.restored_cards })
  } catch (err) {
    sendError(res, err)
  }
})

/** Loops one bulk close may name. */
export const BULK_CLOSE_MAX = 50

/**
 * POST /api/loops/bulk-close {ids, close_review_cards?}. Several "Ready to
 * close" loops in one click. Each loop is closed on its own, with the same
 * checks as a single close; one refusal never stops the rest. A loop outside
 * the caller's view is reported as not found, like everywhere else.
 */
router.post('/bulk-close', async (req: AuthRequest, res) => {
  const c = caller(req, res)
  if (!c) return
  if (!isBrowserPerson(req) || c.actor.type !== 'person') {
    res.status(403).json(BROWSER_ONLY)
    return
  }
  try {
    const b = body(req)
    const raw = b.ids
    if (!Array.isArray(raw) || raw.length === 0 || raw.length > BULK_CLOSE_MAX) throw new LoopError('invalid_input', `ids must list 1-${BULK_CLOSE_MAX} loops`)
    const ids = [...new Set(raw.map(v => parseLoopId(v)))]
    if (ids.some(id => id == null)) throw new LoopError('invalid_input', 'ids must be loop numbers')
    const withCards = closeReviewCardsFlag(b.close_review_cards)
    const db = getDb()
    const results: Array<Record<string, unknown>> = []
    for (const id of ids as number[]) {
      const loop = visibleLoop(db, c.viewer, id)
      if (!loop) {
        results.push({ id, ok: false, code: 'not_found', error: `Loop ${formatLoopId(id)} not found` })
        continue
      }
      try {
        const r = await closeLoopWithCards(db, loop.id, { actor: c.actor, closeReviewCards: withCards }, cardCloser(req))
        results.push({ id, ok: true, closed_cards: r.closed_cards, held_cards: r.held_cards })
      } catch (err) {
        if (err instanceof LoopError) results.push({ id, ok: false, code: err.code, error: err.message })
        else throw err
      }
    }
    res.json({ ok: results.every(r => r.ok === true), results })
  } catch (err) {
    sendError(res, err)
  }
})

const PERSON_ACTIONS = {
  'send-back': sendBackLoop,
  drop: dropLoop,
  reopen: reopenLoop,
} as const

for (const [path, fn] of Object.entries(PERSON_ACTIONS)) {
  router.post(`/:id/${path}`, (req: AuthRequest, res) => {
    const c = caller(req, res)
    if (!c) return
    const loop = loopFor(req, res, c)
    if (!loop) return
    if (!isBrowserPerson(req) || c.actor.type !== 'person') {
      res.status(403).json(BROWSER_ONLY)
      return
    }
    try {
      // Who may (a workspace admin or the person who asked) is the service's rule: mayPersonCloseLoop.
      fn(getDb(), loop.id, { actor: c.actor, note: body(req).note })
      // obj 902221 (docs/design/LOOPS.md §4, §8.3): a send-back wakes the owner bot with the note,
      // which is on the loop's timeline (the `sent_back` event); the wake brief reads it from there.
      if (path === 'send-back' && c.actor.type === 'person') {
        try {
          enqueueLoopWake(getDb(), { loopId: loop.id, kind: 'sent_back', why: 'a person sent the loop back from review: read their note on the timeline and act on it', userId: c.actor.userId, sourceId: loop.sent_back_count + 1 })
        } catch (err) {
          console.warn(`[loops] could not queue the send-back wake for L-${loop.id}:`, (err as Error)?.message ?? err)
        }
      }
      res.json({ ok: true, loop: detail(c, loop.id) })
    } catch (err) {
      sendError(res, err)
    }
  })
}

export default router
