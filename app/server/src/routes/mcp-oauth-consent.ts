/**
 * The person's half of MCP OAuth (obj 900912) — signed-in, browser only.
 *
 *   GET    /api/oauth/authorize?<authorization request>  → what the consent screen shows
 *   POST   /api/oauth/authorize  {…request, approve, scopes, workspaces} → { redirect }
 *   GET    /api/oauth/grants                              → Settings → API & MCP → Connected apps
 *   DELETE /api/oauth/grants/:id                          → revoke one
 *   GET    /api/oauth/settings                            → the on/off switch (cookie admin)
 *   PUT    /api/oauth/settings  {enabled?, redirect_uris?} → flip it / edit the callback-URL
 *                                                         allow-list (cookie admin, activity_log +
 *                                                         setting_changes)
 *
 * MCP OAuth is OFF by default. While it is off every route above except
 * /settings answers 404 (body `{error: "mcp_oauth_disabled"}`, so the SPA can
 * say so) before auth runs, and writes nothing.
 *
 * The consent screen itself is the SPA page at /oauth/authorize (the
 * `authorization_endpoint`): a hosted agent sends the person's browser there,
 * the SPA reads the query string and talks to these routes. That keeps the
 * consent decision behind the normal login (and Cloudflare Access) and lets
 * the SameSite=Strict session cookie work — it is not sent on the cross-site
 * navigation, but it is on the page's own same-origin calls.
 *
 * Only a person in the browser may decide: a cookie session, never a bearer
 * token, an agent key, an OAuth token or a card's session token — a bot must
 * not be able to approve its own access. The global CSRF guard already
 * refuses a cross-site POST that carries the cookie.
 */
import { Router, type Response, type NextFunction } from 'express'
import type { McpOAuthConsentRequest, McpOAuthSwitchView } from '@operationkit/shared'
import { DEFAULT_AGENT_SCOPES, MCP_OAUTH_DISABLED_ERROR } from '@operationkit/shared'
import { requireAuth, type AuthRequest } from '../middleware/auth.js'
import { authenticatedViaCookie } from '../lib/message-provenance.js'
import { getWorkspace } from '../services/workspaces.js'
import {
  decideAuthorization,
  grantableWorkspaces,
  issuerFor,
  listGrants,
  revokeGrantForUser,
  validateAuthorizeRequest,
  mcpOAuthEnabled,
  mcpOAuthSwitch,
  setMcpOAuthEnabled,
  allowedRedirectUris,
  normaliseAllowedRedirectUri,
  resourceFor,
  setAllowedRedirectUris,
  MAX_ALLOWED_REDIRECT_URIS,
  MCP_OAUTH_ENABLED_ENV,
  MCP_OAUTH_NO_ISSUER_HINT,
  MCP_OAUTH_REDIRECT_URIS_SETTING,
  type AuthorizeParams,
} from '../lib/mcp-oauth.js'
import { defaultWorkspaceSlug } from '../services/workspaces.js'
import { getDb } from '../db/index.js'
import { recordSettingChange } from '../lib/setting-changes.js'

/** How an admin turns it on — shown by the SPA wherever OAuth is off. */
export const MCP_OAUTH_OFF_HINT =
  'Sign-in for hosted AI apps (MCP OAuth) is turned off on this install. An admin turns it on in Settings → API & MCP → Connected apps.'

const PARAM_KEYS = ['response_type', 'client_id', 'redirect_uri', 'code_challenge', 'code_challenge_method', 'state', 'scope', 'resource'] as const

function personOnly(req: AuthRequest, res: Response, next: NextFunction): void {
  if (!req.user || req.agentKey || req.sessionFile || !authenticatedViaCookie(req)) {
    res.status(403).json({ error: 'Only a person signed in to the web app can manage connected apps' })
    return
  }
  next()
}

function paramsFrom(src: Record<string, unknown>): AuthorizeParams {
  const out: Record<string, unknown> = {}
  for (const k of PARAM_KEYS) {
    const v = src[k]
    // A repeated query param parses to an array; OAuth params must appear once.
    if (Array.isArray(v)) out[k] = null
    else if (v !== undefined) out[k] = v
  }
  return out as AuthorizeParams
}

function redirectHost(uri: string): string {
  try {
    return new URL(uri).host
  } catch {
    return uri
  }
}

function adminOnly(req: AuthRequest, res: Response, next: NextFunction): void {
  if (req.user?.role !== 'admin') {
    res.status(403).json({ error: 'Only an admin can turn MCP OAuth on or off' })
    return
  }
  next()
}

function switchView(req: AuthRequest): McpOAuthSwitchView {
  const s = mcpOAuthSwitch()
  const issuer = issuerFor(req)
  return {
    ...s,
    env_var: MCP_OAUTH_ENABLED_ENV,
    locked_by_env: s.source === 'env',
    redirect_uris: allowedRedirectUris(),
    issuer,
    mcp_url: issuer ? resourceFor(issuer) : null,
  }
}

const router = Router()

// The switch: a person signed in to the web app as an admin — never a bearer
// token, an agent key, an OAuth token or a card session. Reachable while off.
router.get('/settings', requireAuth, personOnly, adminOnly, (req: AuthRequest, res) => {
  res.json(switchView(req))
})
router.put('/settings', requireAuth, personOnly, adminOnly, (req: AuthRequest, res) => {
  const b = (req.body ?? {}) as { enabled?: unknown; redirect_uris?: unknown }
  if (b.enabled === undefined && b.redirect_uris === undefined) {
    res.status(400).json({ error: 'Send enabled (true/false) and/or redirect_uris (a list of https callback URLs)' })
    return
  }
  if (b.enabled !== undefined && typeof b.enabled !== 'boolean') {
    res.status(400).json({ error: 'enabled must be true or false' })
    return
  }
  let uris: string[] | null = null
  if (b.redirect_uris !== undefined) {
    if (!Array.isArray(b.redirect_uris) || b.redirect_uris.length > MAX_ALLOWED_REDIRECT_URIS) {
      res.status(400).json({ error: `redirect_uris must be a list of at most ${MAX_ALLOWED_REDIRECT_URIS} callback URLs` })
      return
    }
    const bad = b.redirect_uris.filter(h => !normaliseAllowedRedirectUri(h))
    if (bad.length > 0) {
      res.status(400).json({ error: `Not a full https callback URL (no port, login, fragment or wildcard): ${bad.map(String).slice(0, 5).join(', ')}` })
      return
    }
    uris = b.redirect_uris as string[]
  }
  if (b.enabled !== undefined && mcpOAuthSwitch().source === 'env') {
    res.status(409).json({ error: `Pinned by the ${MCP_OAUTH_ENABLED_ENV} environment variable; change it there`, ...switchView(req) })
    return
  }
  if (b.enabled === true && !issuerFor(req)) {
    res.status(409).json({ error: 'no_public_url', error_description: MCP_OAUTH_NO_ISSUER_HINT, ...switchView(req) })
    return
  }
  if (uris) {
    const before = JSON.stringify(allowedRedirectUris())
    const after = JSON.stringify(setAllowedRedirectUris(uris))
    recordSettingChange(getDb(), {
      key: MCP_OAUTH_REDIRECT_URIS_SETTING, oldValue: before, newValue: after,
      actor: `user:${req.user!.id}`, actorUserId: req.user!.id, via: 'PUT /api/oauth/settings',
    })
  }
  if (typeof b.enabled === 'boolean') {
    setMcpOAuthEnabled(b.enabled, { id: req.user!.id, username: req.user!.username }, defaultWorkspaceSlug())
  }
  res.json(switchView(req))
})

// Everything else 404s while the switch is off — before auth, with no writes.
router.use((_req, res, next) => {
  if (mcpOAuthEnabled()) return next()
  res.status(404).json({ error: MCP_OAUTH_DISABLED_ERROR, error_description: MCP_OAUTH_OFF_HINT })
})
router.use(requireAuth, personOnly)
// No public URL = no trustworthy issuer: never mint a code for a Host-derived one.
router.use(['/authorize'], (req, res, next) => {
  const issuer = issuerFor(req)
  if (!issuer) {
    res.status(503).json({ error: 'temporarily_unavailable', error_description: MCP_OAUTH_NO_ISSUER_HINT })
    return
  }
  res.locals.issuer = issuer
  next()
})

router.get('/authorize', (req: AuthRequest, res) => {
  const issuer = res.locals.issuer as string
  const v = validateAuthorizeRequest(paramsFrom(req.query as Record<string, unknown>), issuer)
  if (!v.ok) {
    res.status(400).json({ error: v.error, error_description: v.error_description, ...(v.fatal ? {} : { redirect: v.redirect }) })
    return
  }
  const r = v.request
  const workspaces = grantableWorkspaces(req.user!).map(slug => ({ slug, name: getWorkspace(slug)?.name || slug }))
  const body: McpOAuthConsentRequest = {
    client: {
      client_id: r.client.client_id,
      client_name: r.client.client_name,
      client_uri: r.client.client_uri,
      logo_uri: r.client.logo_uri,
      redirect_host: redirectHost(r.redirectUri),
    },
    requested_scopes: r.scopes,
    default_scopes: r.scopes.filter(s => DEFAULT_AGENT_SCOPES.includes(s)),
    workspaces,
    resource: r.resource,
    user: { username: req.user!.username },
  }
  res.json(body)
})

router.post('/authorize', (req: AuthRequest, res) => {
  const issuer = res.locals.issuer as string
  const b = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>
  const v = validateAuthorizeRequest(paramsFrom(b), issuer)
  if (!v.ok) {
    res.status(400).json({ error: v.error, error_description: v.error_description, ...(v.fatal ? {} : { redirect: v.redirect }) })
    return
  }
  const r = decideAuthorization(req.user!, v.request, issuer, {
    approve: b.approve === true,
    scopes: b.scopes,
    workspaces: b.workspaces,
  })
  if (!r.ok) {
    res.status(r.status).json({ error: r.error })
    return
  }
  res.json({ redirect: r.redirect })
})

router.get('/grants', (req: AuthRequest, res) => {
  res.json({ grants: listGrants(req.user!.id) })
})

router.delete('/grants/:id', (req: AuthRequest, res) => {
  const id = Number(req.params.id)
  if (!Number.isInteger(id) || id <= 0 || !revokeGrantForUser(req.user!.id, id)) {
    res.status(404).json({ error: 'Connected app not found' })
    return
  }
  res.json({ ok: true })
})

export default router
