/**
 * Decision briefings (obj 901059) — mounted at /api/decisions.
 *
 *   POST /api/decisions                      raise {objective_id, loop_id?, context, question, options, recommended, recommended_why, agent_slug?}
 *                                            (the card's own worker via CC_SESSION_TOKEN, or a caller who may see the card —
 *                                             a bot's agent key included). No question or < 2 options → 400 with `errors`.
 *                                            obj 902219: with `loop_id` and no `objective_id` the decision is about the LOOP
 *                                            as a whole (docs/design/LOOPS.md §7). A card in a loop gets `loop_id` filled in.
 *   GET  /api/decisions?objective_id=N       the card's decisions, newest first (worker token or card access)
 *   GET  /api/decisions?loop_id=N            the loop's decisions (loop-only and on its cards), newest first
 *   GET  /api/decisions/log                  the learning log (?workspace= &objective_id= &since= &limit=)
 *   GET  /api/decisions/feedback?workspace=  recent questions the person had to ask (fed back into briefings)
 *   GET  /api/decisions/queue                the "Needs you" stack: every open decision the person may answer,
 *                                            ordered by urgency then age (obj 901084). Stale asks are cleared first.
 *   GET  /api/decisions/queue/count          {count, ids, by_bot, other, bot_of} — the top-nav badge + per-agent split
 *   GET  /api/decisions/:id                  one decision with its thread. A High Agency wake's own session token
 *                                            may also read a still-pending decision ITS OWN bot raised on an EARLIER
 *                                            card, same workspace (obj 902416) — see `wakeAccessForDecision` below.
 *   POST /api/decisions/:id/withdraw         {reason} a High Agency wake withdrawing its own bot's still-OPEN
 *                                            decision (session token only; reason required, stored in
 *                                            `withdrawn_reason`; an already-answered decision is refused, 409)
 *   POST /api/decisions/:id/questions        {body} ask the raising bot a question; ?wait=1 waits for the answer
 *   GET  /api/decisions/queue/history        the person's own recently decided items, newest first (obj 901139)
 *   POST /api/decisions/:id/decide           {choice: <option key>|'deny'|'own', note?, answer?, reopen?}
 *                                            'own' = the person's own words instead of an option (obj 901139);
 *                                            needs `answer` (or `note`) and is delivered, logged and cleared like any choice.
 *
 * Questions and decisions come from a person signed in to the web UI (the
 * httpOnly cookie) who owns the card or is an admin — for a loop-only decision,
 * the person who asked for the loop or an admin of its workspace — never a
 * Bearer JWT or a session token, so a bot cannot answer its own decision. The
 * choice is delivered to the card (a loop-only choice to the loop's owner bot)
 * under that person's server-stamped sender.
 *
 * The one exception (obj 902336): a NAMED agent key holding `board:decide` may
 * relay the person's answer through `decideAsKey` (checks in
 * services/decision-key-answer.ts), recorded as `<username> via key <label>`.
 * A key may also READ `/queue` and `/:id` (board:read, MCP list_decisions /
 * get_decision). The Q&A thread, raising from a key, the badge count and the
 * history stay off the key surface.
 */
import { Router, type NextFunction, type Response } from 'express'
import type { Objective } from '@operationkit/shared'
import { getDb } from '../db/index.js'
import { isBrowserPerson, requireAuth, type AuthRequest } from '../middleware/auth.js'
import { requireOwnership, mapObjective, userOwnsObjective } from '../services/objectives-helpers.js'
import { userHasWorkspace } from '../middleware/workspace.js'
import { cardOwnerBot } from '../services/bots/card-owner.js'
import { mayPersonCloseLoop } from '../services/loops/lifecycle.js'
import { loopsEnabled, type LoopActor } from '../services/loops/core.js'
import { logActivity } from '../services/activity-log.js'
import { ownerDecisionSender, senderFromRequest, senderStamp } from '../lib/message-provenance.js'
import { sessionTokenFromHeaders, verifySessionToken } from '../lib/session-trust.js'
import { sessionTokenRequestRefusal } from '../lib/session-token-guard.js'
import {
  DecisionError,
  decisionLog,
  getDecision,
  listDecisionsForCard,
  listDecisionsForLoop,
  markDecisionSecretSaved,
  raiseDecision,
  recentOwnerQuestions,
  recordChoice,
  resolveChoice,
  withdrawDecision,
  writeDecisionLogToKb,
  type RaisePolicyOutcome,
} from '../services/decisions.js'
import { highAgencyWakeForCard, type HighAgencyWake } from '../lib/high-agency-wake-scope.js'
import { maskedTail, OWN_ANSWER_CHOICE, askableKind, secretEntryStoreName, type DecisionRuleView, type DecisionView } from '@operationkit/shared'
import { canAccessScope } from './secrets.js'
import { fulfilSecret, parseRequestScope, SECRET_VALUE_MAX, storeScopeFor } from '../services/secret-requests.js'
import { scopeLabel as secretScopeLabel, setSecret } from '../services/secrets-store.js'
import { resolveWriteWorkspace } from '../services/workspaces.js'
import { decisionQueueEntries, listDecidedHistory, listDecisionQueue, staleReasonForCard, staleReasonForDecision, sweepStaleDecisions, withReopenFlag, deliveryConsumed } from '../services/decision-queue.js'
import { listHumanBlockers } from '../services/needs-you-blockers.js'
import { listAgents as listChatAgents } from '../services/agent-chat/engine.js'
import { askAndAnswer } from '../services/decision-answerer.js'
import { applyDecision, type ApplyDeps } from '../services/decision-apply.js'
import { liveDecisionApplyDeps } from '../services/decision-live-deps.js'
import { parkChoiceForAccess, unmetNeedsForChoice } from '../services/decision-access.js'
import { asyncHandler } from '../lib/async-handler.js'
import { logObjectiveAudit } from '../services/objective-audit.js'
import { broadcast } from '../ws/index.js'
import { workspaceKbRoot } from '../services/doc-ingest/kb-paths.js'
import { noteKbChanged } from '../services/kb-semantic/service.js'
import { maybeApplyLoopImport } from '../services/loops/import.js'
import { keyAnswerTimelineLine, planKeyAnswer } from '../services/decision-key-answer.js'
import { deleteDecisionRule, getDecisionRule, listDecisionRules, maybeRememberAnswer, saveDecisionRule, updateDecisionRule } from '../services/decision-raise-policy.js'

const router = Router()

interface DecisionRequest extends AuthRequest {
  /** Set when the caller is a card's own worker (CC_SESSION_TOKEN). */
  sessionObjectiveId?: number
}

function loadObjective(id: number): Objective | undefined {
  return getDb().prepare('SELECT * FROM objectives WHERE id = ?').get(id) as Objective | undefined
}

/**
 * A worker's session token (scoped to one card), else normal auth. Audit F4:
 * the token is accepted only on-box, and a route that writes refuses a
 * reviewer's read-only token (a reviewer must not raise or withdraw asks).
 */
function sessionOrAuth(write: boolean) {
  return (req: DecisionRequest, res: Response, next: NextFunction): void => {
    const token = sessionTokenFromHeaders(req.headers)
    if (token) {
      const claims = verifySessionToken(token)
      if (!claims) {
        res.status(401).json({ error: 'Session token is not valid' })
        return
      }
      const refusal = sessionTokenRequestRefusal(req, claims, { write })
      if (refusal) {
        res.status(refusal.status).json({ error: refusal.error, code: refusal.code })
        return
      }
      req.sessionObjectiveId = claims.objectiveId
      next()
      return
    }
    void requireAuth(req, res, next)
  }
}
const workerOrAuth = sessionOrAuth(false)
const workerOrAuthWrite = sessionOrAuth(true)

/** Card access for the caller: its own card for a worker token, ownership otherwise. */
function cardAccessError(req: DecisionRequest, objective: Objective): { status: number; error: string } | null {
  if (req.sessionObjectiveId !== undefined) {
    return req.sessionObjectiveId === objective.id ? null : { status: 403, error: 'Session token is not valid for this card' }
  }
  const err = requireOwnership(req, objective)
  return err ? { status: 403, error: err } : null
}

/**
 * obj 902416: the one cross-card read/withdraw a session token gets on this
 * router — a genuine High Agency wake reading or withdrawing a still-pending
 * decision ITS OWN bot raised, in its own workspace, on an earlier card. Same
 * ownership rule the wake brief already uses (`pendingWakeDecisions`: `agent_slug`
 * + `workspace` on the decision row itself, not derived from whichever card it
 * happens to be attached to). Null for a non-wake session token, another bot's
 * decision, another workspace's decision, or a person-raised decision with no
 * `agent_slug`.
 */
function wakeAccessForDecision(req: DecisionRequest, decision: { agent_slug: string | null; workspace: string }): HighAgencyWake | null {
  if (req.sessionObjectiveId === undefined) return null
  if (!decision.agent_slug) return null
  let wake: HighAgencyWake | null = null
  try {
    wake = highAgencyWakeForCard(getDb(), req.sessionObjectiveId)
  } catch {
    return null
  }
  if (!wake) return null
  if (decision.agent_slug.trim().toLowerCase() !== wake.slug) return null
  if (decision.workspace !== wake.workspace) return null
  return wake
}

/** Questions and choices: a person in the web UI who owns the card, or an admin. */
function personError(req: DecisionRequest, objective: Objective | undefined, loop?: LoopRowLite | null): string | null {
  if (!objective && loop) {
    // obj 902219: a decision on a loop as a whole is answered by the people who
    // may close that loop — an admin of its workspace or the person who asked.
    const deniedLoop = 'Only the person who asked for this loop or an admin of its workspace, signed in to the web UI, can answer a decision on it'
    if (req.sessionObjectiveId !== undefined || !isBrowserPerson(req)) return deniedLoop
    return mayPersonCloseLoop(getDb(), loop, req.user!.id) ? null : deniedLoop
  }
  const denied = 'Only the card owner or an admin, signed in to the web UI, can answer a decision'
  if (req.sessionObjectiveId !== undefined || !isBrowserPerson(req)) return denied
  if (req.user!.role === 'admin') return null
  if (!objective) return denied
  return requireOwnership(req, objective) ? denied : null
}

// ── loops (obj 902219, docs/design/LOOPS.md §7, §10) ───────────────────────

interface LoopRowLite {
  id: number
  workspace: string
  state: string
  owner_bot: string
  title: string
  requested_by_user_id: number | null
}

function loadLoop(id: number): LoopRowLite | undefined {
  if (!Number.isInteger(id) || id <= 0) return undefined
  try {
    return getDb().prepare('SELECT id, workspace, state, owner_bot, title, requested_by_user_id FROM loops WHERE id = ?').get(id) as LoopRowLite | undefined
  } catch {
    return undefined
  }
}

/**
 * May this caller see (and raise on) this loop? A loop outside the caller's
 * view is answered as NOT FOUND, never 403, so its existence does not leak.
 *   - a card's worker token: its card is in the loop, or its card's owner bot
 *     owns the loop in the same workspace (a High Agency wake on its own loop);
 *   - a person or an agent key: an install admin, or a member of the loop's
 *     workspace; a key with a workspace list must also list it.
 */
function loopVisible(req: DecisionRequest, loop: LoopRowLite): boolean {
  const db = getDb()
  if (req.sessionObjectiveId !== undefined) {
    const card = loadObjective(req.sessionObjectiveId)
    if (!card || card.workspace !== loop.workspace) return false
    const linked = db.prepare('SELECT 1 FROM loop_cards WHERE objective_id = ? AND loop_id = ?').get(card.id, loop.id)
    if (linked) return true
    try {
      return !!cardOwnerBot(card, db)?.slugs.some(s => s.toLowerCase() === loop.owner_bot.toLowerCase())
    } catch {
      return false
    }
  }
  if (!req.user) return false
  if (req.agentKey?.workspaces && !req.agentKey.workspaces.includes(loop.workspace)) return false
  if (req.user.role === 'admin') return true
  return userHasWorkspace(req.user.id, loop.workspace)
}

const RAISE_STATUS: Record<string, number> = { no_target: 400, loop_not_found: 404, loop_not_active: 409, card_not_in_loop: 409, loop_workspace: 409 }

function raiseActorFor(req: DecisionRequest, agentSlug: string | null): LoopActor | null {
  if (req.sessionObjectiveId !== undefined) return agentSlug ? { type: 'bot', slug: agentSlug } : { type: 'system', job: 'worker' }
  if (!req.user) return null
  return { type: 'person', userId: req.user.id, keyId: req.agentKey?.id ?? null, keyLabel: req.agentKey?.label ?? null }
}

function fail(res: Response, err: unknown): void {
  if (err instanceof DecisionError) {
    res.status(err.status).json({ error: err.message, ...(err.errors.length ? { errors: err.errors } : {}) })
    return
  }
  console.error('[decisions] route failed:', err)
  res.status(500).json({ error: 'Something went wrong with that decision' })
}

function refreshKbLog(workspace: string): void {
  setImmediate(() => {
    writeDecisionLogToKb(getDb(), workspace, { kbRoot: ws => workspaceKbRoot(ws), noteWrite: abs => noteKbChanged(abs) })
  })
}

// POST /api/decisions — raise a decision with a briefing.
router.post('/', workerOrAuthWrite, (req: DecisionRequest, res) => {
  const b = (req.body ?? {}) as Record<string, unknown>
  const loopIdRaw = b.loop_id == null || b.loop_id === '' ? null : Number(b.loop_id)
  if (loopIdRaw != null && !(Number.isInteger(loopIdRaw) && loopIdRaw > 0)) {
    res.status(400).json({ error: 'loop_id must be a positive integer' })
    return
  }
  if (loopIdRaw != null && !loopsEnabled(getDb())) {
    res.status(403).json({ error: 'Loops are switched off on this install; raise the decision on a card instead.', code: 'loops_disabled' })
    return
  }
  // obj 902219: loop_id with no objective_id = a decision on the loop as a whole.
  if (loopIdRaw != null && (b.objective_id == null || b.objective_id === '')) {
    raiseOnLoop(req, res, b, loopIdRaw)
    return
  }
  const objectiveId = Number(b.objective_id ?? req.sessionObjectiveId)
  const objective = Number.isInteger(objectiveId) ? loadObjective(objectiveId) : undefined
  if (!objective) {
    res.status(404).json({ error: 'Card not found: pass objective_id' })
    return
  }
  const denied = cardAccessError(req, objective)
  if (denied) {
    res.status(denied.status).json({ error: denied.error })
    return
  }
  const db = getDb()
  const source = req.sessionObjectiveId !== undefined ? 'worker' : req.agentKey ? 'bot' : 'owner'
  const agentSlug = typeof b.agent_slug === 'string' && b.agent_slug.trim()
    ? b.agent_slug.trim().slice(0, 80)
    : (objective.owner_bot ?? null)
  const briefingRaw = (b.briefing && typeof b.briefing === 'object' ? b.briefing : b) as Record<string, unknown>
  const secretRequest = b.secret_request ?? b.required_secret ?? briefingRaw.secret_request ?? briefingRaw.required_secret
  const out = raiseDecision(db, {
    objective_id: objective.id,
    loop_id: loopIdRaw,
    workspace: objective.workspace ?? '',
    source,
    agent_slug: agentSlug,
    actor: raiseActorFor(req, agentSlug),
    briefing: briefingRaw,
    ...(secretRequest !== undefined ? { secret_request: secretRequest } : {}),
  })
  if (!out.ok && out.code) {
    res.status(RAISE_STATUS[out.code] ?? 400).json({ error: out.errors.join('; '), code: out.code, errors: out.errors })
    return
  }
  if (!out.ok) {
    res.status(400).json({
      error: 'A decision needs a briefing: one question, 2-4 options with pros, cons and what happens next, and your recommendation.',
      errors: out.errors,
    })
    return
  }
  if (out.policy) {
    // obj 902656: the gate settled it; nothing new is in front of the person.
    broadcast({ type: 'objective_updated', payload: mapObjective(loadObjective(objective.id) as Objective) })
    refreshKbLog(objective.workspace ?? '')
    res.status(out.policy.action === 'merged' ? 200 : 201).json(policyResponse(out))
    return
  }
  logActivity({
    project: objective.project || 'operationkit',
    workspace: objective.workspace,
    objective_id: objective.id,
    event_type: 'decision',
    title: `Decision needed: ${out.decision.briefing.question}`.slice(0, 200),
    detail: out.decision.briefing.options.map(o => `${o.key}) ${o.label}`).join('; '),
    metadata: { kind: 'decision_raised', decision_id: out.decision.id, source, flags: out.decision.flags, ...(out.decision.loop_id != null ? { loop_id: out.decision.loop_id } : {}) },
  })
  broadcast({ type: 'objective_updated', payload: mapObjective(loadObjective(objective.id) as Objective) })
  refreshKbLog(objective.workspace ?? '')
  res.status(201).json({ decision: out.decision, superseded: out.superseded, ...(out.decision.flags.includes('long') ? { warning: 'The briefing is long; aim for under about 200 words.' } : {}) })
})

/**
 * obj 902656 — the reply when the raise gate settled an ask without putting it
 * in front of the person. `asked: false` and `instruction` tell the worker what
 * to do now (carry on with the default, log it in one line), never to wait.
 */
function policyResponse(out: { decision: DecisionView; superseded: number[]; policy?: RaisePolicyOutcome }) {
  const p = out.policy as RaisePolicyOutcome
  const instruction = p.action === 'merged'
    ? 'This question is already waiting for an answer. Do not raise it again. If your work can go on without it, carry on; otherwise stop and report that you are waiting on that decision.'
    : p.action === 'over_cap'
      ? 'Not asked. Take the safe default (no spending, sending, deploying, deleting or signing in for the person), write one line on the card saying what you did and why, and keep going.'
      : `Not asked. Go with ${p.chosen ? `option ${p.chosen}` : 'that answer'}, write one line in your report ("I went with X because Y"), and keep going. Do not raise it again.`
  return { decision: out.decision, superseded: out.superseded, asked: false, policy: p, instruction }
}

/** POST /api/decisions with loop_id and no card (obj 902219). */
function raiseOnLoop(req: DecisionRequest, res: Response, b: Record<string, unknown>, loopId: number): void {
  const loop = loadLoop(loopId)
  if (!loop || !loopVisible(req, loop)) {
    res.status(404).json({ error: 'Loop not found', code: 'loop_not_found' })
    return
  }
  const db = getDb()
  const source = req.sessionObjectiveId !== undefined ? 'worker' : req.agentKey ? 'bot' : 'owner'
  const agentSlug = typeof b.agent_slug === 'string' && b.agent_slug.trim() ? b.agent_slug.trim().slice(0, 80) : loop.owner_bot
  const briefingRaw = (b.briefing && typeof b.briefing === 'object' ? b.briefing : b) as Record<string, unknown>
  const secretRequest = b.secret_request ?? b.required_secret ?? briefingRaw.secret_request ?? briefingRaw.required_secret
  const out = raiseDecision(db, {
    loop_id: loop.id,
    workspace: loop.workspace,
    source,
    agent_slug: agentSlug,
    actor: raiseActorFor(req, agentSlug),
    briefing: briefingRaw,
    ...(secretRequest !== undefined ? { secret_request: secretRequest } : {}),
  })
  if (!out.ok) {
    if (out.code) {
      res.status(RAISE_STATUS[out.code] ?? 400).json({ error: out.errors.join('; '), code: out.code, errors: out.errors })
      return
    }
    res.status(400).json({
      error: 'A decision needs a briefing: one question, 2-4 options with pros, cons and what happens next, and your recommendation.',
      errors: out.errors,
    })
    return
  }
  if (out.policy) {
    refreshKbLog(loop.workspace)
    res.status(out.policy.action === 'merged' ? 200 : 201).json(policyResponse(out))
    return
  }
  logActivity({
    project: 'operationkit',
    workspace: loop.workspace,
    objective_id: null,
    event_type: 'decision',
    title: `Decision needed on loop L-${loop.id}: ${out.decision.briefing.question}`.slice(0, 200),
    detail: out.decision.briefing.options.map(o => `${o.key}) ${o.label}`).join('; '),
    metadata: { kind: 'decision_raised', decision_id: out.decision.id, loop_id: loop.id, source, flags: out.decision.flags },
  })
  refreshKbLog(loop.workspace)
  res.status(201).json({ decision: out.decision, superseded: out.superseded, ...(out.decision.flags.includes('long') ? { warning: 'The briefing is long; aim for under about 200 words.' } : {}) })
}

// GET /api/decisions?objective_id=N
router.get('/', workerOrAuth, (req: DecisionRequest, res) => {
  if (req.query.loop_id != null && req.query.objective_id == null) {
    const loop = loadLoop(Number(req.query.loop_id))
    if (!loop || !loopVisible(req, loop)) {
      res.status(404).json({ error: 'Loop not found', code: 'loop_not_found' })
      return
    }
    const db = getDb()
    res.json({ loop_id: loop.id, decisions: listDecisionsForLoop(db, loop.id).map(d => withReopenFlag(db, d)) })
    return
  }
  const id = Number(req.query.objective_id)
  const objective = Number.isInteger(id) ? loadObjective(id) : undefined
  if (!objective) {
    res.status(404).json({ error: 'Card not found: pass objective_id' })
    return
  }
  const denied = cardAccessError(req, objective)
  if (denied) {
    res.status(denied.status).json({ error: denied.error })
    return
  }
  const db = getDb()
  res.json({ objective_id: id, decisions: listDecisionsForCard(db, id).map(d => withReopenFlag(db, d)) })
})

// GET /api/decisions/log — the queryable learning log.
router.get('/log', requireAuth, (req: AuthRequest, res) => {
  const q = req.query
  const workspace = typeof q.workspace === 'string' && q.workspace ? q.workspace : null
  const objectiveId = q.objective_id ? Number(q.objective_id) : null
  const loopId = q.loop_id ? Number(q.loop_id) : null
  const since = typeof q.since === 'string' && q.since ? q.since : null
  const limit = q.limit ? Number(q.limit) : 100
  const db = getDb()
  let entries = decisionLog(db, {
    workspace,
    objective_id: Number.isInteger(objectiveId) ? objectiveId : null,
    loop_id: Number.isInteger(loopId) ? loopId : null,
    since,
    limit,
  })
  if (req.user!.role !== 'admin') {
    const cache = new Map<number, boolean>()
    const loopCache = new Map<number, boolean>()
    entries = entries.filter(e => {
      // obj 902219: a loop-only entry is visible to the people who answer it.
      if (e.objective_id == null) {
        if (e.loop_id == null) return false
        if (!loopCache.has(e.loop_id)) {
          const l = loadLoop(e.loop_id)
          loopCache.set(e.loop_id, !!l && mayPersonCloseLoop(db, l, req.user!.id))
        }
        return loopCache.get(e.loop_id)
      }
      if (!cache.has(e.objective_id)) {
        const o = loadObjective(e.objective_id)
        cache.set(e.objective_id, !!o && userOwnsObjective(req.user!.id, o))
      }
      return cache.get(e.objective_id)
    })
  }
  res.json({ entries, count: entries.length })
})

// GET /api/decisions/feedback?workspace= — the questions fed back into briefing prompts.
router.get('/feedback', requireAuth, (req: AuthRequest, res) => {
  if (req.user!.role !== 'admin') {
    res.status(403).json({ error: 'Admins only' })
    return
  }
  const workspace = typeof req.query.workspace === 'string' && req.query.workspace ? req.query.workspace : null
  res.json({ workspace, questions: recentOwnerQuestions(getDb(), workspace, 20) })
})

/**
 * The queue is a person's own: never a worker token. The badge count and the
 * history stay person-only; the queue itself (obj 902336) may also be READ by
 * a named agent key with board:read, as that key's person, narrowed to the
 * key's workspace list (MCP list_decisions).
 */
function queueViewer(req: DecisionRequest, res: Response, opts: { allowAgentKey?: boolean } = {}): { id: number; role: string } | null {
  if ((req.agentKey && !opts.allowAgentKey) || !req.user) {
    res.status(403).json({ error: 'The Needs you queue is for a person signed in to the web UI' })
    return null
  }
  return { id: req.user.id, role: req.user.role }
}

/** obj 902336: a key with a workspace list sees only decisions in those workspaces. */
function keyAllowsWorkspace(req: DecisionRequest, workspace: string | null | undefined): boolean {
  const list = req.agentKey?.workspaces
  return !list || (!!workspace && list.includes(workspace))
}

function botNames(): Map<string, string> {
  try {
    return new Map(listChatAgents().agents.map(a => [a.slug, a.name]))
  } catch {
    return new Map()
  }
}

// ── Saved answers (obj 902656): "apply this to similar ones" ─────────────────
// A person's answer saved as a standing rule for a workspace. Workers follow it
// instead of asking again (services/decision-raise-policy.ts). Read: a person
// in that workspace. Edit / switch off / delete: a person in the browser who is
// in that workspace (admins everywhere). Never an agent key (off the key surface).

function rulesPerson(req: DecisionRequest, res: Response, write: boolean): { id: number; role: string; username: string } | null {
  if (req.agentKey || !req.user || (write && !isBrowserPerson(req))) {
    res.status(403).json({ error: 'Saved answers are managed by a person signed in to the web app.' })
    return null
  }
  return { id: req.user.id, role: req.user.role, username: req.user.username }
}

function mayUseRuleWorkspace(u: { id: number; role: string }, workspace: string): boolean {
  return u.role === 'admin' || userHasWorkspace(u.id, workspace)
}

// GET /api/decisions/rules?workspace=
router.get('/rules', requireAuth, (req: DecisionRequest, res) => {
  const u = rulesPerson(req, res, false)
  if (!u) return
  const workspace = typeof req.query.workspace === 'string' && req.query.workspace && req.query.workspace !== 'all' ? req.query.workspace : null
  if (workspace && !mayUseRuleWorkspace(u, workspace)) {
    res.status(403).json({ error: 'You are not in that workspace.' })
    return
  }
  const rules = listDecisionRules(getDb(), workspace).filter(r => mayUseRuleWorkspace(u, r.workspace))
  res.json({ rules, count: rules.length })
})

// POST /api/decisions/rules {workspace, question, answer}
router.post('/rules', requireAuth, (req: DecisionRequest, res) => {
  const u = rulesPerson(req, res, true)
  if (!u) return
  const b = (req.body ?? {}) as Record<string, unknown>
  const workspace = typeof b.workspace === 'string' ? b.workspace.trim() : ''
  const question = typeof b.question === 'string' ? b.question.trim() : ''
  const answer = typeof b.answer === 'string' ? b.answer.trim() : ''
  if (!workspace || !question || !answer) {
    res.status(400).json({ error: 'A saved answer needs workspace, question and answer.', code: 'rule_fields_required' })
    return
  }
  if (!mayUseRuleWorkspace(u, workspace)) {
    res.status(403).json({ error: 'You are not in that workspace.' })
    return
  }
  const rule = saveDecisionRule(getDb(), { workspace, question, answer, kind: askableKind({ question, recommended_why: answer }), sourceDecisionId: null, createdBy: u.username })
  res.status(201).json({ rule })
})

// PUT /api/decisions/rules/:id {question?, answer?, enabled?}
router.put('/rules/:id', requireAuth, (req: DecisionRequest, res) => {
  const u = rulesPerson(req, res, true)
  if (!u) return
  const db = getDb()
  const cur = getDecisionRule(db, Number(req.params.id))
  if (!cur || !mayUseRuleWorkspace(u, cur.workspace)) {
    res.status(404).json({ error: 'Saved answer not found' })
    return
  }
  const b = (req.body ?? {}) as Record<string, unknown>
  const rule = updateDecisionRule(db, cur.id, {
    question: typeof b.question === 'string' ? b.question : undefined,
    answer: typeof b.answer === 'string' ? b.answer : undefined,
    enabled: typeof b.enabled === 'boolean' ? b.enabled : undefined,
  })
  res.json({ rule })
})

// DELETE /api/decisions/rules/:id
router.delete('/rules/:id', requireAuth, (req: DecisionRequest, res) => {
  const u = rulesPerson(req, res, true)
  if (!u) return
  const db = getDb()
  const cur = getDecisionRule(db, Number(req.params.id))
  if (!cur || !mayUseRuleWorkspace(u, cur.workspace)) {
    res.status(404).json({ error: 'Saved answer not found' })
    return
  }
  deleteDecisionRule(db, cur.id)
  res.json({ ok: true, id: cur.id })
})

function normalizeWorkspaceParam(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const ws = raw.trim()
  return ws && ws !== 'all' ? ws : null
}

// GET /api/decisions/queue — the "Needs you" stack (obj 901084).
router.get('/queue', requireAuth, (req: DecisionRequest, res) => {
  const viewer = queueViewer(req, res, { allowAgentKey: true })
  if (!viewer) return
  const db = getDb()
  let cleared = 0
  try {
    cleared = sweepStaleDecisions(db).cleared
  } catch (err) {
    console.warn('[decisions] stale sweep failed before the queue read:', err instanceof Error ? err.message : String(err))
  }
  const workspace = normalizeWorkspaceParam(req.query.workspace)
  const names = botNames()
  const items = listDecisionQueue(db, viewer, { workspace })
    .filter(i => keyAllowsWorkspace(req, i.card?.workspace ?? i.loop?.workspace ?? i.decision.workspace))
    .map(i => ({
    ...i,
    card: i.card ? { ...i.card, bot_name: i.card.bot ? (names.get(i.card.bot) ?? null) : null } : null,
    loop: i.loop ? { ...i.loop, owner_bot_name: names.get(i.loop.owner_bot) ?? null } : null,
  }))
  res.json({ items, count: items.length, cleared })
})

function buildAgentSlugResolver(agents: Array<{ slug: string; name: string; aliases?: string[] }>): (raw: string | null | undefined) => string | null {
  const bySlug = new Set(agents.map(a => a.slug))
  const bySlugLower = new Map(agents.map(a => [a.slug.trim().toLowerCase(), a.slug]))
  const byName = new Map(agents.map(a => [a.name.trim().toLowerCase(), a.slug]))
  const byAlias = new Map<string, string>()
  for (const a of agents) {
    for (const al of a.aliases ?? []) {
      const k = al.trim().toLowerCase()
      if (k && !byAlias.has(k)) byAlias.set(k, a.slug)
    }
  }
  return raw => {
    const trimmed = raw?.trim() ?? ''
    if (!trimmed) return null
    const low = trimmed.toLowerCase()
    return bySlug.has(trimmed) ? trimmed : bySlugLower.get(low) ?? byName.get(low) ?? byAlias.get(low) ?? null
  }
}

/**
 * obj 902547: map each decision's raw bot key (slug, name or alias the card
 * carries) onto an installed chat bot's slug; a key that matches no chat bot is
 * counted under `other` with `bot_of[id] = null`. The sum is always the count.
 */
export function foldBotEntries(
  entries: Array<{ id: number; bot: string | null }>,
  agents: Array<{ slug: string; name: string; aliases?: string[] }> = listAgentsSafe(),
): { by_bot: Record<string, number>; other: number; bot_of: Record<string, string | null> } {
  const resolveSlug = buildAgentSlugResolver(agents)
  const by_bot: Record<string, number> = {}
  const bot_of: Record<string, string | null> = {}
  let other = 0
  for (const e of entries) {
    const slug = resolveSlug(e.bot)
    bot_of[String(e.id)] = slug
    if (slug) by_bot[slug] = (by_bot[slug] ?? 0) + 1
    else other++
  }
  return { by_bot, other, bot_of }
}

function foldRawBots(
  bots: Array<string | null | undefined>,
  agents: Array<{ slug: string; name: string; aliases?: string[] }>,
): { by_bot: Record<string, number>; other: number } {
  const resolveSlug = buildAgentSlugResolver(agents)
  const by_bot: Record<string, number> = {}
  let other = 0
  for (const b of bots) {
    const slug = resolveSlug(b)
    if (slug) by_bot[slug] = (by_bot[slug] ?? 0) + 1
    else other++
  }
  return { by_bot, other }
}

function listAgentsSafe(): Array<{ slug: string; name: string; aliases?: string[] }> {
  try {
    return listChatAgents().agents.map(a => ({ slug: a.slug, name: a.name, ...(a.aliases?.length ? { aliases: a.aliases } : {}) }))
  } catch {
    return []
  }
}

// GET /api/decisions/queue/count — the top-nav badge (L-27 A5+C4(A): workspace-scoped
// true human blockers = open decisions + Needs access + blocking card asks +
// unstick_stage='person' loops, excluding Ready to close loops), plus per-agent splits.
router.get('/queue/count', requireAuth, asyncHandler(async (req: DecisionRequest, res: Response) => {
  const viewer = queueViewer(req, res)
  if (!viewer) return
  const workspace = normalizeWorkspaceParam(req.query.workspace)
  const db = getDb()
  const agents = listAgentsSafe()
  const entries = decisionQueueEntries(db, viewer, { workspace })
  const decSplit = foldBotEntries(entries, agents)
  const blockers = await listHumanBlockers(db, viewer, { workspace })
  const blockerBots: Array<string | null | undefined> = [
    ...blockers.accessNeeds.map(a => a.bot ?? null),
    ...blockers.cards.map(c => c.bot ?? null),
    ...blockers.loops.map(l => l.owner_bot),
  ]
  const blkSplit = foldRawBots(blockerBots, agents)
  const by_bot: Record<string, number> = { ...decSplit.by_bot }
  for (const [slug, n] of Object.entries(blkSplit.by_bot)) {
    by_bot[slug] = (by_bot[slug] ?? 0) + n
  }
  const blockersCount = blockerBots.length
  const other = decSplit.other + blkSplit.other
  res.json({
    count: entries.length + blockersCount,
    ids: entries.map(e => e.id),
    by_bot,
    other,
    bot_of: decSplit.bot_of,
    decisions_count: entries.length,
    decisions_by_bot: decSplit.by_bot,
    blockers_count: blockersCount,
    blockers_by_bot: blkSplit.by_bot,
    blockers_other: blkSplit.other,
    breakdown: {
      decisions: entries.length,
      access_needs: blockers.accessNeeds.length,
      card_blockers: blockers.cards.length,
      loop_blockers: blockers.loops.length,
    },
  })
}))

// GET /api/decisions/queue/blockers — non-decision true human blockers for NeedsYouPage & BotNeedsYouPanel.
router.get('/queue/blockers', requireAuth, asyncHandler(async (req: DecisionRequest, res: Response) => {
  const viewer = queueViewer(req, res)
  if (!viewer) return
  const workspace = normalizeWorkspaceParam(req.query.workspace)
  const botFilter = typeof req.query.bot === 'string' && req.query.bot.trim() ? req.query.bot.trim() : null
  const db = getDb()
  const agents = listAgentsSafe()
  const resolveSlug = buildAgentSlugResolver(agents)
  const names = botNames()
  const blockers = await listHumanBlockers(db, viewer, { workspace })
  const matchesBot = (raw: string | null | undefined) => {
    if (!botFilter) return true
    const resolved = resolveSlug(raw)
    if (resolved) return resolved === botFilter
    return (raw ?? '').trim().toLowerCase() === botFilter.toLowerCase()
  }
  const cards = blockers.cards
    .filter(c => matchesBot(c.bot))
    .map(c => {
      const slug = resolveSlug(c.bot) ?? c.bot
      return { ...c, bot: slug, bot_name: slug ? (names.get(slug) ?? null) : null }
    })
  const loops = blockers.loops
    .filter(l => matchesBot(l.owner_bot))
    .map(l => ({ ...l, owner_bot_name: names.get(l.owner_bot) ?? null }))
  const accessNeeds = blockers.accessNeeds.filter(a => matchesBot(a.bot))
  res.json({
    cards,
    loops,
    access_needs: accessNeeds,
    access_needs_count: accessNeeds.length,
    count: cards.length + loops.length + accessNeeds.length,
  })
}))

// GET /api/decisions/queue/history — the person's own decided items (obj 901139).
// Each carries its card, so a decided item always leads back to the card thread.
router.get('/queue/history', requireAuth, (req: DecisionRequest, res) => {
  const viewer = queueViewer(req, res)
  if (!viewer) return
  const workspace = normalizeWorkspaceParam(req.query.workspace)
  const limit = req.query.limit ? Number(req.query.limit) : 30
  const names = botNames()
  const items = listDecidedHistory(getDb(), viewer, { workspace, limit: Number.isFinite(limit) ? limit : 30 }).map(i => ({
    ...i,
    card: i.card ? { ...i.card, bot_name: i.card.bot ? (names.get(i.card.bot) ?? null) : null } : null,
    loop: i.loop ? { ...i.loop, owner_bot_name: names.get(i.loop.owner_bot) ?? null } : null,
  }))
  res.json({ items, count: items.length })
})

function loadForPerson(req: DecisionRequest, res: Response): { decision: NonNullable<ReturnType<typeof getDecision>>; objective: Objective | undefined; loop: LoopRowLite | null } | null {
  const id = Number(req.params.id)
  const decision = Number.isInteger(id) ? getDecision(getDb(), id) : null
  if (!decision) {
    res.status(404).json({ error: 'Decision not found' })
    return null
  }
  return {
    decision,
    objective: decision.objective_id != null ? loadObjective(decision.objective_id) : undefined,
    // obj 902219: only a loop-only decision is gated by its loop; a card decision by its card.
    loop: decision.objective_id == null && decision.loop_id != null ? (loadLoop(decision.loop_id) ?? null) : null,
  }
}

// GET /api/decisions/:id
router.get('/:id', workerOrAuth, (req: DecisionRequest, res) => {
  const got = loadForPerson(req, res)
  if (!got) return
  // obj 902336: a key with a workspace list reads only decisions inside it.
  if (req.agentKey && !keyAllowsWorkspace(req, got.objective?.workspace ?? got.loop?.workspace ?? got.decision.workspace)) {
    res.status(404).json({ error: 'Decision not found' })
    return
  }
  if (got.objective) {
    const denied = cardAccessError(req, got.objective)
    // obj 902416: a High Agency wake may read a still-pending decision its own
    // bot raised, in its own workspace, on an EARLIER card — the own-card check
    // above refuses that by construction, so it is tried only as a fallback.
    if (denied && !wakeAccessForDecision(req, got.decision)) {
      res.status(denied.status).json({ error: denied.error })
      return
    }
  } else if (got.loop) {
    if (!loopVisible(req, got.loop)) {
      res.status(404).json({ error: 'Decision not found' })
      return
    }
  } else if (req.user?.role !== 'admin') {
    res.status(404).json({ error: 'Decision not found' })
    return
  }
  res.json({ decision: withReopenFlag(getDb(), got.decision) })
})

// POST /api/decisions/:id/withdraw {reason} — a High Agency wake withdrawing
// its own bot's still-open decision (obj 902416). A session token only: never
// a person, never an agent key, and never a decide/answer path.
router.post('/:id/withdraw', workerOrAuthWrite, (req: DecisionRequest, res) => {
  const got = loadForPerson(req, res)
  if (!got) return
  const wake = wakeAccessForDecision(req, got.decision)
  if (!wake) {
    res.status(403).json({ error: "Only the bot's own High Agency wake may withdraw a decision it raised" })
    return
  }
  const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : ''
  if (!reason) {
    res.status(400).json({ error: 'reason is required' })
    return
  }
  if (got.decision.state !== 'open') {
    res.status(409).json({ error: `Decision ${got.decision.id} is already ${got.decision.state}; it cannot be withdrawn`, code: 'not_open' })
    return
  }
  const updated = withdrawDecision(getDb(), got.decision.id, reason.slice(0, 200))
  try {
    logActivity({
      project: got.objective?.project || 'operationkit',
      workspace: got.decision.workspace,
      objective_id: got.decision.objective_id,
      event_type: 'decision',
      title: `Decision #${got.decision.id} withdrawn by its own wake`.slice(0, 200),
      detail: reason.slice(0, 500),
      metadata: { kind: 'decision_withdrawn_by_wake', decision_id: got.decision.id, bot: wake.slug },
    })
  } catch { /* the activity feed is best-effort */ }
  res.json({ decision: updated })
})

// POST /api/decisions/:id/secret — save a required secret directly from the
// decision's inline masked form into the EXISTING encrypted secrets store
// (obj 902688). Browser-authenticated owner/admin only (never an agent key,
// Bearer JWT or worker session token). Never returns, logs or records the value.
router.post('/:id/secret', requireAuth, (req: DecisionRequest, res) => {
  const got = loadForPerson(req, res)
  if (!got) return
  const denied = personError(req, got.objective, got.loop)
  if (denied) {
    res.status(403).json({ error: denied })
    return
  }
  const body = (req.body ?? {}) as Record<string, unknown>
  const name = typeof body.name === 'string' ? body.name.trim() : ''
  const need = (got.decision.secret_needs ?? []).find(n => n.name === name)
  if (!need) {
    res.status(400).json({ error: `${name || 'That secret'} is not requested on this decision` })
    return
  }
  const scope = body.scope === undefined ? (need.scope ?? 'workspace') : parseRequestScope(body.scope)
  if (!scope) {
    res.status(400).json({ error: 'scope must be one of: workspace, global, workspace_user' })
    return
  }
  const workspace = resolveWriteWorkspace(got.objective?.workspace ?? got.loop?.workspace ?? got.decision.workspace)
  const storeScope = storeScopeFor(scope, workspace, req.user!.id)
  if (!canAccessScope(req.user!, storeScope)) {
    res.status(403).json({ error: `You cannot write ${scope} secrets` })
    return
  }

  let value = ''
  let entries: Array<{ name: string; value: string }> | undefined
  if (need.kind === 'login' && need.fields.length) {
    const rawValues = body.values && typeof body.values === 'object' && !Array.isArray(body.values)
      ? (body.values as Record<string, unknown>)
      : {}
    entries = []
    for (const f of need.fields) {
      const v = typeof rawValues[f.key] === 'string' ? (rawValues[f.key] as string).trim() : ''
      if (!v) {
        if (f.optional) continue
        res.status(400).json({ error: `${f.label} is required` })
        return
      }
      if (v.length > SECRET_VALUE_MAX) {
        res.status(413).json({ error: `${f.label} is too large to be a credential` })
        return
      }
      entries.push({ name: secretEntryStoreName(need.name, 'login', f.key), value: v })
    }
    if (entries.length === 0) {
      res.status(400).json({ error: 'Nothing to save' })
      return
    }
  } else {
    const rawVal = typeof body.value === 'string'
      ? body.value
      : body.values && typeof body.values === 'object' && !Array.isArray(body.values) && typeof (body.values as Record<string, unknown>)[''] === 'string'
        ? String((body.values as Record<string, unknown>)[''])
        : ''
    value = rawVal.trim()
    if (!value) {
      res.status(400).json({ error: 'value is required' })
      return
    }
    if (value.length > SECRET_VALUE_MAX) {
      res.status(413).json({ error: 'value is too large to be a credential' })
      return
    }
  }

  const db = getDb()
  let savedNames: string[]
  let label: string
  if (got.objective) {
    const out = fulfilSecret({
      objective: got.objective,
      name: need.name,
      value,
      scope,
      actorUserId: req.user!.id,
      actorLabel: req.user!.username,
      via: null,
      notifyUnrequested: false,
      ...(entries ? { entries } : {}),
    })
    if (!out.ok) {
      res.status(out.status).json({ error: out.error })
      return
    }
    savedNames = out.saved
    label = out.scope
  } else {
    const writes = entries ?? [{ name: need.name, value }]
    try {
      db.transaction(() => {
        for (const w of writes) setSecret({ scope: storeScope, key: w.name, value: w.value, actorUserId: req.user!.id, source: 'ui', via: null })
      })()
    } catch (err) {
      console.error('[decisions] secret store write failed', err instanceof Error ? err.name : 'unknown')
      res.status(500).json({ error: 'Could not save the secret' })
      return
    }
    savedNames = writes.map(w => w.name)
    label = secretScopeLabel(storeScope)
    logActivity({
      project: 'operationkit',
      workspace,
      objective_id: null,
      event_type: 'milestone',
      title: `Secret ${savedNames.join(', ')} added (${label})`,
      metadata: { secret_name: need.name, secret_names: savedNames, scope: label, by: req.user!.username, decision_id: got.decision.id },
    })
  }

  const tail = entries ? null : maskedTail(value)
  markDecisionSecretSaved(db, got.decision.id, { name: need.name, tail, savedScope: label, savedNames })
  res.json({
    decision: withReopenFlag(db, getDecision(db, got.decision.id)!),
    name: need.name,
    saved: savedNames,
    scope: label,
    tail,
  })
})

// POST /api/decisions/:id/questions {body}
router.post('/:id/questions', requireAuth, async (req: DecisionRequest, res) => {
  const got = loadForPerson(req, res)
  if (!got) return
  const denied = personError(req, got.objective, got.loop)
  if (denied) {
    res.status(403).json({ error: denied })
    return
  }
  const db = getDb()
  try {
    const { question, answered } = askAndAnswer(db, got.decision.id, { author: req.user!.username, body: String(req.body?.body ?? '') })
    logActivity({
      project: got.objective?.project || 'operationkit',
      workspace: got.objective?.workspace ?? got.decision.workspace,
      objective_id: got.decision.objective_id,
      event_type: 'decision',
      title: `Question on decision #${got.decision.id}`,
      detail: question.body.slice(0, 500),
      metadata: { kind: 'decision_question', decision_id: got.decision.id, question_id: question.id },
    })
    const settled = answered.then(() => refreshKbLog(got.decision.workspace))
    if (req.query.wait === '1' || req.body?.wait === true) {
      await Promise.race([settled, new Promise(r => setTimeout(r, 60_000).unref?.())])
    } else {
      settled.catch(() => {})
    }
    res.status(201).json({ question, decision: getDecision(db, got.decision.id) })
  } catch (err) {
    fail(res, err)
  }
})

/** The real delivery path, wired to the session layer (services/decision-live-deps.ts, obj 902654). */
const liveDeps = liveDecisionApplyDeps

let depsOverride: ApplyDeps | null = null
/** Tests: replace the session-layer wiring (null restores it). */
export function __setDecisionApplyDeps(d: ApplyDeps | null): void {
  depsOverride = d
}

// POST /api/decisions/:id/decide {choice, note?, reopen?}
router.post('/:id/decide', requireAuth, asyncHandler(async (req: DecisionRequest, res: Response) => {
  const got = loadForPerson(req, res)
  if (!got) return
  // obj 902336: an API key takes its own, narrower branch (decideAsKey). The
  // browser path below is unchanged.
  if (req.agentKey || req.authVia === 'legacy_api_key') {
    decideAsKey(req, res, got)
    return
  }
  const denied = personError(req, got.objective, got.loop)
  if (denied) {
    res.status(403).json({ error: denied })
    return
  }
  const db = getDb()
  const reopen = req.body?.reopen === true
  let decision = got.decision
  let savedRule: DecisionRuleView | null = null
  try {
    // obj 901084: an ask that outlived its card is cleared, never applied.
    // obj 902219: an ask on a loop that was closed or dropped likewise.
    if (decision.state === 'open') {
      const stale = staleReasonForDecision(db, decision)
      if (stale) {
        sweepStaleDecisions(db, decision.objective_id != null ? { objectiveId: decision.objective_id, adopt: false } : { loopId: decision.loop_id ?? -1, adopt: false })
        res.status(409).json({
          error: `This decision is ${stale}, so nothing was sent and nothing changed.`,
          code: 'decision_stale',
          reason: stale,
          decision: getDecision(db, decision.id),
        })
        return
      }
    }
    if (decision.state === 'decided' && decision.objective_id == null && reopen) {
      // obj 902219: a loop-only decision has no card to reopen.
      res.status(409).json({ error: 'This decision is about a loop, not a card, so there is nothing to reopen.', code: 'decision_no_card', decision: withReopenFlag(db, decision) })
      return
    }
    if (decision.state === 'decided' && decision.objective_id != null && (decision.outcome === 'card_done' || decision.outcome === 'delivered') && reopen) {
      // obj 901151: the bot already acted on it (checked first: the next run that
      // picked it up is also what makes the ask "replaced by a newer run").
      if (decision.outcome === 'delivered' && deliveryConsumed(db, decision.id)) {
        res.status(409).json({
          error: 'The bot already picked this answer up in a later session, so the card was not reopened.',
          code: 'decision_delivered',
          decision: withReopenFlag(db, decision),
        })
        return
      }
      // obj 901084: never reopen a card for an ask that has since gone stale.
      const stale = staleReasonForCard(db, decision.objective_id)
      if (stale) {
        res.status(409).json({
          error: `This decision is ${stale}, so the card was not reopened and nothing was sent.`,
          code: 'decision_stale',
          reason: stale,
          decision: withReopenFlag(db, decision),
        })
        return
      }
      // "Reopen and apply" on a choice already recorded against a done card.
    } else {
      const choice = resolveChoice(decision, req.body?.choice)
      if (!choice) {
        const valid = decision.incomplete ? ['approve', 'deny', OWN_ANSWER_CHOICE] : [...decision.briefing.options.map(o => o.key), 'deny', OWN_ANSWER_CHOICE]
        res.status(400).json({ error: `Pick one of: ${valid.join(', ')}`, valid_choices: valid })
        return
      }
      const note = typeof req.body?.answer === 'string' && req.body.answer.trim()
        ? req.body.answer
        : typeof req.body?.note === 'string' ? req.body.note : null
      if (choice === OWN_ANSWER_CHOICE && !note?.trim()) {
        res.status(400).json({ error: 'Write your answer: an own answer needs text (answer).', code: 'answer_required' })
        return
      }
      decision = recordChoice(db, decision.id, { choice, by: req.user!.username, note })
      savedRule = maybeRememberAnswer(db, decision, req.body?.remember, req.user!.username)
    }
    // obj 902654: an option that needs access (Gmail read, Sheets, Slack…) that is
    // not connected yet is parked, not sent: the worker would only hit the same
    // refusal. The popup shows the Connect / Grant button; the card resumes by
    // itself once the access is there (settleAccessWaits).
    const unmet = !reopen && decision.state === 'decided' ? await unmetNeedsForChoice(db, decision) : []
    // obj 902225: the loop-import decision (docs/design/LOOPS.md §12.2) is applied by the server itself.
    const applied = maybeApplyLoopImport(db, decision, { userId: req.user!.id })
      ?? (unmet.length
        ? { ...parkChoiceForAccess(db, decision, unmet, { userId: req.user!.id, sender: senderFromRequest(req) }), objective: got.objective ?? null }
        : applyDecision(db, decision, { sender: senderFromRequest(req), actor: req.user!.username, reopen, userId: req.user!.id }, depsOverride ?? liveDeps(req.user!.id)))
    logActivity({
      project: got.objective?.project || 'operationkit',
      workspace: got.objective?.workspace ?? decision.workspace,
      objective_id: decision.objective_id,
      event_type: 'decision',
      title: applied.outcome_text.slice(0, 200),
      metadata: { kind: 'decision_decided', decision_id: decision.id, chosen: decision.chosen, outcome: applied.outcome, by: req.user!.username, ...(decision.loop_id != null ? { loop_id: decision.loop_id } : {}) },
    })
    refreshKbLog(decision.workspace)
    res.json({
      decision: withReopenFlag(db, applied.decision),
      outcome: applied.outcome,
      outcome_text: applied.outcome_text,
      // obj 902219: a loop-only decision has no card to reopen.
      can_reopen: decision.objective_id != null && (applied.outcome === 'card_done' || applied.outcome === 'delivered'),
      objective: applied.objective ? mapObjective(applied.objective) : null,
      ...(savedRule ? { saved_rule: savedRule } : {}),
    })
  } catch (err) {
    fail(res, err)
  }
}))

/**
 * obj 902336 — answer a decision with a named agent key holding board:decide.
 * Every check lives in services/decision-key-answer.ts (planKeyAnswer); this
 * applies the plan through the SAME recordChoice + applyDecision the browser
 * path uses, recorded as `<username> via key <label>`, and leaves a timeline
 * line + an audit row naming the key and the quoted instruction.
 */
function decideAsKey(req: DecisionRequest, res: Response, got: { decision: NonNullable<ReturnType<typeof getDecision>>; objective: Objective | undefined; loop: LoopRowLite | null }): void {
  const db = getDb()
  const body = (req.body ?? {}) as Record<string, unknown>
  const plan = planKeyAnswer(db, {
    authVia: req.authVia,
    hasSessionToken: !!sessionTokenFromHeaders(req.headers),
    key: req.agentKey,
    user: req.user ? { id: req.user.id, username: req.user.username, role: req.user.role } : undefined,
    decision: got.decision,
    objective: got.objective,
    loop: got.loop,
    body,
  })
  if (!plan.ok) {
    // Same as the browser path: an ask that outlived its card is cleared, never applied.
    if (plan.code === 'decision_stale' && body.dry_run !== true) {
      const d = got.decision
      sweepStaleDecisions(db, d.objective_id != null ? { objectiveId: d.objective_id, adopt: false } : { loopId: d.loop_id ?? -1, adopt: false })
    }
    res.status(plan.status).json({
      error: plan.error,
      code: plan.code,
      ...(plan.extra ?? {}),
      ...(plan.code === 'decision_stale' || plan.code.startsWith('decision_') ? { decision: getDecision(db, got.decision.id) } : {}),
      ...(body.dry_run === true ? { dry_run: true, allowed: false } : {}),
    })
    return
  }
  const timelineLine = keyAnswerTimelineLine(plan.key.label, plan.noteForAudit, { bot: plan.declaredBot, sourceRef: plan.sourceRef })
  // obj 902596: an admin's answer relayed by a board:decide key reaches the
  // worker under the server's OWNER-DECISION stamp for THIS decision only; any
  // other key person keeps the plain (framed, unverified) AGENT relay stamp.
  const keySender = (chosen: string, answeredAt?: string) => plan.ownerAnswer
    ? ownerDecisionSender({ decisionId: got.decision.id, chosen, username: plan.user.username, keyId: plan.key.id, keyLabel: plan.key.label, bot: plan.declaredBot, answeredAt })
    : senderFromRequest(req)
  if (plan.dryRun) {
    res.json({
      dry_run: true,
      allowed: true,
      would_record: { choice: plan.choice, by: plan.by, note: plan.note ?? null, timeline: timelineLine, worker_stamp: senderStamp(keySender(plan.choice)) },
      decision: withReopenFlag(db, got.decision),
    })
    return
  }
  try {
    const decision = recordChoice(db, got.decision.id, { choice: plan.choice, by: plan.by, note: plan.note })
    const via = { keyId: plan.key.id, keyLabel: plan.key.label, noteForAudit: plan.noteForAudit, line: timelineLine }
    const answeredAt = decision.decided_at ? `${decision.decided_at.replace(' ', 'T')}${/[zZ]|[+-]\d\d:?\d\d$/.test(decision.decided_at) ? '' : 'Z'}` : new Date().toISOString()
    const sender = keySender(decision.chosen ?? plan.choice, answeredAt)
    const applied = maybeApplyLoopImport(db, decision, { userId: plan.user.id })
      ?? applyDecision(db, decision, { sender, actor: plan.by, reopen: false, userId: plan.user.id, via }, depsOverride ?? liveDeps(plan.user.id))
    const keyMeta = {
      via_key: { id: plan.key.id, label: plan.key.label },
      workspace: plan.workspace,
      note_for_audit: plan.noteForAudit,
      // obj 902596: provenance of a relayed answer (audit only; grants nothing).
      relayed_by_bot: plan.declaredBot ?? plan.key.label,
      source_ref: plan.sourceRef,
      answered_at: answeredAt,
      worker_stamp: sender.kind === 'owner_decision' ? 'owner_decision' : sender.kind,
    }
    logActivity({
      project: got.objective?.project || 'operationkit',
      workspace: plan.workspace,
      objective_id: decision.objective_id,
      event_type: 'decision',
      title: applied.outcome_text.slice(0, 200),
      metadata: { kind: 'decision_decided', decision_id: decision.id, chosen: decision.chosen, outcome: applied.outcome, by: plan.by, ...keyMeta, ...(decision.loop_id != null ? { loop_id: decision.loop_id } : {}) },
    })
    // The timeline line on the card (a loop's line is written by applyDecision).
    logActivity({
      project: got.objective?.project || 'operationkit',
      workspace: plan.workspace,
      objective_id: decision.objective_id,
      event_type: 'decision',
      title: `Decision #${decision.id} answered by an assistant key, ${plan.key.label}`.slice(0, 200),
      detail: timelineLine.slice(0, 1000),
      metadata: { kind: 'decision_answered_by_key', decision_id: decision.id, chosen: decision.chosen, user_id: plan.user.id, ...keyMeta, ...(decision.loop_id != null ? { loop_id: decision.loop_id } : {}) },
    })
    // The audit row: on the card's audit log, as the key (same actor shape as agentKeyGuard).
    if (decision.objective_id != null) {
      logObjectiveAudit(db, {
        objectiveId: decision.objective_id,
        eventType: 'agent_action',
        actor: `agent_key:${plan.key.id}:${plan.key.label}`,
        pathway: `agent_api POST /api/decisions/${decision.id}/decide (choice ${decision.chosen}; bot ${plan.declaredBot ?? plan.key.label}; at ${answeredAt}${plan.sourceRef ? `; source ${plan.sourceRef}` : ''}; authorised: ${plan.noteForAudit})`.slice(0, 900),
        titleSnapshot: got.objective?.title ?? null,
        workspace: plan.workspace,
      })
    }
    refreshKbLog(decision.workspace)
    res.json({
      decision: withReopenFlag(db, applied.decision),
      outcome: applied.outcome,
      outcome_text: applied.outcome_text,
      answered_by: plan.by,
      // A key never reopens a card: "Reopen and apply" is the person's click in the web app.
      can_reopen: false,
      objective: applied.objective ? mapObjective(applied.objective) : null,
    })
  } catch (err) {
    fail(res, err)
  }
}

export default router
