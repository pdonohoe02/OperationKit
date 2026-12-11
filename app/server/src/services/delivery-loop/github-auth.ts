/**
 * GitHub access for the delivery loop (obj 902620).
 *
 * Before this, the loop asked `resolveMergeGithubAuth` (the grant-merge chain),
 * which checks the admin's connection with a use of `{ workspace }` and NO
 * agent. A "Who can use it" rule on that connection that names agents (or the
 * `connector_access_default_deny` setting) then answers `access_rule` /
 * `no_grant`, while every card worker passes, because the worker's broker asks
 * with `{ agent: card.agent_context, workspace }`. The private-repo fetch also
 * passes: it reads the owner's token with no use at all. So a working
 * credential existed and the loop reported `github_credential_missing`.
 *
 * The loop now resolves GitHub access per card, server-side, in this order:
 *
 *   1. the workspace's GitHub integration token (Settings → Workspaces);
 *   2. the GitHub connection of the admin who switched the loop on, checked
 *      for the same use a card worker presents (the card's agent + workspace);
 *   3. exactly the credential the card's own worker gets for this repo
 *      (`githubCredentialForCard`, the broker path: a Settings → Secrets
 *      GH_TOKEN the card may hold, else the card owner's connection, under
 *      the owner's rules);
 *   4. the server's own GitHub login (env token or a gh hosts.yml).
 *
 * A source whose stored scopes are known to be too narrow (a classic token
 * without `repo`) is skipped; when nothing else is usable the result is
 * `github_scope_missing` with what it needs, never a silent wait.
 *
 * Token values never leave this module except on a `gh` child's env
 * (`ghExecWithToken`): no log line, error text, status row or API response
 * carries one. `why` strings name sources and reasons only.
 */
import type { Objective } from '@operationkit/shared'
import type { ExecFn } from '../ci-green-gate-decide.js'

export type LoopGithubSource = 'workspace_integration' | 'admin_connection' | 'card_worker_credential' | 'server_login'

/** What a merge needs; shown in the scope-missing reason and in Settings. */
export const LOOP_GITHUB_NEEDS =
  'write access to the repository: Contents: write and Pull requests: write (a classic token needs the repo scope)'

/** Where an admin connects or fixes their GitHub token in the app. */
export const LOOP_GITHUB_CONNECT_PATH = '/settings/integrations'

export type LoopGithubAuth =
  | { ok: true; exec: ExecFn; source: LoopGithubSource; userId?: number | null }
  | { ok: false; code: 'github_credential_missing' | 'github_scope_missing'; why: string; needs?: string }

export interface LoopGithubQuery {
  /** The card whose PR the loop is working on (null for the deploy step's reads). */
  card?: Pick<Objective, 'id' | 'workspace' | 'agent_context' | 'assigned_user_id' | 'created_by'> | null
  /** The card's workspace (or the loop's first workspace when there is no card). */
  workspace?: string | null
  /** `owner/repo` of the PR. */
  repo?: string | null
  /** The admin the loop acts for (`loopOwnerPerson`). */
  grantorUserId?: number | null
}

/** Injectable for tests. Every default reads the real store; none returns a token to the caller. */
export interface LoopGithubDeps {
  env?: NodeJS.ProcessEnv
  workspaceToken?: (workspace: string) => string | null
  /** The admin's connection for this use: a token, or the reason it was withheld. */
  personToken?: (userId: number, use: { agent?: string; workspace?: string }) => { token: string | null; reason?: string }
  /** Stored token type + scopes for a person's connection (masked summary, no token). */
  personScopes?: (userId: number) => { token_type: string; scopes: string | null } | null
  /** The card worker's own credential for the repo. */
  cardToken?: (card: NonNullable<LoopGithubQuery['card']>, repo: string) => Promise<{ token: string | null; reason?: string; ownerUserId: number | null; source?: 'secret' | 'connection' }>
  serverGhLogin?: (env: NodeJS.ProcessEnv) => boolean
  tokenExec?: (token: string) => ExecFn
  serverExec?: ExecFn
}

/**
 * True when a stored classic token's scopes are known and do not include
 * `repo` (needed to merge in a private repo). Fine-grained tokens report no
 * scopes, so they are never judged here; a 403 from GitHub catches them.
 */
export function classicScopesTooNarrow(info: { token_type: string; scopes: string | null } | null | undefined): boolean {
  if (!info || info.token_type !== 'pat_classic') return false
  const raw = (info.scopes ?? '').trim()
  if (!raw) return false
  const list = raw.split(/[\s,]+/).map(s => s.trim().toLowerCase()).filter(Boolean)
  return !list.includes('repo')
}

/**
 * GitHub's answer when the credential reached it but may not do the thing.
 * Returns what is missing, or null for any other error.
 */
export function githubScopeErrorNeeds(message: string | null | undefined): string | null {
  const m = String(message ?? '')
  if (
    /Resource not accessible by (personal access token|integration)/i.test(m) ||
    /does not have the correct permissions to execute/i.test(m) ||
    /must have (push|write|admin) access/i.test(m) ||
    /Permission to [^ ]+ denied/i.test(m) ||
    /HTTP 403/i.test(m) && /(merge|update-branch|update_branch|pulls)/i.test(m)
  ) return LOOP_GITHUB_NEEDS
  if (/Could not resolve to a Repository with the name/i.test(m)) return 'read and write access to this private repository (Contents: write, Pull requests: write; a classic token needs the repo scope)'
  return null
}

/** The scope-missing reason line, in one place (logs, status rows, Settings). */
export function scopeMissingWhy(needs: string, source?: string): string {
  return `github_scope_missing: needs ${needs}${source ? ` (credential tried: ${source})` : ''}. Connect GitHub with that access in Settings → Integrations → GitHub.`
}

const SOURCE_LABEL: Record<LoopGithubSource, string> = {
  workspace_integration: 'the workspace GitHub integration',
  admin_connection: "the loop admin's GitHub connection",
  card_worker_credential: "the card worker's GitHub credential",
  server_login: "the server's own GitHub login",
}
export function loopGithubSourceLabel(s: LoopGithubSource): string {
  return SOURCE_LABEL[s]
}

async function defaults(env: NodeJS.ProcessEnv): Promise<Required<Omit<LoopGithubDeps, 'env'>>> {
  const [grant, ci, guard, tokens, integrations, broker, spawnEnv] = await Promise.all([
    import('../grant-merge-github-auth.js'),
    import('../ci-green-gate-github.js'),
    import('../connector-guard.js'),
    import('../user-github-tokens.js'),
    import('../workspace-integrations.js'),
    import('../connector-broker.js'),
    import('../session-spawn-env.js'),
  ])
  return {
    workspaceToken: ws => {
      const cfg = integrations.getRawConfig(ws, 'github')
      return typeof cfg?.token === 'string' && cfg.token ? cfg.token : null
    },
    personToken: (userId, use) => {
      const actor = { kind: 'server' as const, reason: 'delivery-loop' }
      const d = guard.checkConnectorCredential({ connectorId: tokens.CONNECTOR_ID, ownerUserId: userId, actor, use })
      if (!d.allowed) return { token: null, reason: d.reason }
      const t = tokens.getDecryptedForUser(userId, actor)
      return t ? { token: t } : { token: null, reason: 'not_connected' }
    },
    personScopes: userId => {
      const s = tokens.getForUser(userId)
      return s ? { token_type: s.token_type, scopes: s.scopes } : null
    },
    cardToken: async (card, repo) => {
      const ownerUserId = spawnEnv.resolveActingUserId(card)
      const full = card as Objective
      const r = broker.githubCredentialForCard(full, ownerUserId, repo)
      return r.ok ? { token: r.token, ownerUserId, source: r.source } : { token: null, reason: r.code, ownerUserId }
    },
    serverGhLogin: grant.serverGhLoginPresent,
    tokenExec: (t: string) => grant.ghExecWithToken(t, env),
    serverExec: (file, args) => ci.defaultExec(file, args),
  }
}

/** Resolve GitHub access for one card. Never throws; never returns or logs a token. */
export async function resolveLoopGithubAuth(q: LoopGithubQuery, deps: LoopGithubDeps = {}): Promise<LoopGithubAuth> {
  const env = deps.env ?? process.env
  let d: Required<Omit<LoopGithubDeps, 'env'>>
  try {
    const base = await defaults(env)
    d = { ...base, ...Object.fromEntries(Object.entries(deps).filter(([k, v]) => k !== 'env' && v != null)) } as Required<Omit<LoopGithubDeps, 'env'>>
  } catch (err) {
    return { ok: false, code: 'github_credential_missing', why: `the credential store could not be read (${String((err as Error).message).slice(0, 120)})` }
  }
  const workspace = String(q.workspace ?? q.card?.workspace ?? '').trim()
  const tried: string[] = []
  let narrow: LoopGithubSource | null = null

  // 1. Workspace integration.
  if (workspace) {
    try {
      const t = d.workspaceToken(workspace)
      if (t) return { ok: true, exec: d.tokenExec(t), source: 'workspace_integration' }
      tried.push(`workspace "${workspace}" has no GitHub integration`)
    } catch {
      tried.push('the workspace GitHub integration could not be read')
    }
  }

  // 2. The admin who switched the loop on, for the use a card worker presents.
  const grantor = typeof q.grantorUserId === 'number' && q.grantorUserId > 0 ? q.grantorUserId : null
  if (grantor != null) {
    try {
      const use: { agent?: string; workspace?: string } = {}
      if (workspace) use.workspace = workspace
      const agent = String(q.card?.agent_context ?? '').trim()
      if (agent) use.agent = agent
      const r = d.personToken(grantor, use)
      if (r.token) {
        if (classicScopesTooNarrow(d.personScopes(grantor))) {
          narrow ??= 'admin_connection'
          tried.push(`admin #${grantor}'s GitHub token lacks the repo scope`)
        } else {
          return { ok: true, exec: d.tokenExec(r.token), source: 'admin_connection', userId: grantor }
        }
      } else {
        tried.push(`admin #${grantor}'s GitHub connection: ${r.reason ?? 'unavailable'}`)
      }
    } catch {
      tried.push(`admin #${grantor}'s GitHub connection could not be read`)
    }
  } else {
    tried.push('no admin switched the loop on')
  }

  // 3. The same credential the card's own worker uses for this repo.
  const repo = String(q.repo ?? '').trim()
  if (q.card && repo) {
    try {
      const r = await d.cardToken(q.card, repo)
      if (r.token) {
        const owner = r.ownerUserId
        if (r.source !== 'secret' && owner != null && classicScopesTooNarrow(d.personScopes(owner))) {
          narrow ??= 'card_worker_credential'
          tried.push(`card owner #${owner}'s GitHub token lacks the repo scope`)
        } else {
          return { ok: true, exec: d.tokenExec(r.token), source: 'card_worker_credential', userId: owner }
        }
      } else {
        tried.push(`card #${q.card.id}'s worker credential: ${r.reason ?? 'unavailable'}`)
      }
    } catch {
      tried.push(`card #${q.card.id}'s worker credential could not be read`)
    }
  }

  // 4. The server's own login.
  if (env.GH_TOKEN || env.GITHUB_TOKEN) return { ok: true, exec: d.serverExec, source: 'server_login' }
  try {
    if (d.serverGhLogin(env)) return { ok: true, exec: d.serverExec, source: 'server_login' }
  } catch { /* none */ }
  tried.push('the server has no GitHub login')

  if (narrow) return { ok: false, code: 'github_scope_missing', needs: LOOP_GITHUB_NEEDS, why: scopeMissingWhy(LOOP_GITHUB_NEEDS, loopGithubSourceLabel(narrow)) }
  return { ok: false, code: 'github_credential_missing', why: `no usable GitHub credential: ${tried.join('; ')}. Connect GitHub in Settings → Integrations → GitHub.` }
}
