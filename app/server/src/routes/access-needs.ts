/**
 * Connect / grant access from a decision, a card or the Needs access list
 * (obj 902654). Every button the person sees goes through here.
 *
 *   GET  /api/access-needs                 → { items }: cards waiting on a connection this person may see
 *   GET  /api/access-needs/decisions/:id   → DecisionAccessView: each option's needs + state
 *   POST /api/access-needs/grant           → { objective_id, connector, area?, decision_id? } → { need }
 *        one click, no sign-in: adds exactly this card's bot + workspace to the
 *        owner's existing "Who can use it" lists (services/decision-access.ts)
 *   POST /api/access-needs/allow-bot-read → { objective_id, connector, area, decision_id? } → { need }
 *        obj 902662: the card's bot is Google drafts-only. One click lets THAT
 *        bot read THAT one service, read-only, in the card's workspace, for the
 *        owner's own cards (services/bot-google-read.ts). Returns the next step
 *        (connect / add_permission / grant / ready) so the UI carries straight on.
 *   POST /api/access-needs/connect         → { objective_id, connector, area?, decision_id?, return_to?, fields? }
 *        Google: the consent URL for ONLY the scopes the need asks for, coming
 *        back to `return_to` (same-origin path); another sign-in connector: its
 *        own OAuth start; a token connector: `fields` are stored like Settings
 *        does (encrypted, never echoed) → { need } | { redirect_url }
 *
 * Writes need the CARD OWNER signed in in the browser: a connection is always
 * the owner's own, never another person's, and an API key, bearer token or card
 * session cannot connect or grant anything. The need is looked up from the
 * decision's option (or the card's own Google request), never taken from the
 * body, so a click cannot ask for wider scopes than the option names.
 */
import { Router, type Response } from 'express'
import type { Objective } from '@operationkit/shared'
import { getDb } from '../db/index.js'
import { isBrowserPerson, requireAuth, type AuthRequest } from '../middleware/auth.js'
import { userHasWorkspace } from '../middleware/workspace.js'
import { asyncHandler } from '../lib/async-handler.js'
import { getDecision } from '../services/decisions.js'
import {
  cardWaitKey,
  decisionAccessView,
  getWait,
  googleScopesFor,
  allowBotReadForCard,
  grantNeedForCard,
  listAccessNeeds,
  loadObjectiveForAccess,
  needStateForCard,
  needsForCardAction,
  recordAccessWait,
  type CardAccessNeed,
} from '../services/decision-access.js'
import { kickAccessSettle } from '../services/decision-access-live.js'
import { resolveActingUserId } from '../services/session-spawn-env.js'
import { CONNECTOR_ID as GOOGLE_CONNECTOR, buildAuthUrl, getOAuthClient as getGoogleOAuthClient, safeReturnPath } from '../services/user-google-connections.js'
import { getConnector } from '../connectors/registry.js'
import { senderFromRequest } from '../lib/message-provenance.js'
import { logActivity } from '../services/activity-log.js'

const router = Router()
router.use(requireAuth)

function visible(req: AuthRequest, objective: Objective | null): objective is Objective {
  if (!objective || (objective as { deleted_at?: string | null }).deleted_at) return false
  const u = req.user!
  return u.role === 'admin' || resolveActingUserId(objective) === u.id || userHasWorkspace(u.id, objective.workspace)
}

function intOrNull(v: unknown): number | null {
  const n = Number(v)
  return Number.isInteger(n) && n > 0 ? n : null
}

/** The card + the one need the click is about, or an error already sent. */
function target(req: AuthRequest, res: Response): { objective: Objective; need: CardAccessNeed; decisionId: number | null } | null {
  if (!isBrowserPerson(req)) {
    res.status(403).json({ error: 'Connecting a service or granting access needs the card owner signed in in the browser.', code: 'not_a_person' })
    return null
  }
  const body = (req.body ?? {}) as Record<string, unknown>
  const objective = loadObjectiveForAccess(getDb(), intOrNull(body.objective_id))
  if (!visible(req, objective)) {
    res.status(404).json({ error: 'Card not found' })
    return null
  }
  if (resolveActingUserId(objective) !== req.user!.id) {
    res.status(403).json({ error: 'Only the card owner can connect their own account to this card.', code: 'not_owner' })
    return null
  }
  const decisionId = intOrNull(body.decision_id)
  const connector = typeof body.connector === 'string' ? body.connector : ''
  const area = typeof body.area === 'string' ? body.area : undefined
  const need = needsForCardAction(getDb(), objective, decisionId).find(n => n.connector === connector && (area === undefined || n.area === area))
  if (!need) {
    res.status(400).json({ error: 'This card or decision does not ask for that access.', code: 'unknown_need' })
    return null
  }
  return { objective, need, decisionId }
}

/** A click from the Needs access list / the card banner: resume the card once it is ready. */
function waitForCard(req: AuthRequest, objective: Objective, need: CardAccessNeed, decisionId: number | null): void {
  if (decisionId != null) return // the decision's own wait (recorded at choice time) covers it
  if (getWait(getDb(), cardWaitKey(objective.id))) return
  recordAccessWait(getDb(), { key: cardWaitKey(objective.id), decisionId: null, objectiveId: objective.id, userId: req.user!.id, sender: senderFromRequest(req), needs: [need] })
}

router.get('/', asyncHandler(async (req: AuthRequest, res: Response) => {
  await kickAccessSettle()
  const u = req.user!
  const workspace = typeof req.query.workspace === 'string' && req.query.workspace && req.query.workspace !== 'all'
    ? req.query.workspace
    : null
  res.setHeader('Cache-Control', 'private, no-store')
  res.json({ items: await listAccessNeeds(getDb(), { id: u.id, isAdmin: u.role === 'admin' }, { workspace }) })
}))

router.get('/decisions/:id', asyncHandler(async (req: AuthRequest, res: Response) => {
  const db = getDb()
  const decision = getDecision(db, Number(req.params.id))
  const objective = decision ? loadObjectiveForAccess(db, decision.objective_id) : null
  if (!decision || (decision.objective_id != null && !visible(req, objective))) {
    res.status(404).json({ error: 'Decision not found' })
    return
  }
  res.setHeader('Cache-Control', 'private, no-store')
  res.json(await decisionAccessView(db, decision, req.user!.id))
}))

router.post('/grant', asyncHandler(async (req: AuthRequest, res: Response) => {
  const t = target(req, res)
  if (!t) return
  const result = await grantNeedForCard(getDb(), t.objective, t.need, req.user!.id)
  if (!result.ok) {
    res.status(409).json({ error: result.error, need: result.need ?? null })
    return
  }
  waitForCard(req, t.objective, t.need, t.decisionId)
  logActivity({
    project: t.objective.project || 'operationkit',
    workspace: t.objective.workspace,
    objective_id: t.objective.id,
    event_type: 'decision',
    title: `${req.user!.username} granted ${t.need.label} to card #${t.objective.id} (${t.objective.agent_context || 'general'} in ${t.objective.workspace})`,
    metadata: { kind: 'access_granted', connector: t.need.connector, area: t.need.area ?? null, decision_id: t.decisionId },
  })
  await kickAccessSettle({ objectiveId: t.objective.id })
  res.json({ need: result.need })
}))

router.post('/allow-bot-read', asyncHandler(async (req: AuthRequest, res: Response) => {
  const t = target(req, res)
  if (!t) return
  const result = await allowBotReadForCard(getDb(), t.objective, t.need, req.user!.id)
  if (!result.ok) {
    res.status(409).json({ error: result.error, need: result.need ?? null })
    return
  }
  waitForCard(req, t.objective, t.need, t.decisionId)
  if (result.slugs.length) {
    logActivity({
      project: t.objective.project || 'operationkit',
      workspace: t.objective.workspace,
      objective_id: t.objective.id,
      event_type: 'decision',
      title: `${req.user!.username} allowed ${result.slugs.join(', ')} to read ${t.need.label} (read-only) in ${t.objective.workspace}`,
      metadata: { kind: 'bot_google_read_allowed', bots: result.slugs, area: t.need.area ?? null, decision_id: t.decisionId },
    })
  }
  await kickAccessSettle({ objectiveId: t.objective.id })
  res.json({ need: result.need })
}))

router.post('/connect', asyncHandler(async (req: AuthRequest, res: Response) => {
  const t = target(req, res)
  if (!t) return
  const userId = req.user!.id
  const returnTo = safeReturnPath(typeof req.body?.return_to === 'string' ? req.body.return_to : null)
  if (t.need.connector === GOOGLE_CONNECTOR) {
    const client = getGoogleOAuthClient()
    if (!client) {
      res.status(503).json({ error: 'This server has no Google sign-in app yet. An admin sets it up in Settings → Connectors → Google Workspace.' })
      return
    }
    waitForCard(req, t.objective, t.need, t.decisionId)
    res.json({ redirect_url: buildAuthUrl(userId, client, { scopes: googleScopesFor(t.need), returnTo }) })
    return
  }
  const def = await getConnector(t.need.connector)
  if (!def) {
    res.status(400).json({ error: `${t.need.label} is not a connector on this install.` })
    return
  }
  const avail = def.availability ? def.availability() : { ok: true as const }
  if (!avail.ok) {
    res.status(503).json({ error: avail.reason })
    return
  }
  try {
    if (def.connect.kind === 'oauth') {
      if (!def.startOAuth) throw new Error('missing startOAuth')
      const out = await def.startOAuth({ userId })
      if (!out.ok) {
        res.status(400).json({ error: out.error })
        return
      }
      waitForCard(req, t.objective, t.need, t.decisionId)
      if ('redirectUrl' in out) res.json({ redirect_url: out.redirectUrl })
      else res.json({ need: await needStateForCard(getDb(), t.objective, t.need) })
      return
    }
    if (!def.connectWithFields) throw new Error('missing connectWithFields')
    const raw = (req.body?.fields ?? {}) as Record<string, unknown>
    const fields: Record<string, string> = {}
    for (const f of def.connect.fields) fields[f.key] = typeof raw[f.key] === 'string' ? (raw[f.key] as string) : ''
    const out = await def.connectWithFields({ userId }, fields)
    if (!out.ok) {
      res.status(400).json({ error: out.error })
      return
    }
    waitForCard(req, t.objective, t.need, t.decisionId)
    await kickAccessSettle({ objectiveId: t.objective.id })
    res.json({ need: await needStateForCard(getDb(), t.objective, t.need) })
  } catch (err) {
    console.error(`[access-needs] connect ${t.need.connector} failed:`, (err as Error).message)
    res.status(500).json({ error: 'Connecting failed. Try again in a minute.' })
  }
}))

export default router
