/**
 * Shared test-credential and native scoped secrets-store wire types.
 *
 * Extracted from types-surfaces.ts (F26). Re-exported from `@operationkit/shared` (types.ts).
 */

// ── Test Credentials ──

/**
 * Test credential set surfaced through the Settings UI and consumed by the
 * AI Reviewer at session spawn time. `fields` is decrypted on the wire (the
 * SQLite column is AES-256-GCM encrypted at rest via services/crypto.ts).
 */
export interface TestCredential {
  slug: string
  workspace: string
  project: string | null
  label: string
  login_url: string
  /** Plaintext key→value pairs. Server decrypts on read; client never sees
   *  the encrypted form. */
  fields: Record<string, string>
  notes: string | null
  created_by: number | null
  created_at: string
  updated_at: string
}

/** Body for POST /api/test-credentials. Fields are plaintext on the wire and
 *  encrypted server-side before persistence. */
export interface CreateTestCredentialRequest {
  slug: string
  workspace: string
  project?: string | null
  label: string
  login_url: string
  fields: Record<string, string>
  notes?: string | null
}

/** Body for PUT /api/test-credentials/:slug. All fields optional — only
 *  provided keys are updated. `fields`, when present, fully replaces the
 *  encrypted blob. */
export interface UpdateTestCredentialRequest {
  workspace?: string
  project?: string | null
  label?: string
  login_url?: string
  fields?: Record<string, string>
  notes?: string | null
}

// ── Native scoped secrets store (obj-2353) ──
//
// Wire contract for the secrets-store surfaces. These mirror the service-layer
// types in server/src/services/secrets-store.ts EXACTLY. The decrypted value
// NEVER appears in any of these shapes — `SecretSummary` is metadata only, so
// "raw never returned after write" is guaranteed by the type itself.

export type SecretScopeType = 'global' | 'workspace' | 'user' | 'workspace_user'

/** Metadata-only view of a stored secret. NEVER carries the value. */
export interface SecretSummary {
  id: number
  scopeType: SecretScopeType
  workspace: string | null
  userId: number | null
  key: string
  version: number
  createdBy: number | null
  updatedBy: number | null
  createdAt: string
  updatedAt: string
  /** Server-process only: never injected into a session. (Already on the wire; now typed.) */
  serviceOnly?: boolean
  /** obj 900498: operator note about what the secret is for. Never part of the value. */
  description?: string | null
  /** obj 900498: last time the server decrypted it for a real use (spawn, broker, server read). */
  lastUsedAt?: string | null
}

/** One entry in a secret's version history (metadata only). */
export interface SecretVersionSummary {
  version: number
  changedBy: number | null
  changedAt: string
  /** obj 719065: how the value arrived when it was not typed in Settings — e.g.
   *  "agent Grok Bot (key #4) relayed request on card #123". null = Settings / API. */
  via?: string | null
}

/** Body for POST /api/secrets — create-or-update a secret at a scope. The
 *  plaintext `value` is sent once over TLS and encrypted server-side; it is
 *  never echoed back (the response is a `SecretSummary`). */
export interface SetSecretRequest {
  scopeType: SecretScopeType
  workspace?: string | null
  userId?: number | null
  key: string
  value: string
  /** obj 900498: optional. Omitted on an update = keep the existing description. */
  description?: string | null
}

/** Body for POST /api/secrets/rotate (obj 900498) — replace the value of an
 *  EXISTING secret. 404 if it does not exist: rotation never creates. */
export type RotateSecretRequest = SetSecretRequest

/** Body for PATCH /api/secrets/metadata (obj 900498) — description only; the value is untouched. */
export interface SecretMetadataRequest {
  scopeType: SecretScopeType
  workspace?: string | null
  userId?: number | null
  key: string
  /** null or '' clears it. */
  description: string | null
}

/** One row of the append-only secrets audit log (obj 900498). There is no value field. */
export interface SecretAuditEntry {
  id: number
  actorUserId: number | null
  actorUsername: string | null
  /** create | update | rotate | describe | delete | rollback | read | inject | use | reveal_attempt */
  action: string
  scope: string
  key: string
  at: string
  secretId: number | null
  /** ui | api | spawn | broker | server | … — how it reached the store. */
  source: string | null
  detail: string | null
}

/** GET /api/secrets/audit response. Pass `nextBeforeId` back as `beforeId` for the next page. */
export interface SecretAuditPage {
  entries: SecretAuditEntry[]
  nextBeforeId: number | null
}

/** Body for POST /api/secrets/rollback — re-apply a prior version as a new one. */
export interface RollbackSecretRequest {
  scopeType: SecretScopeType
  workspace?: string | null
  userId?: number | null
  key: string
  toVersion: number
}

/** Body for POST /api/secrets/move — re-scope an existing secret WITHOUT
 *  re-entering its value. The server re-parents the row (same ciphertext, same
 *  version history); the plaintext is never decrypted, sent, or returned. */
export interface MoveSecretRequest {
  scopeType: SecretScopeType
  workspace?: string | null
  userId?: number | null
  key: string
  to: {
    scopeType: SecretScopeType
    workspace?: string | null
    userId?: number | null
  }
}

/** GET /api/secrets/principals — the organizations and users the caller may
 *  target when choosing a scope. Powers the admin scope pickers so the UI never
 *  has to ask for a raw numeric user id. Members receive only themselves and
 *  their own organizations; admins receive everything. */
export interface SecretPrincipals {
  /** `workspace` slugs, surfaced in the UI under the label "Organization". */
  organizations: { slug: string; name: string }[]
  users: { id: number; username: string }[]
  /** True when the caller may address the `global` (Command-Center-wide) scope. */
  canUseGlobal: boolean
}

/** A row from GET /api/secrets/access-log (global admin only). */
export interface SecretAccessLogEntry {
  actorUserId: number | null
  action: string
  scope: string
  key: string
  at: string
}

// ── Agent env access + secrets broker (obj 902603) ──────────────────────────
// ONE spelling of where an admin fixes these, used by the worker prompt, the
// broker's 401 body and the Settings → Secrets page, so the words an agent
// gives a person always match a real section and button.

/** The Settings → Secrets section that edits the enforce-mode env allow list. */
export const AGENT_ENV_ACCESS_LOCATION = 'Settings → Secrets → Shared → Agent env access'
/** The button in that section that adds one allow-list entry. */
export const AGENT_ENV_ACCESS_ADD_BUTTON = 'Allow'
/** Where the secrets broker switch (`settings.session_secret_access`) lives. */
export const SECRETS_BROKER_LOCATION = 'Settings → Secrets → Shared → Agent env access → Secrets broker'
/** The button that turns the secrets broker on. */
export const SECRETS_BROKER_ON_BUTTON = 'Turn on secrets broker'
/** Same anchor id the page gives the section (deep link: `/settings/secrets?view=shared#agent-env-access`). */
export const AGENT_ENV_ACCESS_ANCHOR = 'agent-env-access'

/** GET /api/secrets/env-policy (global admin). Names and counts only, never a value. */
export interface EnvPolicyAllowlistEntry {
  id: number
  subjectType: 'agent' | 'skill'
  subject: string
  key: string
  createdBy: number | null
  createdAt: string
}
export interface EnvPolicyUsageRow {
  agent: string
  key: string
  sessions: number
  uses: number
  lastSeenAt: string
  withheldSessions: number
}
export interface EnvPolicyResponse {
  mode: 'migration' | 'enforce'
  allowlist: EnvPolicyAllowlistEntry[]
  report: { mode: 'migration' | 'enforce'; sinceDays: number; rows: EnvPolicyUsageRow[]; suggestions: Record<string, string[]> }
}

/** GET/PUT /api/secrets/session-broker — the `session_secret_access` switch. */
export interface SessionBrokerStatus {
  enabled: boolean
}
