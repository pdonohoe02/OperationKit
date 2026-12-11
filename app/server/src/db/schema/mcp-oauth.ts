/**
 * OAuth 2.1 authorization server for OUR MCP endpoint (obj 900912).
 *
 * Not to be confused with `connector_oauth_grants` / `dcr_client_registrations`,
 * which hold the tokens WE use to call other people's servers. These tables are
 * the other direction: hosted agents (Claude.ai, ChatGPT) calling /api/mcp.
 *
 * Every secret here is stored as a SHA-256 hash only — client secrets, codes,
 * access tokens and refresh tokens. Additive; no existing table changes.
 */
import type Database from 'better-sqlite3'

export function initMcpOAuthSchema(db: Database.Database): void {
  db.exec(`
    -- RFC 7591 dynamic client registrations.
    CREATE TABLE IF NOT EXISTS mcp_oauth_clients (
      id                          INTEGER PRIMARY KEY AUTOINCREMENT,
      client_id                   TEXT NOT NULL UNIQUE,
      client_secret_hash          TEXT,              -- NULL for a public client (token_endpoint_auth_method none)
      client_name                 TEXT NOT NULL,
      client_uri                  TEXT,
      logo_uri                    TEXT,
      redirect_uris               TEXT NOT NULL,     -- JSON array, exact-match only
      token_endpoint_auth_method  TEXT NOT NULL,     -- none | client_secret_post | client_secret_basic
      created_at                  TEXT NOT NULL DEFAULT (datetime('now')),
      last_used_at                TEXT,
      registered_ip_key           TEXT               -- sha256 of the registering caller's rate-limit key (per-IP pending cap)
    );
    CREATE INDEX IF NOT EXISTS idx_mcp_oauth_clients_ip ON mcp_oauth_clients(registered_ip_key);

    -- One row per consent: who granted which client what.
    CREATE TABLE IF NOT EXISTS mcp_oauth_grants (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id       INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      client_id     TEXT NOT NULL,
      scopes        TEXT NOT NULL,                   -- JSON array of AgentScope
      workspaces    TEXT NOT NULL,                   -- JSON array of slugs; never NULL (always an explicit list)
      resource      TEXT NOT NULL,
      created_at    TEXT NOT NULL DEFAULT (datetime('now')),
      activated_at  TEXT,                            -- first code redemption; NULL = consent given, never used
      last_used_at  TEXT,
      revoked_at    TEXT,
      revoked_reason TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_mcp_oauth_grants_user ON mcp_oauth_grants(user_id);

    -- Authorization codes: single use, 10 minutes, PKCE S256.
    CREATE TABLE IF NOT EXISTS mcp_oauth_codes (
      code_hash       TEXT PRIMARY KEY,
      grant_id        INTEGER NOT NULL REFERENCES mcp_oauth_grants(id) ON DELETE CASCADE,
      client_id       TEXT NOT NULL,
      redirect_uri    TEXT NOT NULL,
      code_challenge  TEXT NOT NULL,
      expires_at      INTEGER NOT NULL,              -- epoch ms
      used_at         INTEGER
    );

    -- Access and refresh tokens. A refresh token is rotated on every use; a
    -- replayed (already rotated) refresh token revokes the whole grant.
    CREATE TABLE IF NOT EXISTS mcp_oauth_tokens (
      token_hash   TEXT PRIMARY KEY,
      grant_id     INTEGER NOT NULL REFERENCES mcp_oauth_grants(id) ON DELETE CASCADE,
      kind         TEXT NOT NULL CHECK (kind IN ('access', 'refresh')),
      expires_at   INTEGER NOT NULL,                 -- epoch ms
      created_at   TEXT NOT NULL DEFAULT (datetime('now')),
      revoked_at   INTEGER,
      rotated_at   INTEGER                           -- refresh only: when it was exchanged
    );
    CREATE INDEX IF NOT EXISTS idx_mcp_oauth_tokens_grant ON mcp_oauth_tokens(grant_id);
  `)
  // MCP OAuth ships OFF (obj 900912 review). Seeded '0' on every install, new
  // or existing; INSERT OR IGNORE never overwrites an admin's choice, and no
  // migration writes '1'. Only PUT /api/oauth/settings (cookie admin) flips it.
  // settings normally exists already (initGatesSchema runs first); same shape if not.
  db.exec('CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
  db.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES ('mcp_oauth_enabled', '0')").run()
}
