/**
 * Shared workspace configuration, workspace repos, integrations, and scoped
 * resource-assignment wire types.
 *
 * Extracted from types-surfaces.ts (F26). Re-exported from `@operationkit/shared` (types.ts).
 */

// ── Scoped agent/skill assignment (obj-2388) ────────────────────────────────
// Reuses the obj-2353/1731 credential scope model (global/workspace/user) and
// ADDS `project` as a new scope target, so an agent OR a skill can be assigned
// to a user / org(=workspace) / project the same way a credential is scoped.
// Semantics generalize Phase-7 `default_agent_pool`: if a resource_type has any
// assignment scoped to a session's workspace or project, availability is
// RESTRICTED to the resolved union (global baseline + matching workspace +
// matching project + matching user); otherwise it is unrestricted (legacy
// allow-any). See services/resource-assignments.ts for resolution.

/** What kind of resource an assignment governs. */
export type ResourceType = 'agent' | 'skill'

/** Scope target for an assignment. `workspace` is the org tier (post-rebrand);
 *  `project` is the new finer tier added by obj-2388. */
export type ResourceScopeType = 'global' | 'workspace' | 'user' | 'project'

/** A stored agent/skill→scope assignment (metadata only; no secrets). */
export interface ResourceAssignment {
  id: number
  resourceType: ResourceType
  resourceId: string // agent name (e.g. 'cmo') or skill name (e.g. 'campaign-audit')
  scopeType: ResourceScopeType
  workspace: string | null
  project: string | null
  userId: number | null
  createdBy: number | null
  createdAt: string
}

/** Body for POST /api/resource-assignments — create-or-ignore an assignment. */
export interface SetResourceAssignmentRequest {
  resourceType: ResourceType
  resourceId: string
  scopeType: ResourceScopeType
  workspace?: string | null
  project?: string | null
  userId?: number | null
}

/** Result of resolving which resources are available to a session context. */
export interface ResolvedResourceAvailability {
  resourceType: ResourceType
  restricted: boolean // false = legacy allow-any (no scoping for this context)
  allowed: string[] // resource_ids available when restricted
}

// ── Workspace Config ──

export interface WorkspaceProject {
  name: string
  description: string
  path: string
  github: string | null
  stack: string[]
}

export interface WorkspaceConfig {
  name: string
  description: string
  context: string
  knowledge: {
    qmd_collection: string
    qmd_filter?: string
    indexes: string[]
  }
  projects: WorkspaceProject[]
}

export interface WorkspacesConfig {
  workspaces: Record<string, WorkspaceConfig>
}

// A repo/project attached to a workspace and persisted in the SQLite
// `workspace_repos` table (admin-managed via the Config page). Distinct from
// the legacy read-only `WorkspaceProject` entries that come from workspaces.json.
export interface WorkspaceRepo {
  id: number
  workspace: string
  name: string
  description: string | null
  github: string | null
  repo_path: string | null
  stack: string[]
  /** Folder inside the checkout that holds living product docs. */
  docs_path: string
  /** When true, the daily docs-breathe Job may open a PR here. */
  docs_enabled: boolean
  created_at: string
  /** obj 901770 — the repo's recurring code-health Job (GET …/repos only). */
  code_health?: CodeHealthJobStatus
  /**
   * obj 902580 — does `repo_path` exist on this server? null when no path is
   * stored. Set by GET/PATCH …/repos; a false value shows the red warning.
   */
  path_exists?: boolean | null
}

/** obj 901770 — state of a repo's recurring code-health Job (off by default). */
export interface CodeHealthJobStatus {
  repo_id: number
  enabled: boolean
  cadence: 'weekly' | 'daily'
  routine_id: number | null
  /** Switched on, but the routine is paused or auto-paused on the Jobs page. */
  paused: boolean
  next_run_at: string | null
  /** A PR over these limits is never auto-merged; a person merges it. */
  limits: { maxFiles: number; maxLines: number }
  /** Why it cannot be switched on (e.g. no GitHub repo linked), else null. */
  unavailable: string | null
}

// ── Workspace integrations (GitHub org + PostHog, connected per workspace) ──

export type IntegrationKind = 'github' | 'posthog'
export type IntegrationStatus = 'connected' | 'error' | 'disconnected'

/**
 * Masked, API-safe view of a workspace integration. Raw secrets (PATs,
 * project/personal API keys) live ONLY in the server DB and are NEVER included
 * here — only a last-4 fingerprint for display. Returned by
 * GET /admin/workspaces/:slug/integrations.
 */
export interface WorkspaceIntegration {
  workspace: string
  kind: IntegrationKind
  status: IntegrationStatus
  error: string | null
  // github
  org: string | null
  token_last4: string | null
  repo_count: number | null
  // posthog
  host: string | null
  project_api_key_last4: string | null
  personal_api_key_last4: string | null
  created_at: string
  updated_at: string
}

/** A repo on a connected GitHub org, surfaced so the UI can pick one to attach. */
export interface GithubOrgRepo {
  name: string
  full_name: string
  private: boolean
  language: string | null
}

/** Body for POST /admin/workspaces/:slug/integrations/github. */
export interface ConnectGithubRequest {
  org: string
  token: string
}

/** Body for POST /admin/workspaces/:slug/integrations/posthog. */
export interface ConnectPosthogRequest {
  host: string
  project_api_key: string
  personal_api_key?: string | null
}
