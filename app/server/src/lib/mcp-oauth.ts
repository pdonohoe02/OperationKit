/**
 * OAuth 2.1 authorization server for OUR MCP endpoint (obj 900912).
 *
 * Hosted agents (Claude.ai, ChatGPT, …) cannot paste a `cc_live_` key: they
 * discover the server, register themselves (RFC 7591), send the person to a
 * consent screen (authorization code + PKCE S256), and call /api/mcp with a
 * short-lived access token. This module is the whole server-side model; the
 * HTTP surfaces are routes/mcp-oauth.ts (public, unauthenticated) and
 * routes/mcp-oauth-consent.ts (the signed-in person).
 *
 * ── The one design rule ────────────────────────────────────────────────────
 * An access token resolves to the SAME principal an agent key does
 * (`AgentKeyPrincipal`: scopes + an explicit workspace allowlist), with
 * `authVia = 'agent_api_key'`. So every MCP tool call — which /api/mcp replays
 * against the REST route over loopback — passes through `agentKeyGuard` and the
 * route's own checks exactly like a named key, and every board mutation lands
 * in `objective_audit`. Nothing here re-implements a permission check.
 *
 * A token can never exceed its person: the workspace list is re-intersected
 * with the person's CURRENT memberships on every request (an admin: every live
 * workspace), the scopes are a subset of AGENT_SCOPES, `requireAdmin` refuses
 * any agent principal, and the REST route still checks the person's own rights.
 *
 * ── Audience ──────────────────────────────────────────────────────────────
 * Tokens are issued for the MCP resource (`<issuer>/api/mcp`, RFC 8707) and are
 * accepted only there — plus on the loopback calls /api/mcp itself makes, which
 * carry a per-process nonce (`MCP_FORWARD_HEADER`) nobody outside this process
 * can know. Presenting an OAuth token straight to /api/objectives is a 401.
 *
 * ── Storage ───────────────────────────────────────────────────────────────
 * Client secrets, codes, access and refresh tokens are SHA-256 hashed at rest.
 * No function here logs a token value; callers must not either.
 */
import { createHash, randomBytes } from 'crypto'
import type { Request } from 'express'
import {
  DEFAULT_AGENT_SCOPES,
  DEFAULT_OAUTH_REDIRECT_URIS,
  MCP_OAUTH_ACCESS_PREFIX,
  MCP_OAUTH_REFRESH_PREFIX,
  OAUTH_SCOPES,
  type McpOAuthGrantSummary,
  type OAuthScope,
  type User,
} from '@operationkit/shared'
import { getDb } from '../db/index.js'
import { resolvePublicBaseUrl } from './public-url.js'
import { recordSettingChange } from './setting-changes.js'
import { safeEqual } from './crypto-util.js'
import { getUserWorkspaces } from '../middleware/workspace.js'
import { listWorkspaces } from '../services/workspaces.js'
import type { AgentKeyPrincipal } from './agent-keys.js'

export const ACCESS_TOKEN_TTL_MS = 60 * 60 * 1000 // 1 hour
export const REFRESH_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000 // 30 days, sliding (rotated on use)
export const AUTH_CODE_TTL_MS = 10 * 60 * 1000 // 10 minutes
export const MCP_RESOURCE_PATH = '/api/mcp'
export const OAUTH_PATHS = {
  authorize: '/oauth/authorize', // SPA consent screen (stays behind Cloudflare Access)
  token: '/oauth/token',
  register: '/oauth/register',
  revoke: '/oauth/revoke',
} as const
export const PROTECTED_RESOURCE_METADATA_PATH = '/.well-known/oauth-protected-resource'
export const AUTH_SERVER_METADATA_PATH = '/.well-known/oauth-authorization-server'
/** Header /api/mcp stamps on its loopback forwards (see "Audience" above). */
export const MCP_FORWARD_HEADER = 'x-cc-mcp-forward'
export const TOKEN_ENDPOINT_AUTH_METHODS = ['none', 'client_secret_post', 'client_secret_basic'] as const
export type TokenEndpointAuthMethod = (typeof TOKEN_ENDPOINT_AUTH_METHODS)[number]

const MAX_REDIRECT_URIS = 5
const MAX_CLIENT_NAME = 80
const MAX_URI_LEN = 1024
/**
 * Registrations nobody has approved yet, install-wide. At the cap the OLDEST
 * such registration is evicted rather than refusing the new one, so a flood can
 * churn the pending pool but never lock real connects out.
 */
export const MAX_PENDING_CLIENTS = 500
/**
 * Pending (never-approved) registrations one caller may hold at once, keyed like
 * the rate limiter (IPv4 as-is, IPv6 by /56). Above it /register answers 429.
 */
export const MAX_PENDING_CLIENTS_PER_IP = 10
/**
 * A refresh token presented again within this window of its rotation is a
 * client race (parallel refreshes, a lost response retried) — refused, but the
 * grant survives. Outside the window it is treated as theft and revokes the grant.
 */
export const REFRESH_REUSE_GRACE_MS = 60_000
/**
 * Registrations nobody ever consented to are dropped after this long. A real
 * connect goes register → consent within minutes; an hour is plenty.
 */
export const UNUSED_CLIENT_TTL_MS = 60 * 60 * 1000
const LAST_USED_THROTTLE_MS = 60_000

// ── primitives ──────────────────────────────────────────────────────────────

export function hashSecret(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

function mint(prefix: string): string {
  return `${prefix}${randomBytes(32).toString('base64url')}`
}

export function isOAuthAccessToken(token: string | undefined | null): token is string {
  return typeof token === 'string' && token.startsWith(MCP_OAUTH_ACCESS_PREFIX)
}

const FORWARD_NONCE = randomBytes(32).toString('base64url')
/** The value /api/mcp sends on its own loopback forwards. Never leaves the process. */
export function mcpForwardNonce(): string {
  return FORWARD_NONCE
}
export function isMcpForward(req: Pick<Request, 'headers'>): boolean {
  const v = req.headers[MCP_FORWARD_HEADER]
  return typeof v === 'string' && safeEqual(v, FORWARD_NONCE)
}

/** An OAuth access token is valid only at the MCP resource (and its own forwards). */
export function oauthAudienceAllows(req: Pick<Request, 'headers' | 'originalUrl' | 'url'>): boolean {
  const p = (req.originalUrl || req.url || '').split('?')[0].replace(/\/+$/, '')
  return p === MCP_RESOURCE_PATH || isMcpForward(req)
}

/**
 * Dev/test only: with this env var set to 1, an install with no public URL uses
 * the request's own origin as the issuer. Never set it on a real install — the
 * Host header is client-supplied.
 */
export const MCP_OAUTH_REQUEST_ORIGIN_ENV = 'CC_MCP_OAUTH_DEV_REQUEST_ORIGIN'

/** What an OAuth endpoint says when the install has no public URL configured. */
export const MCP_OAUTH_NO_ISSUER_HINT =
  'OAuth sign-in is unavailable until this install has a public URL (CC_PUBLIC_URL, OK_DOMAIN or Settings). Set it, then try again.'

/**
 * The issuer: the install's configured public URL (`resolvePublicBaseUrl`, the
 * ONE resolver for links the server hands out — CC_PUBLIC_URL, APP_BASE_URL,
 * OK_DOMAIN, the install_public_url setting, …), so a client install behind its
 * own domain advertises its own issuer. When nothing is configured (the
 * resolver's localhost fallback) there is NO issuer: the metadata, the token
 * audience and the resource check must never follow a client-supplied Host
 * header, so OAuth is unavailable (null) until a public URL is set. The only
 * exception is the dev/test flag above.
 */
export function issuerFor(req: Pick<Request, 'protocol' | 'get'>): string | null {
  let declared = ''
  try { declared = resolvePublicBaseUrl() } catch { /* no DB yet */ }
  if (declared && !/^http:\/\/localhost:\d+$/.test(declared)) {
    try { return new URL(declared).origin } catch { /* fall through */ }
  }
  if (process.env[MCP_OAUTH_REQUEST_ORIGIN_ENV] === '1') {
    const host = req.get('host') || 'localhost'
    return `${req.protocol}://${host}`
  }
  return null
}

export function resourceFor(issuer: string): string {
  return `${issuer}${MCP_RESOURCE_PATH}`
}

export function protectedResourceMetadataUrl(issuer: string): string {
  return `${issuer}${PROTECTED_RESOURCE_METADATA_PATH}${MCP_RESOURCE_PATH}`
}

/** RFC 9728 protected-resource metadata for /api/mcp. */
export function protectedResourceMetadata(issuer: string): Record<string, unknown> {
  return {
    resource: resourceFor(issuer),
    authorization_servers: [issuer],
    scopes_supported: [...OAUTH_SCOPES],
    bearer_methods_supported: ['header'],
    resource_name: 'Command Center MCP',
    resource_documentation: `${issuer}/settings/api-mcp`,
  }
}

/** RFC 8414 authorization-server metadata. */
export function authorizationServerMetadata(issuer: string): Record<string, unknown> {
  return {
    issuer,
    authorization_endpoint: `${issuer}${OAUTH_PATHS.authorize}`,
    token_endpoint: `${issuer}${OAUTH_PATHS.token}`,
    registration_endpoint: `${issuer}${OAUTH_PATHS.register}`,
    revocation_endpoint: `${issuer}${OAUTH_PATHS.revoke}`,
    scopes_supported: [...OAUTH_SCOPES],
    response_types_supported: ['code'],
    response_modes_supported: ['query'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    token_endpoint_auth_methods_supported: [...TOKEN_ENDPOINT_AUTH_METHODS],
    revocation_endpoint_auth_methods_supported: [...TOKEN_ENDPOINT_AUTH_METHODS],
    code_challenge_methods_supported: ['S256'],
    authorization_response_iss_parameter_supported: true,
    client_id_metadata_document_supported: false,
    service_documentation: `${issuer}/settings/api-mcp`,
  }
}

/** The WWW-Authenticate challenge /api/mcp sends on a 401 (RFC 9728 §5.1). */
export function wwwAuthenticate(issuer: string, error?: 'invalid_token'): string {
  const parts = [
    'Bearer realm="command-center"',
    `resource_metadata="${protectedResourceMetadataUrl(issuer)}"`,
    `scope="${DEFAULT_AGENT_SCOPES.join(' ')}"`,
  ]
  if (error) parts.push(`error="${error}"`)
  return parts.join(', ')
}

/** What /api/mcp sent on main before OAuth existed — still sent while OAuth is off. */
export const LEGACY_MCP_CHALLENGE = 'Bearer realm="command-center"'
export const LEGACY_MCP_CHALLENGE_INVALID = 'Bearer realm="command-center", error="invalid_token"'

/**
 * The /api/mcp 401 challenge for the current switch state: the RFC 9728
 * pointer while MCP OAuth is on, byte-for-byte main's header while it is off.
 */
export function mcpChallenge(issuer: string | null, error?: 'invalid_token'): string {
  if (!mcpOAuthEnabled() || !issuer) return error ? LEGACY_MCP_CHALLENGE_INVALID : LEGACY_MCP_CHALLENGE
  return wwwAuthenticate(issuer, error)
}

// ── the kill switch (OFF by default) ────────────────────────────────────────
//
// MCP OAuth ships dark. `settings.mcp_oauth_enabled` is seeded '0' on every
// install (INSERT OR IGNORE in initMcpOAuthSchema; no migration ever writes
// '1') and only a cookie-authenticated admin flips it (PUT /api/oauth/settings,
// logged to activity_log). While it is off every OAuth endpoint answers 404
// without touching the DB, a `cc_oat_` token is a 401 everywhere, and /api/mcp
// sends main's original challenge. It is read on every request, so turning it
// off stops live tokens at once — nothing is cached.
//
// `CC_MCP_OAUTH_ENABLED=0|1` in the environment pins it either way and wins
// over the setting (an operator's hard override); anything else is ignored.

export const MCP_OAUTH_ENABLED_SETTING = 'mcp_oauth_enabled'
export const MCP_OAUTH_ENABLED_ENV = 'CC_MCP_OAUTH_ENABLED'

export interface McpOAuthSwitch {
  enabled: boolean
  /** Where the value came from: the env pin, the settings row, or the built-in default (off). */
  source: 'env' | 'setting' | 'default'
}

function envPin(): boolean | null {
  const v = (process.env[MCP_OAUTH_ENABLED_ENV] ?? '').trim().toLowerCase()
  if (v === '1' || v === 'true' || v === 'on') return true
  if (v === '0' || v === 'false' || v === 'off') return false
  return null
}

export function mcpOAuthSwitch(): McpOAuthSwitch {
  const pinned = envPin()
  if (pinned !== null) return { enabled: pinned, source: 'env' }
  try {
    const row = getDb().prepare('SELECT value FROM settings WHERE key = ?').get(MCP_OAUTH_ENABLED_SETTING) as { value: string } | undefined
    if (row) return { enabled: row.value === '1', source: 'setting' }
  } catch { /* no settings table yet → default (off) */ }
  return { enabled: false, source: 'default' }
}

export function mcpOAuthEnabled(): boolean {
  return mcpOAuthSwitch().enabled
}

/**
 * Flip the switch (caller: the cookie-admin route only). Writes the setting and
 * an activity_log row; returns the effective state, which an env pin overrides.
 */
export function setMcpOAuthEnabled(enabled: boolean, actor: { id: number; username: string }, workspace: string): McpOAuthSwitch {
  const db = getDb()
  const before = mcpOAuthSwitch().enabled
  db.prepare(
    `INSERT INTO settings (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  ).run(MCP_OAUTH_ENABLED_SETTING, enabled ? '1' : '0')
  try {
    db.prepare(
      `INSERT INTO activity_log (project, workspace, event_type, title, detail, metadata)
       VALUES ('command-center', ?, 'decision', 'mcp_oauth_toggled', ?, ?)`,
    ).run(
      workspace,
      `MCP OAuth (hosted-agent sign-in) turned ${enabled ? 'ON' : 'OFF'} by ${actor.username}`,
      JSON.stringify({ kind: 'mcp_oauth_toggled', enabled, previous: before, actor_user_id: actor.id }),
    )
  } catch { /* the switch itself already landed */ }
  recordSettingChange(db, {
    key: MCP_OAUTH_ENABLED_SETTING, oldValue: before ? '1' : '0', newValue: enabled ? '1' : '0',
    actor: `user:${actor.id}`, actorUserId: actor.id, via: 'PUT /api/oauth/settings',
  })
  console.log(`[mcp-oauth] ${enabled ? 'ENABLED' : 'disabled'} by user ${actor.id}`)
  return mcpOAuthSwitch()
}

// ── scopes + workspaces ─────────────────────────────────────────────────────

/** A scope an OAuth connection may carry (never agents:admin / board:decide). */
export function isOAuthScope(s: unknown): s is OAuthScope {
  return typeof s === 'string' && (OAUTH_SCOPES as readonly string[]).includes(s)
}

/** Space-separated OAuth scope → grantable scopes in canonical order. Unknown or named-key-only tokens are dropped. */
export function parseScopeParam(raw: unknown): OAuthScope[] {
  if (typeof raw !== 'string' || !raw.trim()) return []
  const asked = new Set(raw.trim().split(/\s+/))
  return OAUTH_SCOPES.filter(s => asked.has(s))
}

/** What a client asked for, or the default set when it asked for nothing we know. */
export function requestedScopes(raw: unknown): OAuthScope[] {
  const parsed = parseScopeParam(raw)
  return parsed.length > 0 ? parsed : DEFAULT_AGENT_SCOPES.filter(isOAuthScope)
}

/**
 * Workspaces a person may hand to a client: their memberships, or — for an
 * admin, who sees every workspace — every live workspace. Re-evaluated on every
 * request, so a removed membership takes the token's reach with it.
 */
export function grantableWorkspaces(user: Pick<User, 'id' | 'role'>): string[] {
  if (user.role === 'admin') return listWorkspaces().map(w => w.slug).sort()
  return getUserWorkspaces(user.id).map(w => w.workspace)
}

function parseJsonList(raw: string | null): string[] {
  if (!raw) return []
  try {
    const v = JSON.parse(raw)
    return Array.isArray(v) ? v.filter((s): s is string => typeof s === 'string') : []
  } catch {
    return [] // fails closed
  }
}

// ── clients (RFC 7591) ──────────────────────────────────────────────────────

export interface OAuthClient {
  client_id: string
  client_secret_hash: string | null
  client_name: string
  client_uri: string | null
  logo_uri: string | null
  redirect_uris: string[]
  token_endpoint_auth_method: TokenEndpointAuthMethod
}

interface ClientRow extends Omit<OAuthClient, 'redirect_uris' | 'token_endpoint_auth_method'> {
  redirect_uris: string
  token_endpoint_auth_method: string
}

export function getClient(clientId: unknown): OAuthClient | null {
  if (typeof clientId !== 'string' || !clientId || clientId.length > 200) return null
  const row = getDb().prepare('SELECT * FROM mcp_oauth_clients WHERE client_id = ?').get(clientId) as ClientRow | undefined
  if (!row) return null
  return {
    ...row,
    redirect_uris: parseJsonList(row.redirect_uris),
    token_endpoint_auth_method: (TOKEN_ENDPOINT_AUTH_METHODS as readonly string[]).includes(row.token_endpoint_auth_method)
      ? (row.token_endpoint_auth_method as TokenEndpointAuthMethod)
      : 'client_secret_basic',
  }
}

// ── redirect URIs: exact, admin-listed https callback URLs (obj 902610) ────
//
// A code is only ever sent to a redirect_uri that equals, byte-for-byte, one
// of the allowed callback URLs. Whole URLs, not hosts: with open DCR the
// attacker registers the client and so holds the PKCE verifier, so any other
// page on an allowed host (an open redirect, a user-controlled path) would
// otherwise receive a victim's code. The default list is the documented
// Claude / ChatGPT connector callbacks (DEFAULT_OAUTH_REDIRECT_URIS);
// `settings.mcp_oauth_redirect_uris` (JSON array, edited by a cookie admin at
// PUT /api/oauth/settings) replaces it. The list is re-read at authorize time
// too, so removing a URL stops existing registrations on it at once.

export const MCP_OAUTH_REDIRECT_URIS_SETTING = 'mcp_oauth_redirect_uris'
export const MAX_ALLOWED_REDIRECT_URIS = 20

/**
 * Normalise one admin-typed callback URL to its canonical form (what
 * `new URL().href` gives), or null when it is not a plain https URL: no
 * userinfo, no port, no fragment, no wildcard, a real DNS host.
 */
export function normaliseAllowedRedirectUri(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const v = raw.trim()
  if (!v || v.length > MAX_URI_LEN || v.includes('#') || v.includes('*')) return null
  let u: URL
  try { u = new URL(v) } catch { return null }
  if (u.protocol !== 'https:' || u.username || u.password || u.port) return null
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(u.hostname)) return null
  return u.href
}

export function allowedRedirectUris(): string[] {
  try {
    const row = getDb().prepare('SELECT value FROM settings WHERE key = ?').get(MCP_OAUTH_REDIRECT_URIS_SETTING) as { value: string } | undefined
    if (row) {
      const list = JSON.parse(row.value)
      if (Array.isArray(list)) return [...new Set(list.map(normaliseAllowedRedirectUri).filter((h): h is string => !!h))]
    }
  } catch { /* unreadable → the default list */ }
  return [...DEFAULT_OAUTH_REDIRECT_URIS]
}

/** Replace the allow-list (cookie admin only). Returns the stored list. */
export function setAllowedRedirectUris(uris: string[]): string[] {
  const clean = [...new Set(uris.map(normaliseAllowedRedirectUri).filter((h): h is string => !!h))]
  getDb().prepare(
    `INSERT INTO settings (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  ).run(MCP_OAUTH_REDIRECT_URIS_SETTING, JSON.stringify(clean))
  return clean
}

/**
 * A redirect URI we will send a code to: byte-for-byte one of the allowed
 * callback URLs (each of which is already https, no userinfo/port/fragment).
 */
export function validRedirectUri(raw: unknown, allowed: readonly string[] = allowedRedirectUris()): raw is string {
  if (typeof raw !== 'string' || !raw || raw.length > MAX_URI_LEN) return false
  return allowed.includes(raw)
}

function optionalHttpsUri(raw: unknown): string | null | undefined {
  if (raw === undefined || raw === null || raw === '') return null
  if (typeof raw !== 'string' || raw.length > MAX_URI_LEN) return undefined
  try {
    const u = new URL(raw)
    return u.protocol === 'https:' ? u.toString() : undefined
  } catch {
    return undefined
  }
}

/**
 * The registrant picks the name, and nobody has authenticated them, so it is
 * kept to plain characters. It becomes a principal label ("OAuth: <name>")
 * that reaches the session sender stamp, so stamp words are refused outright
 * rather than trusted to be neutralised downstream.
 */
export function cleanName(raw: unknown): string {
  let s = typeof raw === 'string' ? raw.normalize('NFKC') : ''
  s = s.replace(/[^\p{L}\p{N} ._()&+'-]/gu, ' ').replace(/\s+/g, ' ').trim()
  s = s.replace(/\b(verified|delegated|cc-sender|owner)\b/gi, '').replace(/\s+/g, ' ').trim()
  return (s || 'MCP client').slice(0, MAX_CLIENT_NAME)
}

export type RegisterResult =
  | { ok: true; body: Record<string, unknown> }
  | { ok: false; error: 'invalid_redirect_uri' | 'invalid_client_metadata' | 'too_many_pending'; error_description: string }

/** A registration nobody approved yet: never consented and no grant hangs off it. */
const PENDING_CLIENT_SQL = `last_used_at IS NULL
  AND NOT EXISTS (SELECT 1 FROM mcp_oauth_grants g WHERE g.client_id = mcp_oauth_clients.client_id)`

/**
 * RFC 7591 §3.1 registration. The secret (if any) is returned once and stored
 * hashed. `ipKey` is the caller's rate-limit key: one caller may hold at most
 * MAX_PENDING_CLIENTS_PER_IP unapproved registrations, and at the install-wide
 * cap the oldest unapproved one is evicted, so nobody can lock others out.
 */
export function registerClient(
  meta: Record<string, unknown>,
  opts: { ipKey?: string; maxPendingPerIp?: number; maxPending?: number } = {},
): RegisterResult {
  const perIpCap = opts.maxPendingPerIp ?? MAX_PENDING_CLIENTS_PER_IP
  const globalCap = opts.maxPending ?? MAX_PENDING_CLIENTS
  pruneExpired()
  const db = getDb()
  // Stored as a hash: the cap needs equality only, never the address itself.
  const ipKey = hashSecret(opts.ipKey ?? 'ip:unknown')
  const mine = db.prepare(`SELECT COUNT(*) AS n FROM mcp_oauth_clients WHERE registered_ip_key = ? AND ${PENDING_CLIENT_SQL}`).get(ipKey) as { n: number }
  if (mine.n >= perIpCap) {
    return { ok: false, error: 'too_many_pending', error_description: `Too many unapproved registrations from this address (at most ${perIpCap}); approve or wait for them to expire` }
  }
  const uris = meta.redirect_uris
  if (!Array.isArray(uris) || uris.length === 0) {
    return { ok: false, error: 'invalid_redirect_uri', error_description: 'redirect_uris is required (a non-empty array)' }
  }
  if (uris.length > MAX_REDIRECT_URIS) {
    return { ok: false, error: 'invalid_redirect_uri', error_description: `at most ${MAX_REDIRECT_URIS} redirect_uris` }
  }
  const bad = uris.filter(u => !validRedirectUri(u))
  if (bad.length > 0) {
    return { ok: false, error: 'invalid_redirect_uri', error_description: `each redirect_uri must be exactly one of the allowed callback URLs (${allowedRedirectUris().join(', ') || 'none allowed'})` }
  }
  const method = meta.token_endpoint_auth_method === undefined ? 'client_secret_basic' : meta.token_endpoint_auth_method
  if (typeof method !== 'string' || !(TOKEN_ENDPOINT_AUTH_METHODS as readonly string[]).includes(method)) {
    return { ok: false, error: 'invalid_client_metadata', error_description: `token_endpoint_auth_method must be one of ${TOKEN_ENDPOINT_AUTH_METHODS.join(', ')}` }
  }
  const grantTypes = meta.grant_types === undefined ? ['authorization_code'] : meta.grant_types
  if (!Array.isArray(grantTypes) || grantTypes.some(g => g !== 'authorization_code' && g !== 'refresh_token')) {
    return { ok: false, error: 'invalid_client_metadata', error_description: 'grant_types may only contain authorization_code and refresh_token' }
  }
  const responseTypes = meta.response_types === undefined ? ['code'] : meta.response_types
  if (!Array.isArray(responseTypes) || responseTypes.some(r => r !== 'code')) {
    return { ok: false, error: 'invalid_client_metadata', error_description: 'response_types may only contain code' }
  }
  const clientUri = optionalHttpsUri(meta.client_uri)
  const logoUri = optionalHttpsUri(meta.logo_uri)
  if (clientUri === undefined || logoUri === undefined) {
    return { ok: false, error: 'invalid_client_metadata', error_description: 'client_uri and logo_uri must be https URLs' }
  }

  const clientId = `mcp_${randomBytes(16).toString('base64url')}`
  const secret = method === 'none' ? null : `cc_ocs_${randomBytes(32).toString('base64url')}`
  const name = cleanName(meta.client_name)
  const redirectUris = [...new Set(uris as string[])]
  db.transaction(() => {
    const pending = db.prepare(`SELECT COUNT(*) AS n FROM mcp_oauth_clients WHERE ${PENDING_CLIENT_SQL}`).get() as { n: number }
    if (pending.n >= globalCap) {
      // Evict the oldest unapproved registrations to make room — never refuse.
      db.prepare(
        `DELETE FROM mcp_oauth_clients WHERE id IN (
           SELECT id FROM mcp_oauth_clients WHERE ${PENDING_CLIENT_SQL} ORDER BY id ASC LIMIT ?)`,
      ).run(pending.n - globalCap + 1)
    }
    db.prepare(
      `INSERT INTO mcp_oauth_clients (client_id, client_secret_hash, client_name, client_uri, logo_uri, redirect_uris, token_endpoint_auth_method, registered_ip_key)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(clientId, secret ? hashSecret(secret) : null, name, clientUri, logoUri, JSON.stringify(redirectUris), method, ipKey)
  })()

  const body: Record<string, unknown> = {
    client_id: clientId,
    client_id_issued_at: Math.floor(Date.now() / 1000),
    client_name: name,
    redirect_uris: redirectUris,
    grant_types: [...new Set([...(grantTypes as string[]), 'refresh_token'])],
    response_types: ['code'],
    token_endpoint_auth_method: method,
    ...(clientUri ? { client_uri: clientUri } : {}),
    ...(logoUri ? { logo_uri: logoUri } : {}),
  }
  if (secret) {
    body.client_secret = secret
    body.client_secret_expires_at = 0
  }
  return { ok: true, body }
}

/**
 * Token/revocation endpoint client authentication. Accepts client_secret_basic
 * (Authorization: Basic), client_secret_post (body), or none (public client,
 * client_id in the body). A confidential client must authenticate with its
 * secret; a public client must not claim one.
 */
export function authenticateClient(
  authorization: string | undefined,
  body: Record<string, unknown>,
): { ok: true; client: OAuthClient } | { ok: false; status: 400 | 401; error: 'invalid_client' | 'invalid_request'; error_description: string } {
  let clientId: string | undefined
  let secret: string | undefined
  if (authorization && /^basic\s/i.test(authorization)) {
    try {
      const decoded = Buffer.from(authorization.slice(6).trim(), 'base64').toString('utf8')
      const i = decoded.indexOf(':')
      if (i < 0) throw new Error('no colon')
      clientId = decodeURIComponent(decoded.slice(0, i))
      secret = decodeURIComponent(decoded.slice(i + 1))
    } catch {
      return { ok: false, status: 401, error: 'invalid_client', error_description: 'malformed Basic client credentials' }
    }
  } else {
    clientId = typeof body.client_id === 'string' ? body.client_id : undefined
    secret = typeof body.client_secret === 'string' ? body.client_secret : undefined
  }
  if (!clientId) return { ok: false, status: 401, error: 'invalid_client', error_description: 'client authentication failed' }
  const client = getClient(clientId)
  if (!client) return { ok: false, status: 401, error: 'invalid_client', error_description: 'client authentication failed' }
  if (client.client_secret_hash) {
    if (!secret || !safeEqual(hashSecret(secret), client.client_secret_hash)) {
      return { ok: false, status: 401, error: 'invalid_client', error_description: 'client authentication failed' }
    }
  } else if (secret) {
    return { ok: false, status: 401, error: 'invalid_client', error_description: 'this client is public and has no secret' }
  }
  return { ok: true, client }
}

// ── authorization request ───────────────────────────────────────────────────

export interface AuthorizeParams {
  response_type?: unknown
  client_id?: unknown
  redirect_uri?: unknown
  code_challenge?: unknown
  code_challenge_method?: unknown
  state?: unknown
  scope?: unknown
  resource?: unknown
}

export interface ValidAuthorizeRequest {
  client: OAuthClient
  redirectUri: string
  codeChallenge: string
  state: string | undefined
  scopes: OAuthScope[]
  resource: string
}

export type AuthorizeValidation =
  | { ok: true; request: ValidAuthorizeRequest }
  /** Never redirect: the client or redirect URI cannot be trusted (RFC 6749 §4.1.2.1). */
  | { ok: false; fatal: true; error: string; error_description: string }
  /** Safe to send back to the (verified) redirect URI. */
  | { ok: false; fatal: false; redirect: string; error: string; error_description: string }

const PKCE_CHALLENGE = /^[A-Za-z0-9_-]{43}$/ // base64url(SHA-256) without padding
const PKCE_VERIFIER = /^[A-Za-z0-9._~-]{43,128}$/

function sameResource(a: string, b: string): boolean {
  return a.replace(/\/+$/, '') === b.replace(/\/+$/, '')
}

export function errorRedirect(redirectUri: string, issuer: string, params: Record<string, string | undefined>): string {
  const u = new URL(redirectUri)
  for (const [k, v] of Object.entries(params)) if (v !== undefined) u.searchParams.set(k, v)
  u.searchParams.set('iss', issuer)
  return u.toString()
}

export function validateAuthorizeRequest(params: AuthorizeParams, issuer: string): AuthorizeValidation {
  const client = getClient(params.client_id)
  if (!client) return { ok: false, fatal: true, error: 'invalid_client', error_description: 'Unknown client_id. The app must register again.' }
  let redirectUri: string | undefined
  if (params.redirect_uri === undefined || params.redirect_uri === '') {
    if (client.redirect_uris.length === 1) redirectUri = client.redirect_uris[0]
  } else if (typeof params.redirect_uri === 'string' && client.redirect_uris.includes(params.redirect_uri)) {
    redirectUri = params.redirect_uri
  }
  // Re-checked against TODAY's allow-list: an admin who removes a host stops
  // every registration on it, without having to find and delete clients.
  if (redirectUri && !validRedirectUri(redirectUri)) redirectUri = undefined
  if (!redirectUri) {
    return { ok: false, fatal: true, error: 'invalid_request', error_description: 'redirect_uri does not match a URI registered for this app.' }
  }
  const state = typeof params.state === 'string' ? params.state : undefined
  const fail = (error: string, error_description: string): AuthorizeValidation => ({
    ok: false, fatal: false, error, error_description,
    redirect: errorRedirect(redirectUri!, issuer, { error, error_description, state }),
  })
  if (params.response_type !== 'code') return fail('unsupported_response_type', 'response_type must be code')
  if (params.code_challenge_method !== 'S256') return fail('invalid_request', 'PKCE is required with code_challenge_method=S256')
  if (typeof params.code_challenge !== 'string' || !PKCE_CHALLENGE.test(params.code_challenge)) {
    return fail('invalid_request', 'code_challenge must be a base64url SHA-256 (43 characters)')
  }
  const resource = resourceFor(issuer)
  if (params.resource !== undefined && params.resource !== '') {
    if (typeof params.resource !== 'string' || !sameResource(params.resource, resource)) {
      return fail('invalid_target', `resource must be ${resource}`)
    }
  }
  return {
    ok: true,
    request: {
      client,
      redirectUri,
      codeChallenge: params.code_challenge,
      state,
      scopes: requestedScopes(params.scope),
      resource,
    },
  }
}

// ── consent → code ──────────────────────────────────────────────────────────

export type ConsentResult =
  | { ok: true; redirect: string; grantId: number }
  | { ok: false; status: number; error: string }

/**
 * The person's decision. `chosenScopes` must be a subset of what the client
 * asked for, `chosenWorkspaces` a non-empty subset of what this person may
 * grant. Anything wider is refused, not trimmed, so the UI cannot silently
 * grant something the person did not see.
 */
export function decideAuthorization(
  user: Pick<User, 'id' | 'role'>,
  request: ValidAuthorizeRequest,
  issuer: string,
  decision: { approve: boolean; scopes?: unknown; workspaces?: unknown },
): ConsentResult {
  if (!decision.approve) {
    return {
      ok: true,
      grantId: 0,
      redirect: errorRedirect(request.redirectUri, issuer, {
        error: 'access_denied',
        error_description: 'The person declined the request',
        state: request.state,
      }),
    }
  }
  if (!Array.isArray(decision.scopes) || decision.scopes.length === 0) {
    return { ok: false, status: 400, error: 'Pick at least one permission' }
  }
  const unknown = decision.scopes.filter(s => !isOAuthScope(s))
  if (unknown.length > 0) return { ok: false, status: 400, error: `unknown scope(s): ${unknown.map(String).join(', ')}` }
  const notAsked = (decision.scopes as OAuthScope[]).filter(s => !request.scopes.includes(s))
  if (notAsked.length > 0) {
    return { ok: false, status: 400, error: `The app did not ask for: ${notAsked.join(', ')}` }
  }
  const scopes = OAUTH_SCOPES.filter(s => (decision.scopes as string[]).includes(s))

  if (!Array.isArray(decision.workspaces) || decision.workspaces.length === 0) {
    return { ok: false, status: 400, error: 'Pick at least one workspace' }
  }
  const mine = new Set(grantableWorkspaces(user))
  const asked = [...new Set(decision.workspaces.map(w => (typeof w === 'string' ? w.trim() : '')).filter(Boolean))]
  const outside = asked.filter(w => !mine.has(w))
  if (outside.length > 0 || asked.length === 0) {
    return { ok: false, status: 403, error: `No access to workspace(s): ${outside.join(', ') || '(none)'}` }
  }
  const workspaces = asked.sort()

  const db = getDb()
  const code = mint('cc_oac_')
  const grantId = db.transaction(() => {
    const g = db
      .prepare('INSERT INTO mcp_oauth_grants (user_id, client_id, scopes, workspaces, resource) VALUES (?, ?, ?, ?, ?)')
      .run(user.id, request.client.client_id, JSON.stringify(scopes), JSON.stringify(workspaces), request.resource)
    const id = Number(g.lastInsertRowid)
    db.prepare(
      `INSERT INTO mcp_oauth_codes (code_hash, grant_id, client_id, redirect_uri, code_challenge, expires_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(hashSecret(code), id, request.client.client_id, request.redirectUri, request.codeChallenge, Date.now() + AUTH_CODE_TTL_MS)
    db.prepare("UPDATE mcp_oauth_clients SET last_used_at = datetime('now') WHERE client_id = ?").run(request.client.client_id)
    return id
  })()
  return {
    ok: true,
    grantId,
    redirect: errorRedirect(request.redirectUri, issuer, { code, state: request.state }),
  }
}

// ── token endpoint ──────────────────────────────────────────────────────────

export type TokenResult =
  | { ok: true; body: Record<string, unknown> }
  | { ok: false; status: number; error: string; error_description: string }

interface GrantRow {
  id: number
  user_id: number
  client_id: string
  scopes: string
  workspaces: string
  resource: string
  created_at: string
  last_used_at: string | null
  revoked_at: string | null
}

function issueTokens(grant: GrantRow): Record<string, unknown> {
  const db = getDb()
  const access = mint(MCP_OAUTH_ACCESS_PREFIX)
  const refresh = mint(MCP_OAUTH_REFRESH_PREFIX)
  const now = Date.now()
  const ins = db.prepare('INSERT INTO mcp_oauth_tokens (token_hash, grant_id, kind, expires_at) VALUES (?, ?, ?, ?)')
  ins.run(hashSecret(access), grant.id, 'access', now + ACCESS_TOKEN_TTL_MS)
  ins.run(hashSecret(refresh), grant.id, 'refresh', now + REFRESH_TOKEN_TTL_MS)
  return {
    access_token: access,
    token_type: 'Bearer',
    expires_in: Math.floor(ACCESS_TOKEN_TTL_MS / 1000),
    refresh_token: refresh,
    scope: parseJsonList(grant.scopes).join(' '),
  }
}

const invalidGrant = (d: string): TokenResult => ({ ok: false, status: 400, error: 'invalid_grant', error_description: d })

export function exchangeAuthorizationCode(client: OAuthClient, body: Record<string, unknown>, issuer: string): TokenResult {
  const code = body.code
  const verifier = body.code_verifier
  if (typeof code !== 'string' || !code) return { ok: false, status: 400, error: 'invalid_request', error_description: 'code is required' }
  if (typeof verifier !== 'string' || !PKCE_VERIFIER.test(verifier)) {
    return { ok: false, status: 400, error: 'invalid_request', error_description: 'code_verifier is required (43-128 characters)' }
  }
  const db = getDb()
  return db.transaction((): TokenResult => {
    const row = db.prepare('SELECT * FROM mcp_oauth_codes WHERE code_hash = ?').get(hashSecret(code)) as
      | { grant_id: number; client_id: string; redirect_uri: string; code_challenge: string; expires_at: number; used_at: number | null }
      | undefined
    if (!row) return invalidGrant('unknown authorization code')
    if (row.used_at) {
      // OAuth 2.1 §4.1.3: a replayed code revokes everything it produced.
      revokeGrantsWhere('id = ?', [row.grant_id], 'code_replay')
      return invalidGrant('authorization code already used')
    }
    db.prepare('UPDATE mcp_oauth_codes SET used_at = ? WHERE code_hash = ?').run(Date.now(), hashSecret(code))
    if (row.expires_at < Date.now()) return invalidGrant('authorization code expired')
    if (row.client_id !== client.client_id) return invalidGrant('code was issued to another client')
    if (body.redirect_uri !== undefined && body.redirect_uri !== row.redirect_uri) return invalidGrant('redirect_uri does not match')
    const challenge = createHash('sha256').update(verifier).digest('base64url')
    if (!safeEqual(challenge, row.code_challenge)) return invalidGrant('PKCE verification failed')
    const grant = db.prepare('SELECT * FROM mcp_oauth_grants WHERE id = ?').get(row.grant_id) as GrantRow | undefined
    if (!grant || grant.revoked_at) return invalidGrant('grant revoked')
    if (body.resource !== undefined && body.resource !== '' && (typeof body.resource !== 'string' || !sameResource(body.resource, grant.resource))) {
      return { ok: false, status: 400, error: 'invalid_target', error_description: `resource must be ${resourceFor(issuer)}` }
    }
    // The grant goes live only now. A completed reconnect from the same person
    // for the same app replaces the old connection; an abandoned one (consent
    // given, code never redeemed) leaves the working connection alone.
    revokeGrantsWhere('user_id = ? AND client_id = ? AND id <> ? AND revoked_at IS NULL', [grant.user_id, grant.client_id, grant.id], 'superseded')
    db.prepare("UPDATE mcp_oauth_grants SET activated_at = datetime('now') WHERE id = ?").run(grant.id)
    return { ok: true, body: issueTokens(grant) }
  })()
}

export function exchangeRefreshToken(client: OAuthClient, body: Record<string, unknown>): TokenResult {
  const token = body.refresh_token
  if (typeof token !== 'string' || !token.startsWith(MCP_OAUTH_REFRESH_PREFIX)) return invalidGrant('unknown refresh token')
  const db = getDb()
  return db.transaction((): TokenResult => {
    const row = db.prepare("SELECT * FROM mcp_oauth_tokens WHERE token_hash = ? AND kind = 'refresh'").get(hashSecret(token)) as
      | { token_hash: string; grant_id: number; expires_at: number; revoked_at: number | null; rotated_at: number | null }
      | undefined
    if (!row) return invalidGrant('unknown refresh token')
    const grant = db.prepare('SELECT * FROM mcp_oauth_grants WHERE id = ?').get(row.grant_id) as GrantRow | undefined
    if (!grant || grant.client_id !== client.client_id) return invalidGrant('refresh token was issued to another client')
    if (row.rotated_at) {
      // Just rotated: a client race (parallel refreshes, a retried request).
      // Refuse this copy but keep the connection.
      if (Date.now() - row.rotated_at <= REFRESH_REUSE_GRACE_MS) return invalidGrant('refresh token already used')
      // Later reuse: someone else holds a copy. Kill the whole grant.
      revokeGrantsWhere('id = ?', [grant.id], 'refresh_replay')
      return invalidGrant('refresh token already used')
    }
    if (grant.revoked_at || row.revoked_at) return invalidGrant('grant revoked')
    if (row.expires_at < Date.now()) return invalidGrant('refresh token expired')
    if (body.scope !== undefined && body.scope !== '') {
      const asked = typeof body.scope === 'string' ? body.scope.trim().split(/\s+/) : []
      const have = new Set(parseJsonList(grant.scopes))
      if (asked.length === 0 || asked.some(s => !have.has(s))) {
        return { ok: false, status: 400, error: 'invalid_scope', error_description: 'a refresh cannot add scopes' }
      }
    }
    db.prepare('UPDATE mcp_oauth_tokens SET rotated_at = ? WHERE token_hash = ?').run(Date.now(), row.token_hash)
    return { ok: true, body: issueTokens(grant) }
  })()
}

/**
 * RFC 7009. Revoking a refresh token ends the whole grant (every token it
 * produced); revoking an access token ends that token. Unknown tokens, and
 * tokens of another client, are a silent success (§2.2).
 */
export function revokeToken(client: OAuthClient, token: unknown): void {
  if (typeof token !== 'string' || !token) return
  const db = getDb()
  const row = db
    .prepare(
      `SELECT t.token_hash, t.kind, t.grant_id, g.client_id
         FROM mcp_oauth_tokens t JOIN mcp_oauth_grants g ON g.id = t.grant_id
        WHERE t.token_hash = ?`,
    )
    .get(hashSecret(token)) as { token_hash: string; kind: string; grant_id: number; client_id: string } | undefined
  if (!row || row.client_id !== client.client_id) return
  if (row.kind === 'refresh') {
    revokeGrantsWhere('id = ?', [row.grant_id], 'client_revoked')
  } else {
    db.prepare('UPDATE mcp_oauth_tokens SET revoked_at = COALESCE(revoked_at, ?) WHERE token_hash = ?').run(Date.now(), row.token_hash)
  }
}

function revokeGrantsWhere(where: string, args: unknown[], reason: string): number {
  const db = getDb()
  const ids = (db.prepare(`SELECT id FROM mcp_oauth_grants WHERE ${where}`).all(...args) as { id: number }[]).map(r => r.id)
  const now = Date.now()
  for (const id of ids) {
    db.prepare("UPDATE mcp_oauth_grants SET revoked_at = COALESCE(revoked_at, datetime('now')), revoked_reason = COALESCE(revoked_reason, ?) WHERE id = ?").run(reason, id)
    db.prepare('UPDATE mcp_oauth_tokens SET revoked_at = COALESCE(revoked_at, ?) WHERE grant_id = ?').run(now, id)
  }
  return ids.length
}

// ── resource side: access token → principal ─────────────────────────────────

export type OAuthResolution =
  | { status: 'ok'; user: User; key: AgentKeyPrincipal; grantId: number }
  | { status: 'invalid' }
  /** MCP OAuth is switched off: every `cc_oat_` token is refused, no DB read of the token tables. */
  | { status: 'disabled' }

const lastTouched = new Map<number, number>()

/**
 * Resolve a `cc_oat_` access token. The principal id is the NEGATIVE grant id,
 * so it can never collide with an agent_api_keys row in attribution
 * (objectives.agent_key_id), idempotency keys or audit actors.
 */
export function resolveOAuthAccessToken(token: string): OAuthResolution {
  if (!isOAuthAccessToken(token)) return { status: 'invalid' }
  if (!mcpOAuthEnabled()) return { status: 'disabled' }
  const row = getDb()
    .prepare(
      `SELECT t.expires_at, t.revoked_at AS token_revoked, g.id AS grant_id, g.scopes, g.workspaces, g.revoked_at AS grant_revoked,
              c.client_name, u.id AS user_id, u.username, u.role, u.created_at AS user_created_at
         FROM mcp_oauth_tokens t
         JOIN mcp_oauth_grants g ON g.id = t.grant_id
         JOIN users u ON u.id = g.user_id
         LEFT JOIN mcp_oauth_clients c ON c.client_id = g.client_id
        WHERE t.token_hash = ? AND t.kind = 'access'`,
    )
    .get(hashSecret(token)) as
    | {
        expires_at: number; token_revoked: number | null; grant_id: number; scopes: string; workspaces: string
        grant_revoked: string | null; client_name: string | null; user_id: number; username: string
        role: User['role']; user_created_at: string
      }
    | undefined
  if (!row || row.token_revoked || row.grant_revoked || row.expires_at < Date.now()) return { status: 'invalid' }
  const user: User = { id: row.user_id, username: row.username, role: row.role, created_at: row.user_created_at }
  const now = new Set(grantableWorkspaces(user))
  const workspaces = parseJsonList(row.workspaces).filter(w => now.has(w))
  const scopes = parseJsonList(row.scopes).filter(isOAuthScope)
  const t = Date.now()
  const prev = lastTouched.get(row.grant_id)
  if (prev == null || t - prev >= LAST_USED_THROTTLE_MS) {
    lastTouched.set(row.grant_id, t)
    try {
      getDb().prepare("UPDATE mcp_oauth_grants SET last_used_at = datetime('now') WHERE id = ?").run(row.grant_id)
    } catch { /* telemetry only */ }
  }
  return {
    status: 'ok',
    user,
    grantId: row.grant_id,
    key: {
      id: -row.grant_id,
      label: `OAuth: ${row.client_name ?? 'MCP client'}`,
      scopes,
      workspaces,
      connectors: [],
      oauthGrantId: row.grant_id,
    },
  }
}

// ── the person's view: Settings → API & MCP → Connected apps ────────────────

export function listGrants(userId: number): McpOAuthGrantSummary[] {
  const rows = getDb()
    .prepare(
      `SELECT g.*, c.client_name, c.client_uri FROM mcp_oauth_grants g
         LEFT JOIN mcp_oauth_clients c ON c.client_id = g.client_id
        WHERE g.user_id = ? AND g.activated_at IS NOT NULL
          AND (g.revoked_at IS NULL OR (g.revoked_reason <> 'superseded' AND g.revoked_at > datetime('now', '-30 days')))
        ORDER BY g.revoked_at IS NOT NULL, g.id DESC`,
    )
    .all(userId) as (GrantRow & { client_name: string | null; client_uri: string | null })[]
  return rows.map(r => ({
    id: r.id,
    client_id: r.client_id,
    client_name: r.client_name ?? 'MCP client',
    client_uri: r.client_uri,
    scopes: parseJsonList(r.scopes).filter(isOAuthScope),
    workspaces: parseJsonList(r.workspaces),
    created_at: r.created_at,
    last_used_at: r.last_used_at,
    revoked_at: r.revoked_at,
  }))
}

/** Revoke one of the person's connected apps. False when it is not theirs. */
export function revokeGrantForUser(userId: number, grantId: number): boolean {
  return revokeGrantsWhere('id = ? AND user_id = ? AND revoked_at IS NULL', [grantId, userId], 'user_revoked') > 0
    || !!getDb().prepare('SELECT 1 FROM mcp_oauth_grants WHERE id = ? AND user_id = ?').get(grantId, userId)
}

/** Housekeeping: expired codes/tokens and registrations nobody ever used. */
export function pruneExpired(now = Date.now()): void {
  const db = getDb()
  db.prepare('DELETE FROM mcp_oauth_codes WHERE expires_at < ?').run(now - AUTH_CODE_TTL_MS)
  db.prepare('DELETE FROM mcp_oauth_tokens WHERE expires_at < ?').run(now - 24 * 60 * 60 * 1000)
  db.prepare(
    `DELETE FROM mcp_oauth_clients
      WHERE last_used_at IS NULL AND created_at < ?
        AND NOT EXISTS (SELECT 1 FROM mcp_oauth_grants g WHERE g.client_id = mcp_oauth_clients.client_id)`,
  ).run(new Date(now - UNUSED_CLIENT_TTL_MS).toISOString().replace('T', ' ').slice(0, 19))
}
