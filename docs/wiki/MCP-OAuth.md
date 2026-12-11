# MCP OAuth — connect Claude.ai, ChatGPT and other hosted agents

Hosted agents cannot paste a `cc_live_` key: Claude.ai custom connectors and ChatGPT
connectors authenticate with OAuth or not at all. Since obj 900912 the MCP endpoint
(`/api/mcp`) is an OAuth 2.1 protected resource with its own authorization server, built to
the MCP authorization spec (2025-06-18 / 2025-11-25). Agent keys keep working exactly as
before; OAuth is a second way in, not a replacement.

**It is OFF by default.** Nothing below works until an admin turns it on (next section).

## Turning it on (admin, one time per install)

MCP OAuth ships switched off on every install, new or existing. The switch is
`settings.mcp_oauth_enabled`: the schema seeds it `'0'` with `INSERT OR IGNORE`, and no migration
ever writes `'1'`.

1. Sign in to the web app **as an admin**.
2. Open **Settings → API & MCP → Connected apps**.
3. Turn on **Let hosted AI apps sign in (MCP OAuth)**.
4. If this is a Cloudflare Access install, add the Access bypass paths below. That is a deploy step
   for the install owner.

Only a cookie-signed-in admin can flip it: `GET|PUT /api/oauth/settings` (`{"enabled": true}`). A
member, a bearer JWT, an agent key, an OAuth token and a card session token are all refused. Every
change writes an `activity_log` row (`event_type = decision`, title `mcp_oauth_toggled`, metadata
`{kind, enabled, previous, actor_user_id}`).

**While it is off:**

- `/.well-known/oauth-protected-resource[/api/mcp]`, `/.well-known/oauth-authorization-server`,
  `POST /oauth/register`, `/oauth/token` and `/oauth/revoke` answer **404**. The check runs before
  CORS, rate limiting and body parsing, so nothing is written to the DB.
- Every `/api/oauth/*` consent and Connected-apps route except `/settings` answers **404**
  `{"error":"mcp_oauth_disabled"}`. This also runs before auth and writes nothing.
- Any `cc_oat_` access token is a **401** in both `requireAuth` and `agentKeyGuard`, including on
  `/api/mcp`'s own loopback forwards. The token tables are not read.
- `/api/mcp`'s 401 is exactly what it sent before OAuth existed: `WWW-Authenticate: Bearer
  realm="command-center"` (with `, error="invalid_token"` for a bad token). There is no
  `resource_metadata` pointer, so hosted agents do not try to start OAuth.
- The consent screen and Connected apps say sign-in for hosted AI apps is off and that an admin
  turns it on here.
- `cc_live_` keys are unaffected, on or off.

**Turning it off** stops every live `cc_oat_` token on its next request, because the switch is read
on every request and nothing is cached. Grants are kept, not revoked. If it is turned back on, a
connection whose refresh token has not expired (30 days) works again. To end a connection for good,
**Disconnect** it while the switch is on.

**Environment pin.** `CC_MCP_OAUTH_ENABLED=0` (or `=1`) on the server process overrides the setting
either way. The admin switch then shows "Set by the server" and `PUT` answers `409`. Use `=0` as a
hard off that the UI cannot undo.

## What a person does

Client-facing walkthrough for Claude and ChatGPT: [Add Operation Kit as a connector](../CONNECT-CLAUDE-AND-CHATGPT.md).

1. In the app (Claude.ai → Settings → Connectors → Add custom connector, or ChatGPT's
   connector settings), add `https://<your-install-host>/api/mcp`. Nothing else: no key, no
   client id.
2. The app opens this site's **consent screen** (`/oauth/authorize`). Sign in if asked.
3. Pick the **workspaces** and the **permissions** the app gets, then **Allow**. Only the
   permissions the app asked for are offered; done and delete are never pre-ticked.
4. The app is now connected. **Settings → API & MCP → Connected apps** lists it, with
   **Disconnect** (it gets `401` on its next call).

## How it works

| Step | Endpoint | Standard |
| --- | --- | --- |
| Discovery: a call without a token gets `401` + `WWW-Authenticate: Bearer resource_metadata="…"` | `POST /api/mcp` | RFC 9728 §5.1 |
| Protected-resource metadata (`resource`, `authorization_servers`, `scopes_supported`) | `GET /.well-known/oauth-protected-resource[/api/mcp]` | RFC 9728 |
| Authorization-server metadata | `GET /.well-known/oauth-authorization-server` | RFC 8414 |
| Dynamic client registration (public `none`, `client_secret_post`, `client_secret_basic`) | `POST /oauth/register` | RFC 7591 |
| Authorization code + PKCE (**S256 only**), `resource` checked, `iss` returned | `/oauth/authorize` (SPA consent screen) | OAuth 2.1, RFC 8707, RFC 9207 |
| Token: code exchange and refresh (refresh tokens **rotate**) | `POST /oauth/token` | OAuth 2.1 |
| Revocation (refresh token → the whole grant; access token → that token) | `POST /oauth/revoke` | RFC 7009 |

Lifetimes: access token 1 hour, refresh token 30 days (sliding, rotated on every use),
authorization code 10 minutes and single use.

### Same checks as an agent key — by construction

An access token (`cc_oat_…`) resolves to the **same principal an agent key does**: a scope list
(the existing `AGENT_SCOPES`) and an explicit workspace allowlist. So:

- Every MCP tool call is still replayed against the REST route it wraps, over loopback, and
  passes `agentKeyGuard` (scope map, workspace allowlist, response scrub) and the route's own
  checks (membership, `VALID_TRANSITIONS`, session cap, completion gate).
- Every board mutation lands in `objective_audit` with actor `oauth_grant:<id>:OAuth: <app>`.
  A card it creates carries `agent_key_label = "OAuth: <app>"` and a **negative**
  `agent_key_id` (minus the grant id), so it can never be confused with a real key.
- `tools/list` is filtered by the granted scopes, the same as for a key.
- `requireAdmin` refuses any agent principal, so an admin's token never reaches admin routes.

### A token never exceeds the person

- **Workspaces:** the consent screen offers only the person's memberships (an admin: every live
  workspace). The grant stores the ticked list; on **every request** it is intersected again with
  the person's current memberships, so removing someone from a workspace removes it from every
  live token immediately.
- **Scopes:** a subset of what the app asked for; anything wider is refused, not trimmed.
- **Audience:** a token is for `<issuer>/api/mcp` only. Presented straight to
  `/api/objectives` (or anything else) it is a `401`. The MCP server's own loopback forwards
  carry a per-process nonce header (`X-CC-MCP-Forward`) that nothing outside the process knows.
- **No connectors:** an OAuth token reaches none of the person's connected accounts — and
  neither does the worker session of a card it creates or starts (`spawnActor` reads the
  negative `agent_key_id` as "no connector grant").
- **No bot approvals:** a hosted app is not a named bot key, so it cannot attach a delegated
  merge / prod-migration / deploy approval or use bot-approve / claim.
- **Only a person decides:** the consent and Connected-apps routes (`/api/oauth/*`) accept a
  browser cookie session only — never a bearer token, agent key, OAuth token or card session
  token — and sit behind the CSRF guard.

### Storage and logs

Client secrets, authorization codes, access tokens and refresh tokens are stored as SHA-256
digests only (`mcp_oauth_*` tables). Nothing logs a token, code or secret; the test suite checks
both the tables and every console line. A replayed code revokes the whole grant. A rotated
refresh token presented again within 60 seconds (parallel refreshes, a retried request) is
refused but the connection survives; presented later it is treated as stolen and revokes the
grant. A grant goes live when its code is first redeemed — only then does it replace that
person's earlier connection to the same app, so an abandoned reconnect breaks nothing.

### Open registration, contained

Anyone can call `/oauth/register`, so: it is rate-limited per client IP (not per header, through
`express-rate-limit`); one caller (IPv4 address, or IPv6 /56) may hold at most 10 registrations nobody
has approved yet (the 11th is a `429 too_many_pending`; only a SHA-256 of the caller's key is stored,
`mcp_oauth_clients.registered_ip_key`); when the install holds 500 unapproved registrations the
OLDEST one is evicted to make room, so a flood can never lock real connects out; unapproved
registrations are pruned after 1 hour; an app's name is limited to plain characters and stamp words
(`VERIFIED`, `owner`, …) are stripped, because it becomes the label `OAuth: <name>`.

**Redirect URIs (obj 902610): exact callback URLs, byte-for-byte.** A redirect URI must equal one
entry of the admin's allow-list character for character. The list holds whole `https://` URLs (no
port, no userinfo, no fragment, no wildcard), not hosts: with open registration the attacker owns
the client and so knows the PKCE verifier, so any other page on an allowed host (an open redirect, a
user-controlled path) would otherwise receive a victim's code. The default list is the documented
callbacks:

- `https://claude.ai/api/mcp/auth_callback` and `https://claude.com/api/mcp/auth_callback` (Claude
  custom connectors)
- `https://chatgpt.com/connector_platform_oauth_redirect` (ChatGPT's stable connector callback; it
  uses this one because this server returns the RFC 9207 `iss` parameter)

An admin edits the list in **Settings → API & MCP → Connected apps → Allowed sign-in return
addresses** (`PUT /api/oauth/settings {"redirect_uris": [...]}`, cookie admin;
`settings.mcp_oauth_redirect_uris`, recorded in `setting_changes`). The list is re-read at authorize
time, so removing a URL stops every app already registered on it. The authorize request's `redirect_uri` must equal a registered one
byte-for-byte; on a mismatch the consent screen never redirects. On a malformed request it offers
"Return to the app" as a button instead of redirecting on its own.

**Scopes an app can get.** Every agent scope except `board:decide` (answer Needs you decisions as the
person), `agents:admin` (bot High Agency control) and `secrets:use` (send requests with install
secrets injected). Those three stay named-key only: they need a deliberate tick on an agent key, and
a third-party app that registered itself must not get them from one consent click. A grant stored
with one of them earlier never carries it (scopes are re-filtered on every token use). They are not in `scopes_supported`, are dropped from a request, and a consent that
names them is refused.

**Issuer.** The issuer and every metadata URL come from the install's configured public URL
(`resolvePublicBaseUrl`: `CC_PUBLIC_URL`, `APP_BASE_URL`, `OK_DOMAIN`, the `install_public_url`
setting, …), so a client install behind its own domain advertises its own address. **With none
configured, OAuth is unavailable**: the metadata, `/oauth/register`, `/oauth/token`, `/oauth/revoke` and
`/api/oauth/authorize` answer `503` ("set the public URL first"), the switch refuses to turn on (`409
no_public_url`) and `/api/mcp` sends the plain challenge. The issuer, the token resource and the
audience check never follow a client-supplied `Host` header. The one exception is the dev/test flag
`CC_MCP_OAUTH_DEV_REQUEST_ORIGIN=1` (never on a real install). The admin panel shows the resulting
**Connector URL**, or a "set this install's public URL first" note.

## Cloudflare Access (client installs)

A client install puts the whole site behind Cloudflare Access. A hosted agent calls the
endpoints below **server-to-server**, with no Access cookie and no service-token headers, so
they must **bypass Access** or the agent only ever sees the Cloudflare sign-in page:

| Path | Why it must bypass Access |
| --- | --- |
| `/.well-known/oauth-protected-resource` and `/.well-known/oauth-protected-resource/api/mcp` | discovery |
| `/.well-known/oauth-authorization-server` | discovery |
| `/oauth/register` | dynamic client registration |
| `/oauth/token` | code exchange and refresh |
| `/oauth/revoke` | the app disconnecting itself |
| `/api/mcp` | the MCP calls themselves (the OAuth token is the auth) |

**Keep `/oauth/authorize` behind Access.** It is the consent screen a person opens in their
browser; Access signs them in on the way, exactly like the rest of the app. The `/api/oauth/*`
routes it calls also stay behind Access.

Every bypassed path still enforces its own auth: the token and revoke endpoints authenticate
the client, `/api/mcp` requires a valid token, and registration is rate-limited
(20/min per caller; token/revoke 120/min).

**Nothing in obj 900912 / 902610 changed a live Access policy.** `install/api-bypass-paths.conf` only accepts paths under `/api/`, so the `/.well-known/*` and `/oauth/*` paths are not on it yet (follow-up card #902611). Adding the bypass application (one Access
application per path above with a *Bypass — Everyone* policy, or one application with these
paths) is a deploy step for the install owner. `install/cloudflare.sh agent-pass` (a per-tool
service token) remains the way to admit agents that *can* send custom headers.

## Not in scope (yet)

- Client ID Metadata Documents (`client_id_metadata_document_supported: false`): apps register
  with DCR instead.
- OpenID Connect (`id_token`, `/.well-known/openid-configuration`): not needed for MCP.
- Narrowing scope on refresh: a refresh returns the grant's scopes; asking for more is refused.
- Agent-key webhooks: a card filed by an OAuth app has a negative `agent_key_id`, so it matches
  neither a key's webhooks nor the keyless `needs_agent` path. Hosted apps poll.

Code: `app/server/src/lib/mcp-oauth.ts` (model + the on/off switch, `mcpOAuthSwitch`), `routes/mcp-oauth.ts` (public endpoints),
`routes/mcp-oauth-consent.ts` (the person's routes), `client/src/components/oauth/OAuthConsentPage.tsx`,
`client/src/components/account-settings/ConnectedAppsSection.tsx`. Tests: `routes/mcp-oauth.test.ts`.
