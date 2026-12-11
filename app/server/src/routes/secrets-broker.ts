/**
 * /api/secrets-broker — secrets usable by bots, never shown (obj 715532).
 *
 *   GET  /list   names, descriptions, scope, allowed hosts. Never values.
 *   POST /http   proxy one HTTPS call with {{secret:NAME}} placeholders injected
 *                server-side; the response comes back redacted.
 *
 * Deliberately NOT under /api/secrets (the admin CRUD store), /api/internal or
 * /api/admin. Same Bearer key / cookie auth as the rest of the Agent API.
 * Workspace keys see and use only secrets tagged for their workspaces; an admin
 * key sees every name. No response, error or log line from this router carries
 * a secret value — see services/secrets-broker.ts.
 *
 * Named agent keys (cc_live_, the key an MCP-connected bot holds) reach this
 * router only with the `secrets:use` scope (obj 900749, agent-key-guard), and
 * are never admin callers here — see callerForAgentKey.
 */
import { Router, type Response } from 'express'
import { requireAuth, type AuthRequest } from '../middleware/auth.js'
import { getUserWorkspaces, userHasWorkspace } from '../middleware/workspace.js'
import { getDb } from '../db/index.js'
import { isApiKey } from '../lib/api-keys.js'
import { rateLimit } from '../services/file-access.js'
import { callerForAgentKey, executeHttp, listForCaller, recordBrokerUse, type BrokerUseIdentity, type Caller } from '../services/secrets-broker.js'
import { sessionBrokerKeyFilter } from '../services/bot-session-scope.js'
import {
  SESSION_SECRET_ACCESS_FLAG,
  sessionTokenFromHeaders,
  verifySessionToken,
} from '../lib/session-trust.js'
import { readFlag } from '../lib/settings.js'
import { SECRETS_BROKER_LOCATION, SECRETS_BROKER_ON_BUTTON } from '@operationkit/shared'
import { sessionTokenRequestRefusal, sessionUserRefusal } from '../lib/session-token-guard.js'

const router = Router()

/** obj 718944: set when the caller is a worker using its CC_SESSION_TOKEN. */
interface BrokerRequest extends AuthRequest {
  sessionScope?: { objectiveId: number; workspace: string; actingUserId: number | null }
}

// A worker session has no agent key. With settings.session_secret_access on it
// presents its spawn-minted, objective-scoped CC_SESSION_TOKEN instead, and is
// treated as a NON-admin caller limited to its card's workspace — exactly the
// names the prompt listed for it, never another workspace's.
//
// Audit F4 (obj 902468): the token is accepted only on-box, never from a
// read-only (reviewer) session, and the scope comes from the LIVE card row and
// the LIVE acting user — not the claims, which can be days old: a card moved
// to another workspace, a deleted card, a deleted user or a user who left the
// workspace no longer reaches its secrets.
router.use((req: BrokerRequest, res, next) => {
  const token = sessionTokenFromHeaders(req.headers)
  if (!token) return requireAuth(req, res, next)
  // obj 902603: with the switch off every session token is refused, and the
  // old body ("Invalid or expired session token") sent people chasing a token
  // problem. Say what is actually wrong and where to fix it. The flag-on path
  // (a genuinely bad or expired token) is unchanged.
  if (!readFlag(getDb, SESSION_SECRET_ACCESS_FLAG)) {
    res.status(401).json({
      error: `The secrets broker is off on this install (session_secret_access), so cards cannot use bot access. An admin turns it on at ${SECRETS_BROKER_LOCATION} ("${SECRETS_BROKER_ON_BUTTON}").`,
      code: 'broker_disabled',
    })
    return
  }
  const claims = verifySessionToken(token)
  if (!claims) {
    res.status(401).json({ error: 'Invalid or expired session token' })
    return
  }
  const refusal = sessionTokenRequestRefusal(req, claims, { write: true })
  if (refusal) {
    res.status(refusal.status).json({ error: refusal.error, code: refusal.code })
    return
  }
  const db = getDb()
  const card = db.prepare('SELECT workspace FROM objectives WHERE id = ? AND deleted_at IS NULL').get(claims.objectiveId) as
    | { workspace: string | null }
    | undefined
  const workspace = (card?.workspace || '').trim()
  if (!card || !workspace) {
    res.status(401).json({ error: 'Session token references a card that no longer exists or has no workspace', code: 'bad_session_token' })
    return
  }
  const revoked = sessionUserRefusal(db, claims)
  if (revoked) {
    res.status(revoked.status).json({ error: revoked.error, code: revoked.code })
    return
  }
  const user = claims.actingUserId != null
    ? (db.prepare('SELECT id, username, role, created_at FROM users WHERE id = ?').get(claims.actingUserId) as AuthRequest['user'])
    : undefined
  if (user && user.role !== 'admin' && !userHasWorkspace(user.id, workspace)) {
    res.status(403).json({ error: `No access to workspace '${workspace}'`, code: 'workspace_forbidden' })
    return
  }
  req.user = user ?? { id: claims.actingUserId ?? 0, username: `session:${claims.objectiveId}`, role: 'member', created_at: '' }
  req.sessionScope = { objectiveId: claims.objectiveId, workspace, actingUserId: claims.actingUserId }
  next()
})

const USE_RATE = () => Number(process.env.CC_SECRETS_BROKER_RATE_PER_MIN) || 30
const LIST_RATE = () => Number(process.env.CC_SECRETS_BROKER_LIST_RATE_PER_MIN) || 60

function limited(req: AuthRequest, res: Response, bucket: string, limit: number): boolean {
  const retry = rateLimit(`${bucket}:${req.user!.id}`, limit)
  if (retry === null) return false
  res.setHeader('Retry-After', String(retry))
  res.status(429).json({ error: 'Rate limit exceeded', retry_after: retry })
  return true
}

function callerOf(req: BrokerRequest): Caller {
  if (req.sessionScope) {
    const keyFilter = sessionBrokerKeyFilter(req.sessionScope.objectiveId)
    return { userId: req.user!.id, isAdmin: false, workspaces: [req.sessionScope.workspace], ...(keyFilter ? { keyFilter } : {}) }
  }
  if (req.agentKey) {
    return callerForAgentKey(req.user!, req.agentKey.workspaces, getUserWorkspaces(req.user!.id).map(w => w.workspace))
  }
  const isAdmin = req.user!.role === 'admin'
  return {
    userId: req.user!.id,
    isAdmin,
    workspaces: isAdmin ? [] : getUserWorkspaces(req.user!.id).map(w => w.workspace),
  }
}

function keyIdentity(req: BrokerRequest): BrokerUseIdentity {
  const username = req.user!.username
  if (req.sessionScope) return { auth: 'session', key_last4: `obj:${req.sessionScope.objectiveId}`, username }
  const header = req.headers.authorization
  const bearer = header?.startsWith('Bearer ') ? header.slice(7).trim() : ''
  // An MCP tool re-issues here with the bot's own key; the label names the bot.
  if (req.agentKey) return { auth: req.headers['x-cc-client'] === 'mcp' ? 'mcp' : 'agent_key', key_last4: `${req.agentKey.label}…${bearer.slice(-4)}`, username }
  return isApiKey(bearer) ? { auth: 'api_key', key_last4: bearer.slice(-4), username } : { auth: 'session', key_last4: null, username }
}

// GET /api/secrets-broker/list?workspace=
router.get('/list', (req: BrokerRequest, res) => {
  if (limited(req, res, 'broker-list', LIST_RATE())) return
  const caller = callerOf(req)
  const ws = typeof req.query.workspace === 'string' && req.query.workspace.trim() ? req.query.workspace.trim() : undefined
  if (ws && req.sessionScope && ws !== req.sessionScope.workspace) {
    res.status(403).json({ error: `Session token is scoped to workspace '${req.sessionScope.workspace}'` })
    return
  }
  // caller.workspaces is the membership list (or, for an agent key, its narrowed allowlist).
  if (ws && !caller.isAdmin && !req.sessionScope && !caller.workspaces.includes(ws)) {
    res.status(403).json({ error: `No access to workspace '${ws}'` })
    return
  }
  res.setHeader('Cache-Control', 'private, no-store')
  res.json({ secrets: listForCaller(caller, { workspace: ws }) })
})

// POST /api/secrets-broker/http  { method, url, headers?, body?, workspace? }
router.post('/http', async (req: BrokerRequest, res) => {
  if (limited(req, res, 'broker-use', USE_RATE())) return
  const caller = callerOf(req)
  let outcome
  try {
    outcome = await executeHttp(req.body ?? {}, caller)
  } catch (err) {
    // Never echo err.message: an unexpected throw could carry request material.
    console.error('[secrets-broker] internal error', err instanceof Error ? err.name : 'unknown')
    res.status(500).json({ error: 'broker internal error' })
    return
  }
  recordBrokerUse(outcome, caller, keyIdentity(req))
  res.setHeader('Cache-Control', 'private, no-store')
  res.status(outcome.httpStatus).json(outcome.body)
})

export default router
