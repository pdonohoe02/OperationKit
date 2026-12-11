/**
 * OAuth 2.1 for the MCP server (obj 900912) — shapes shared by the consent
 * screen, Settings → API & MCP → Connected apps, and the server.
 *
 * A hosted agent (Claude.ai, ChatGPT, …) registers itself, sends the person
 * to the consent screen, and gets a short-lived access token that acts like a
 * named agent key: the scopes and workspaces the person ticked, never more
 * than that person may do.
 */
import { AGENT_SCOPES, type AgentScope } from './types-agent-keys.js'

/** Prefixes so a bearer token says what it is (an agent key is `cc_live_`). */
export const MCP_OAUTH_ACCESS_PREFIX = 'cc_oat_'
export const MCP_OAUTH_REFRESH_PREFIX = 'cc_ort_'

/**
 * Scopes an OAuth connection may carry (obj 902610). `agents:admin` (changes how
 * bots run), `board:decide` (answers Needs you decisions as the person) and
 * `secrets:use` (sends requests with install secrets injected) stay NAMED-KEY
 * ONLY: each needs a deliberate tick in Settings → Agent keys, and a third-party
 * app that registered itself through open DCR must never get them from a single
 * consent click.
 */
export const OAUTH_EXCLUDED_SCOPES: readonly AgentScope[] = ['agents:admin', 'board:decide', 'secrets:use']
export type OAuthScope = Exclude<AgentScope, 'agents:admin' | 'board:decide' | 'secrets:use'>
export const OAUTH_SCOPES: readonly OAuthScope[] = AGENT_SCOPES.filter(
  (s): s is OAuthScope => !OAUTH_EXCLUDED_SCOPES.includes(s),
)

/**
 * Callback URLs an app may register as a redirect_uri, by default (obj 902610):
 * the documented Claude custom-connector callbacks on claude.ai / claude.com and
 * ChatGPT's stable connector callback (used because this server returns the
 * RFC 9207 `iss` parameter). Whole URLs, not hosts: a code must never be sent to
 * another path on those sites (an open redirect there would leak it, and with
 * open DCR the attacker holds the PKCE verifier). An admin can change the list
 * (Settings → API & MCP). A redirect_uri must equal one entry byte-for-byte.
 */
export const DEFAULT_OAUTH_REDIRECT_URIS: readonly string[] = [
  'https://claude.ai/api/mcp/auth_callback',
  'https://claude.com/api/mcp/auth_callback',
  'https://chatgpt.com/connector_platform_oauth_redirect',
]

/** What the consent screen needs to render, from GET /api/oauth/authorize. */
export interface McpOAuthConsentRequest {
  client: {
    client_id: string
    client_name: string
    client_uri: string | null
    logo_uri: string | null
    /** The host the person is sent back to after they decide. */
    redirect_host: string
  }
  /** Scopes the client asked for (or the default set when it asked for none). */
  requested_scopes: OAuthScope[]
  /** Pre-ticked: requested ∩ the default set (never the human signatures). */
  default_scopes: OAuthScope[]
  /** Workspaces this person may grant (their memberships; every workspace for an admin). */
  workspaces: { slug: string; name: string }[]
  /** The MCP resource the token is for. */
  resource: string
  user: { username: string }
}

/** One connected app (an OAuth grant) in Settings → API & MCP. */
export interface McpOAuthGrantSummary {
  id: number
  client_id: string
  client_name: string
  client_uri: string | null
  scopes: OAuthScope[]
  workspaces: string[]
  created_at: string
  last_used_at: string | null
  revoked_at: string | null
}

/**
 * The MCP OAuth on/off switch (OFF by default) as GET/PUT /api/oauth/settings
 * returns it — cookie admins only. `source: 'env'` = pinned by `env_var` on the
 * server, which the admin switch cannot override.
 */
export interface McpOAuthSwitchView {
  enabled: boolean
  source: 'env' | 'setting' | 'default'
  env_var: string
  locked_by_env: boolean
  /** Exact callback URLs a redirect_uri may be (https only, byte-for-byte match). */
  redirect_uris: string[]
  /**
   * The issuer clients see (from the configured public URL). Null when no
   * public URL is configured: OAuth then stays unavailable (it will not trust
   * the request's Host header) and the switch cannot be turned on.
   */
  issuer: string | null
  /** The MCP URL a person pastes into Claude / ChatGPT (null with no public URL). */
  mcp_url: string | null
}

/** The `error` of the 404 every consent route answers while MCP OAuth is off. */
export const MCP_OAUTH_DISABLED_ERROR = 'mcp_oauth_disabled'
