/**
 * Public OAuth 2.1 endpoints for the MCP server (obj 900912).
 *
 *   GET  /.well-known/oauth-protected-resource[/api/mcp]   RFC 9728
 *   GET  /.well-known/oauth-authorization-server           RFC 8414
 *   POST /oauth/register                                   RFC 7591 (DCR)
 *   POST /oauth/token                                      code + PKCE, refresh (rotating)
 *   POST /oauth/revoke                                     RFC 7009
 *
 * No login on any of these — a hosted agent calls them server-to-server — so
 * they are mounted BEFORE the cookie/CSRF stack with their own permissive CORS
 * (no credentials) and their own small rate limit. The person-facing half
 * (the consent screen at /oauth/authorize and Connected apps) is
 * routes/mcp-oauth-consent.ts, behind the normal login.
 *
 * Cloudflare Access: these paths (and /api/mcp) must bypass Access for hosted
 * clients; /oauth/authorize must NOT. See docs/wiki/MCP-OAuth.md.
 *
 * Nothing here logs a request body, a token, a code or a client secret.
 *
 * OFF by default: while `mcp_oauth_enabled` is off (lib/mcp-oauth.ts) every
 * route here is a plain 404 that runs before CORS, rate limiting and body
 * parsing, so it reads one settings row and writes nothing.
 */
import express, { Router, type Request, type Response, type NextFunction } from 'express'
import cors from 'cors'
import {
  AUTH_SERVER_METADATA_PATH,
  MCP_RESOURCE_PATH,
  PROTECTED_RESOURCE_METADATA_PATH,
  authenticateClient,
  authorizationServerMetadata,
  exchangeAuthorizationCode,
  exchangeRefreshToken,
  issuerFor,
  MCP_OAUTH_NO_ISSUER_HINT,
  mcpOAuthEnabled,
  protectedResourceMetadata,
  registerClient,
  revokeToken,
} from '../lib/mcp-oauth.js'
import { createApiRateLimiter, ipRateLimitKey } from '../middleware/api-rate-limit.js'

/** Per-minute budgets. Registration is the abuse-prone one. */
export const REGISTER_LIMIT_PER_MIN = 20
export const TOKEN_LIMIT_PER_MIN = 120

function noStore(_req: Request, res: Response, next: NextFunction): void {
  res.set('Cache-Control', 'no-store')
  res.set('Pragma', 'no-cache')
  next()
}

/** 404 while MCP OAuth is switched off — indistinguishable from a route that does not exist. */
function onlyWhenEnabled(_req: Request, res: Response, next: NextFunction): void {
  if (mcpOAuthEnabled()) return next()
  res.status(404).json({ error: 'not_found' })
}

/**
 * 503 when the install has no public URL: the issuer, the resource and the
 * audience must never come from a client-supplied Host header (obj 902610).
 * The issuer is stashed on res.locals for the handler.
 */
function needIssuer(req: Request, res: Response, next: NextFunction): void {
  const issuer = issuerFor(req)
  if (!issuer) {
    res.status(503).json({ error: 'temporarily_unavailable', error_description: MCP_OAUTH_NO_ISSUER_HINT })
    return
  }
  res.locals.issuer = issuer
  next()
}

function oauthError(res: Response, status: number, error: string, error_description: string): void {
  res.status(status).json({ error, error_description })
}

export function createMcpOAuthRouter(opts: {
  registerLimitPerMin?: number
  tokenLimitPerMin?: number
  /** Tests only: override the per-IP / install-wide caps on unapproved registrations. */
  maxPendingPerIp?: number
  maxPending?: number
} = {}): Router {
  const router = Router()
  // Any origin may read metadata and call the token endpoint (browser-based
  // MCP clients like the inspector), but never with cookies.
  const open = cors({ origin: '*', credentials: false, methods: ['GET', 'POST', 'OPTIONS'], allowedHeaders: ['Authorization', 'Content-Type', 'MCP-Protocol-Version'] })
  const body = [express.urlencoded({ extended: false, limit: '64kb' }), express.json({ limit: '64kb' })]
  // Budgeted by client IP (req.ip honours the trust-proxy hop allowlist). NOT by
  // the Authorization header, which these endpoints ignore — keying on it would
  // let a caller mint a fresh bucket per request with a random header.
  const byIp = ipRateLimitKey
  const registerLimit = createApiRateLimiter({ limitPerMinute: opts.registerLimitPerMin ?? REGISTER_LIMIT_PER_MIN, exempt: () => false, key: byIp })
  const tokenLimit = createApiRateLimiter({ limitPerMinute: opts.tokenLimitPerMin ?? TOKEN_LIMIT_PER_MIN, exempt: () => false, key: byIp })

  const prm = (_req: Request, res: Response) => {
    res.set('Cache-Control', 'public, max-age=300')
    res.json(protectedResourceMetadata(res.locals.issuer as string))
  }
  router.options([PROTECTED_RESOURCE_METADATA_PATH, `${PROTECTED_RESOURCE_METADATA_PATH}${MCP_RESOURCE_PATH}`, AUTH_SERVER_METADATA_PATH], onlyWhenEnabled, open)
  router.get(PROTECTED_RESOURCE_METADATA_PATH, onlyWhenEnabled, open, needIssuer, prm)
  router.get(`${PROTECTED_RESOURCE_METADATA_PATH}${MCP_RESOURCE_PATH}`, onlyWhenEnabled, open, needIssuer, prm)
  router.get(AUTH_SERVER_METADATA_PATH, onlyWhenEnabled, open, needIssuer, (_req, res) => {
    res.set('Cache-Control', 'public, max-age=300')
    res.json(authorizationServerMetadata(res.locals.issuer as string))
  })

  router.options(['/oauth/register', '/oauth/token', '/oauth/revoke'], onlyWhenEnabled, open)

  router.post('/oauth/register', onlyWhenEnabled, open, needIssuer, registerLimit, noStore, ...body, (req, res) => {
    const meta = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? (req.body as Record<string, unknown>) : null
    if (!meta) return oauthError(res, 400, 'invalid_client_metadata', 'expected a JSON object')
    const r = registerClient(meta, { ipKey: byIp(req), maxPendingPerIp: opts.maxPendingPerIp, maxPending: opts.maxPending })
    if (!r.ok) return oauthError(res, r.error === 'too_many_pending' ? 429 : 400, r.error, r.error_description)
    res.status(201).json(r.body)
  })

  router.post('/oauth/token', onlyWhenEnabled, open, needIssuer, tokenLimit, noStore, ...body, (req, res) => {
    const params = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>
    const auth = authenticateClient(req.headers.authorization, params)
    if (!auth.ok) {
      if (auth.status === 401 && /^basic\s/i.test(req.headers.authorization || '')) res.set('WWW-Authenticate', 'Basic realm="command-center"')
      return oauthError(res, auth.status, auth.error, auth.error_description)
    }
    const grantType = params.grant_type
    const issuer = res.locals.issuer as string
    const r = grantType === 'authorization_code'
      ? exchangeAuthorizationCode(auth.client, params, issuer)
      : grantType === 'refresh_token'
        ? exchangeRefreshToken(auth.client, params)
        : { ok: false as const, status: 400, error: 'unsupported_grant_type', error_description: 'grant_type must be authorization_code or refresh_token' }
    if (!r.ok) return oauthError(res, r.status, r.error, r.error_description)
    res.json(r.body)
  })

  router.post('/oauth/revoke', onlyWhenEnabled, open, needIssuer, tokenLimit, noStore, ...body, (req, res) => {
    const params = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>
    const auth = authenticateClient(req.headers.authorization, params)
    if (!auth.ok) return oauthError(res, auth.status, auth.error, auth.error_description)
    revokeToken(auth.client, params.token)
    res.status(200).json({})
  })

  return router
}
