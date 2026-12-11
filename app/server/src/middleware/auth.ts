import type { Request, Response, NextFunction, RequestHandler } from 'express'
import jwt from 'jsonwebtoken'
import type { User } from '@operationkit/shared'
import { isApiKey, userFromApiKey } from '../lib/api-keys.js'
import { resolveAgentKey, touchAgentKey, type AgentKeyPrincipal } from '../lib/agent-keys.js'
import { cfAccessIdentifies } from '../lib/cf-access-identity.js'
import { getDb } from '../db/index.js'
import { sessionKbAccessEnabled } from '../lib/session-trust.js'
import { isBrowserPerson, isBrowserAdmin } from '../lib/message-provenance.js'
import {
  cardBrowserRequestVerdict,
  isCardBrowserSessionToken,
  resolveCardBrowserSession,
  type CardBrowserPrincipal,
} from '../lib/card-browser-session.js'
import type {} from './session-file-access.js'
import { isOAuthAccessToken, oauthAudienceAllows, resolveOAuthAccessToken } from '../lib/mcp-oauth.js'

const TOKEN_EXPIRY = '7d'
const MIN_SECRET_LEN = 16
const PLACEHOLDERS = new Set([
  'command-center-dev-secret-change-in-prod',
  'change-me-to-a-random-string',
  'change-me',
  'dev-secret',
])

/**
 * Session-signing secret. Never a git-committed fallback — a known default is
 * how self-hosted apps get their cookies forged. Tests set JWT_SECRET in
 * vitest.setup.ts; production compose maps CC_JWT_SECRET → JWT_SECRET.
 */
export function getJwtSecret(): string {
  const secret = process.env.JWT_SECRET
  if (!secret || secret.length < MIN_SECRET_LEN) {
    throw new Error(
      'JWT_SECRET is required (min 16 characters). Generate with: openssl rand -base64 48'
    )
  }
  return secret
}

/** Fail boot if the secret is missing, short, or a known placeholder. */
export function assertJwtSecret(): void {
  const secret = process.env.JWT_SECRET
  if (!secret || secret.length < MIN_SECRET_LEN || PLACEHOLDERS.has(secret)) {
    throw new Error(
      'JWT_SECRET is required in production (min 16 characters, not a placeholder). ' +
        'Generate with: openssl rand -base64 48 — then set CC_JWT_SECRET for compose.'
    )
  }
}

export interface AuthRequest extends Request {
  user?: User
  /** Set when the request authenticated with a named agent API key (obj 714090). */
  agentKey?: AgentKeyPrincipal
  /** How the caller authenticated. Absent before requireAuth / the agent-key guard ran. */
  authVia?: 'session' | 'legacy_api_key' | 'agent_api_key' | 'session_token' | 'card_browser'
  /** Set only for a card browser session (`ccb_…`, obj 901106). */
  cardBrowser?: CardBrowserPrincipal
  /**
   * This request is backed by a verified Cloudflare Access identity — either the
   * cookie was minted from one (`cfa`, obj 720332), or the request itself still
   * carries a valid Access assertion for this user (obj 900108). Either way the
   * person was verified by Cloudflare and is never asked for a password.
   */
  viaCfAccess?: boolean
}

export function generateToken(user: User, opts: { viaCfAccess?: boolean } = {}): string {
  // `pwc` (obj 719935): the holder signed in with a one-time setup password and
  // may only reach PASSWORD_CHANGE_ALLOWED until they pick a real one.
  // `cfa` (obj 720332): minted from a verified Cloudflare Access identity — the
  // holder never typed the setup password, so it is never a `pwc` session.
  const claims = opts.viaCfAccess
    ? { id: user.id, username: user.username, role: user.role, cfa: 1 }
    : { id: user.id, username: user.username, role: user.role, ...(user.must_change_password ? { pwc: 1 } : {}) }
  return jwt.sign(claims, getJwtSecret(), {
    expiresIn: TOKEN_EXPIRY,
  })
}

export function verifyToken(token: string): (User & { via_cf_access?: true }) | null {
  try {
    const payload = jwt.verify(token, getJwtSecret()) as User & { iat: number; exp: number; pwc?: number; cfa?: number }
    return {
      id: payload.id, username: payload.username, role: payload.role, created_at: '',
      ...(payload.pwc ? { must_change_password: true } : {}),
      ...(payload.cfa ? { via_cf_access: true as const } : {}),
    }
  } catch {
    return null
  }
}

/*
 * Forced password change (obj 719935) — why a JWT claim and not a per-request
 * DB lookup:
 *
 * A user holding a one-time setup password is minted a token carrying `pwc: 1`
 * at login. `requireAuth` restricts any `pwc` token to PASSWORD_CHANGE_ALLOWED,
 * so the 99.9% path (normal users, normal tokens) pays nothing extra. Only a
 * `pwc` token — rare, lives for minutes during first sign-in — costs one PK
 * lookup, and that lookup makes it fail CLOSED: once the password is changed
 * (flag cleared) or the setup window has expired, the stale `pwc` token is a 401,
 * not an unrestricted session. /change-password re-issues a fresh cookie without
 * the claim. So a leaked setup password cannot outlive its replacement.
 *
 * API keys (legacy + agent) are DB-backed already, so they check the column
 * directly — a must-change user can never authenticate through a key.
 *
 * Residual: a token minted BEFORE an operator re-arms must_change_password on an
 * existing account (set-admin-password --setup) carries no claim and stays valid
 * until it expires. That holder already proved the previous password; rotate
 * JWT_SECRET if that must be cut off immediately.
 */

interface PasswordState { must_change_password: number; password_setup_expires_at: string | null }

function readPasswordState(userId: number): PasswordState | undefined {
  return getDb()
    .prepare('SELECT must_change_password, password_setup_expires_at FROM users WHERE id = ?')
    .get(userId) as PasswordState | undefined
}

/** True when the stored setup password's window has closed. */
export function isSetupExpired(expiresAt: string | null | undefined, now = Date.now()): boolean {
  if (!expiresAt) return false
  const t = Date.parse(expiresAt)
  return Number.isFinite(t) && t <= now
}

/** DB truth for API-key callers (no JWT claim to read). */
export function userMustChangePassword(userId: number): boolean {
  const row = readPasswordState(userId)
  return !!row && Number(row.must_change_password) > 0
}

/** The only routes a `pwc` session may call. Everything else is 403. */
export const PASSWORD_CHANGE_ALLOWED = new Set(['/api/auth/me', '/api/auth/change-password', '/api/auth/logout'])

export function isPasswordChangeBlocked(user: User, originalUrl: string): boolean {
  if (!user.must_change_password) return false
  const pathOnly = originalUrl.split('?')[0].replace(/\/+$/, '')
  return !PASSWORD_CHANGE_ALLOWED.has(pathOnly)
}

export function extractToken(req: AuthRequest): string | undefined {
  const cookieToken = req.cookies?.token
  if (cookieToken) return cookieToken
  const header = req.headers.authorization
  if (header?.startsWith('Bearer ')) return header.slice(7).trim()
  return undefined
}

export async function requireAuth(req: AuthRequest, res: Response, next: NextFunction): Promise<void> {
  const token = extractToken(req)
  if (!token) {
    res.status(401).json({ error: 'Authentication required' })
    return
  }

  // obj 901106: a card browser session (`ccb_…`), minted by POST
  // /api/card-browser/session for ONE running card. Read-only, de-escalated to
  // `member` under a SYNTHETIC user id that holds no membership (the acting
  // user is kept for audit only), limited to the CARD_BROWSER_GET_ROUTES
  // allowlist, pinned to the card's ONE workspace, and re-checked against the
  // live card each request.
  if (isCardBrowserSessionToken(token)) {
    const r = resolveCardBrowserSession(getDb(), token)
    if (!r.ok) {
      res.status(r.status).json({ error: r.error, code: r.code })
      return
    }
    // obj 901145: the install's session KB switch covers card browsers too.
    const verdict = cardBrowserRequestVerdict(req.method, req.originalUrl || req.url, { kbAccess: sessionKbAccessEnabled(getDb()) })
    if (!verdict.ok) {
      res.status(403).json({ error: verdict.error, code: verdict.code })
      return
    }
    req.user = r.principal.user
    // obj 901525: a card browser session is GET-only by construction
    // (CARD_BROWSER_GET_ROUTES) — read-only here too, for the same reason.
    req.sessionFile = { objectiveId: r.principal.objectiveId, workspace: r.principal.workspace, readOnly: true }
    req.cardBrowser = r.principal
    req.authVia = 'card_browser'
    next()
    return
  }

  // OAuth 2.1 access token for /api/mcp (obj 900912). It becomes the same
  // agent principal a named key is — scopes + an explicit workspace list — so
  // every downstream check (agentKeyGuard, requireAdmin, the routes) treats it
  // exactly like a key. Valid only at the MCP resource and its own forwards.
  // While MCP OAuth is switched off (the default) resolveOAuthAccessToken
  // answers 'disabled' without reading the token tables, so every cc_oat_
  // token is the same 401 an unknown token gets on main.
  if (isOAuthAccessToken(token)) {
    const oauth = resolveOAuthAccessToken(token)
    if (oauth.status !== 'ok') {
      res.status(401).json({ error: 'Invalid or expired token' })
      return
    }
    if (!oauthAudienceAllows(req)) {
      res.status(401).json({ error: 'This OAuth token is only valid for the MCP endpoint (/api/mcp)' })
      return
    }
    if (userMustChangePassword(oauth.user.id) && !(await cfAccessIdentifies(req.headers, oauth.user.id))) {
      res.status(403).json({ error: 'Password change required', code: 'password_change_required' })
      return
    }
    req.user = oauth.user
    req.agentKey = oauth.key
    req.authVia = 'agent_api_key'
    next()
    return
  }

  if (isApiKey(token)) {
    // Legacy single per-user key first — unchanged, full access (Operator's live
    // Grok Bots use it). Then the named/scoped agent keys (obj 714090).
    const apiUser = userFromApiKey(token)
    if (apiUser) {
      // obj 900108: a person Cloudflare Access verified never typed a password,
      // so a `must_change_password` row they can never clear must not lock their
      // keys out. With no verified assertion this is exactly the old 403.
      if (userMustChangePassword(apiUser.id) && !(await cfAccessIdentifies(req.headers, apiUser.id))) {
        res.status(403).json({ error: 'Password change required', code: 'password_change_required' })
        return
      }
      req.user = apiUser
      req.authVia = 'legacy_api_key'
      next()
      return
    }
    const agent = resolveAgentKey(token)
    if (agent.status === 'revoked') {
      res.status(401).json({ error: 'API key revoked' })
      return
    }
    if (agent.status !== 'ok') {
      res.status(401).json({ error: 'Invalid or expired token' })
      return
    }
    if (userMustChangePassword(agent.user.id) && !(await cfAccessIdentifies(req.headers, agent.user.id))) {
      res.status(403).json({ error: 'Password change required', code: 'password_change_required' })
      return
    }
    req.user = agent.user
    req.agentKey = agent.key
    req.authVia = 'agent_api_key'
    touchAgentKey(agent.key.id)
    next()
    return
  }

  const user = verifyToken(token)
  if (!user) {
    res.status(401).json({ error: 'Invalid or expired token' })
    return
  }

  // obj 900108: a stale `pwc` cookie — minted when the person last used the
  // one-time setup password — must not gate someone Cloudflare Access has
  // verified on THIS request. Checked before the fail-closed branch, because a
  // cleared flag would otherwise 401 them out of a session they never asked for.
  let viaCfAccess = !!user.via_cf_access
  if (user.must_change_password && !viaCfAccess && (await cfAccessIdentifies(req.headers, user.id))) {
    viaCfAccess = true
    delete (user as { must_change_password?: boolean }).must_change_password
  }

  if (user.must_change_password) {
    // Fail closed on a stale setup-password token (see the comment above).
    const state = readPasswordState(user.id)
    if (!state || Number(state.must_change_password) === 0 || isSetupExpired(state.password_setup_expires_at)) {
      res.clearCookie('token', { path: '/' })
      res.status(401).json({ error: 'Session expired. Please sign in again.' })
      return
    }
    if (isPasswordChangeBlocked(user, req.originalUrl || req.url)) {
      res.status(403).json({ error: 'Password change required', code: 'password_change_required' })
      return
    }
  }

  const { via_cf_access: _cfaClaim, ...sessionUser } = user
  req.user = sessionUser
  req.authVia = 'session'
  if (viaCfAccess) req.viaCfAccess = true
  next()
}

export { isBrowserPerson, isBrowserAdmin }

export interface BrowserGuardOptions {
  error?: string
  code?: string
}

/** Express middleware: requires a human signed in via the browser session cookie. */
export function requireBrowserPerson(req: AuthRequest, res: Response, next: NextFunction): void
export function requireBrowserPerson(opts: BrowserGuardOptions): RequestHandler
export function requireBrowserPerson(
  reqOrOpts: AuthRequest | BrowserGuardOptions,
  res?: Response,
  next?: NextFunction,
): void | RequestHandler {
  if (res && next) {
    if (isBrowserPerson(reqOrOpts as AuthRequest)) { next(); return }
    res.status(403).json({
      error: 'Only a person signed in to the app in the browser can do this.',
      code: 'browser_person_only',
    })
    return
  }
  const opts = reqOrOpts as BrowserGuardOptions
  return (req: AuthRequest, r: Response, n: NextFunction) => {
    if (isBrowserPerson(req)) { n(); return }
    const body: Record<string, string> = {
      error: opts.error ?? 'Only a person signed in to the app in the browser can do this.',
    }
    if (opts.code) body.code = opts.code
    r.status(403).json(body)
  }
}

/** Express middleware: requires an admin signed in via the browser session cookie. */
export function requireBrowserAdmin(req: AuthRequest, res: Response, next: NextFunction): void
export function requireBrowserAdmin(opts: BrowserGuardOptions): RequestHandler
export function requireBrowserAdmin(
  reqOrOpts: AuthRequest | BrowserGuardOptions,
  res?: Response,
  next?: NextFunction,
): void | RequestHandler {
  if (res && next) {
    if (isBrowserAdmin(reqOrOpts as AuthRequest)) { next(); return }
    res.status(403).json({
      error: 'Only an admin signed in to the app in the browser can do this.',
      code: 'admin_browser_only',
    })
    return
  }
  const opts = reqOrOpts as BrowserGuardOptions
  return (req: AuthRequest, r: Response, n: NextFunction) => {
    if (isBrowserAdmin(req)) { n(); return }
    const body: Record<string, string> = {
      error: opts.error ?? 'Only an admin signed in to the app in the browser can do this.',
    }
    if (opts.code) body.code = opts.code
    r.status(403).json(body)
  }
}

export function requireAdmin(req: AuthRequest, res: Response, next: NextFunction): void {
  // Defense in depth (obj 714090): an admin's scoped agent key never inherits
  // admin powers, even if a route slipped past the agent-key guard.
  if (req.agentKey) {
    res.status(403).json({ error: 'Agent keys cannot call admin endpoints', missing_scope: null })
    return
  }
  // Same defense for a card session's CC_SESSION_TOKEN (obj 900204) and card
  // browser sessions: a card must never reach an admin endpoint.
  if (req.sessionFile || req.cardBrowser) {
    res.status(403).json({ error: 'Session tokens cannot call admin endpoints', missing_scope: null })
    return
  }
  if (req.user?.role !== 'admin') {
    res.status(403).json({ error: 'Admin access required' })
    return
  }
  next()
}
