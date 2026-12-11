/**
 * Prompt-builder workdir, agent maps, and on-behalf user resolution —
 * extracted from prompt-builder.ts (behavior frozen).
 *
 * No prompt assembly. buildPrompt stays on the prompt-builder.ts facade.
 */
import fs from 'fs'
import path from 'path'
import type { Objective } from '@operationkit/shared'
import { getDb } from '../db/index.js'
import { AI_WORKSPACE_DIR } from '../config.js'
import { resolveAgentWorkdir } from './agent-registry.js'
import { personaOwnershipBlocked } from './agent-chat/bot-workspaces.js'
import { builtinsEnabled, loadChatAgents } from './agent-chat/agent-defs.js'
import { getWorkspace } from './workspaces.js'
import { parseAgentFile, renderAgentInstructions } from './agent-file.js'
import { resolvePublicBaseUrl } from '../lib/public-url.js'
import {
  AGENTS_DIR,
  WORKSPACES_JSON,
  PROJECTS_DIR,
  HOME_DIR,
} from '../config.js'

// ── On-behalf-of user resolution ──

export interface OnBehalfUser {
  username: string
  role: 'admin' | 'member'
  workspaces: string[]
  profilePathAbs: string | null
}

/**
 * Look up the human the session is working on behalf of. Order of preference:
 *  1. assigned_user_id  — explicit ownership
 *  2. created_by        — fallback to whoever filed the objective
 * Returns null when neither field is set (legacy rows or pre-multi-user).
 *
 * Also resolves an optional per-user profile file at
 *   ~/ai-workspace/users/<username>/profile.md
 * which sessions read for tone/preference/access defaults. The absolute path
 * is included so the prompt can reference it (the spawn shell HOME is the
 * ccuser dir, not the install home, so ~/ in instructions won't resolve correctly).
 */
export function resolveOnBehalfUser(objective: Objective): OnBehalfUser | null {
  const userId = objective.assigned_user_id ?? objective.created_by
  if (!userId) return null
  try {
    const db = getDb()
    const row = db
      .prepare("SELECT username, role FROM users WHERE id = ?")
      .get(userId) as { username: string; role: 'admin' | 'member' } | undefined
    if (!row) return null
    const wsRows = db
      .prepare("SELECT workspace FROM user_workspaces WHERE user_id = ?")
      .all(userId) as { workspace: string }[]
    const profileAbs = `${AI_WORKSPACE_DIR}/users/${row.username}/profile.md`
    return {
      username: row.username,
      role: row.role,
      workspaces: wsRows.map(r => r.workspace),
      profilePathAbs: fs.existsSync(profileAbs) ? profileAbs : null,
    }
  } catch (err) {
    console.warn(`[session-manager] resolveOnBehalfUser(${userId}) failed:`, (err as Error).message)
    return null
  }
}

// ── Constants ──

export const MAX_OBJECTIVE_HISTORY_CHARS = 20000
export const OBJ_COMPACTION_THRESHOLD = 30
export const OBJ_COMPACTION_TAIL_TURNS = 15
export const COMPACTION_SESSION_SENTINEL = 'compaction'

export type ObjectiveTurn = { role: 'user' | 'assistant'; text: string }

// ── Functions ──

/** Read agent instructions file server-side to inline into prompts (saves setup tool calls) */
/**
 * An agent installed from an agent file (obj 719986) lives at
 * `<AGENT_FILES_DIR|AGENTS_DIR>/<slug>/agent.yaml` (or agent.md). When present
 * and valid it wins over a legacy flat `<slug>.md` persona.
 */
function readAgentFileInstructions(agentName: string): string | null {
  if (!/^[a-z0-9][a-z0-9-]{1,40}$/.test(agentName)) return null
  const dir = path.join(process.env.AGENT_FILES_DIR || AGENTS_DIR, agentName)
  for (const name of ['agent.yaml', 'agent.yml', 'agent.md']) {
    const p = path.join(dir, name)
    let text: string
    try {
      text = fs.readFileSync(p, 'utf-8')
    } catch {
      continue
    }
    const r = parseAgentFile(text, { filename: p })
    if (r.ok) return renderAgentInstructions(r.agent)
    console.warn(`[prompt-builder] agent file ${p} is invalid; falling back to the legacy persona`)
    return null
  }
  return null
}

export function readAgentInstructions(agentName: string): string | null {
  const fromFile = readAgentFileInstructions(agentName)
  if (fromFile) return fromFile
  try {
    const agentPath = path.join(AGENTS_DIR, `${agentName}.md`)
    const content = fs.readFileSync(agentPath, 'utf-8')
    // Truncate to ~4000 chars to keep prompt reasonable
    return content.length > 4000 ? content.slice(0, 4000) + '\n\n[... truncated — read full file at ~/ai-workspace/agents/' + agentName + '.md]' : content
  } catch {
    return null
  }
}

/**
 * Who actually works a card (obj 900948, review of PR 797).
 *
 * `agent_context` is normally a WORKER PERSONA: a registry row with a prompt
 * file under ~/ai-workspace/agents and a working directory. A card owned by a
 * CHAT BOT carries the bot's slug instead (chat-filed cards, High Agency
 * wakes), and a chat bot is neither: a built-in bot has no file there at all,
 * so the session opened with "read <a file that does not exist>" and ran in
 * the home folder instead of the persona's.
 *
 * So for a slug that is not a worker persona but IS a chat bot — OR (obj
 * 901026, "a bot and an agent are the same thing") a slug that IS also a
 * worker persona but names a bot EXPLICITLY granted this card's workspace AND
 * is not one of the five protected default-roster personas
 * (`personaOwnershipBlocked`, obj 901026 review fix) — which supersedes the
 * persona for that workspace:
 *   - `persona` — the workspace's default worker persona (pool[0], else
 *     'general'), unless the bot has its own installed agent file, whose
 *     instructions keep being inlined as before;
 *   - `workdirPersona` — always that default persona (a chat bot has no
 *     working directory of its own);
 *   - `bot` — the bot, so the prompt can say whose card this is. The card's
 *     agent_context, owner and description are untouched.
 * Every other slug (a plain persona, a cto/cmo/coo/cfo/general card even when a
 * same-slugged bot is granted, or a persona-slug bot with no grant for this
 * workspace) resolves to itself, exactly as before.
 */
export interface CardWorker {
  persona: string
  workdirPersona: string
  bot: { slug: string; name: string } | null
}

export function resolveCardWorker(objective: Pick<Objective, 'agent_context' | 'workspace'>): CardWorker {
  const slug = String(objective.agent_context ?? '').trim()
  const self: CardWorker = { persona: slug, workdirPersona: slug, bot: null }
  if (!slug) return self
  try {
    if (personaOwnershipBlocked(slug, objective.workspace)) return self
    const bot = loadChatAgents({ includeBuiltins: builtinsEnabled(), includeDemo: false }).agents.find(a => a.slug === slug)
    if (!bot) return self
    const pool = objective.workspace ? getWorkspace(objective.workspace)?.default_agent_pool : null
    const fallback = pool && pool.length > 0 ? pool[0] : 'general'
    return {
      persona: readAgentFileInstructions(slug) ? slug : fallback,
      workdirPersona: fallback,
      bot: { slug, name: bot.name || slug },
    }
  } catch {
    return self
  }
}

/** Expand a leading `~` and drop trailing slashes. Relative paths are rejected (`null`). */
function expandRepoPath(raw: string): string | null {
  const p = raw.trim().replace(/^~(?=\/|$)/, HOME_DIR).replace(/\/+$/, '')
  return p.startsWith('/') ? p : null
}

function isBareProjectsRoot(p: string): boolean {
  return path.resolve(p) === path.resolve(PROJECTS_DIR) || path.resolve(p) === '/'
}

/** workspace_repos.repo_path rows for a project name, the objective's own workspace first. */
export function loadDbRepoPaths(project: string, workspace: string): string[] {
  return loadDbRepoEntries(project, workspace).map(r => r.repo_path)
}

/** workspace_repos rows (workspace + repo_path) for a project name, the objective's own workspace first. */
export function loadDbRepoEntries(project: string, workspace: string): Array<{ workspace: string; repo_path: string }> {
  try {
    return getDb()
      .prepare(
        `SELECT workspace, repo_path FROM workspace_repos
          WHERE name = ? AND repo_path IS NOT NULL AND TRIM(repo_path) != ''
          ORDER BY (workspace = ?) DESC, id ASC`,
      )
      .all(project, workspace) as Array<{ workspace: string; repo_path: string }>
  } catch {
    return []
  }
}

/** One checkout path resolveWorkdir looked at for a project-linked card. */
export interface TriedRepoPath {
  source: 'workspaces.json' | 'workspace_repos'
  workspace: string
  path: string
  /** Why it was not used: the folder is missing, or the path is the bare projects root / not absolute. */
  problem: 'missing' | 'projects_root' | 'not_absolute'
}

/** Where an admin edits a workspace's repo paths (Settings → Workspaces → Repos & projects). */
export function workspaceRepoSettingsPath(workspace: string): string {
  return `/settings/workspaces?workspace=${encodeURIComponent(workspace)}#repos`
}

/**
 * obj 902580 — a project-linked card whose repo folder is missing on this
 * server. Names every path tried, which are missing, and the Settings page
 * where the path can be edited. The status route turns it into a 409 with
 * these fields instead of a bare 500.
 */
export class RepoPathMissingError extends Error {
  readonly code = 'repo_path_missing'
  constructor(
    message: string,
    readonly objectiveId: number,
    readonly project: string,
    readonly workspace: string,
    readonly tried: TriedRepoPath[],
    readonly settingsPath: string,
    readonly settingsUrl: string,
  ) {
    super(message)
    this.name = 'RepoPathMissingError'
  }
}

const PROBLEM_TEXT: Record<TriedRepoPath['problem'], string> = {
  missing: 'missing on this server',
  projects_root: 'the bare projects folder, not a repo',
  not_absolute: 'not an absolute path',
}

function safePublicBase(): string {
  try { return resolvePublicBaseUrl() } catch { return '' }
}

// Load workspaces config for project path resolution
export function loadWorkspacesConfig(): Record<string, { projects: Array<{ name: string; path: string }> }> | null {
  try {
    const content = fs.readFileSync(WORKSPACES_JSON, 'utf-8')
    return JSON.parse(content).workspaces
  } catch {
    return null
  }
}

/**
 * Resolve the directory a session for `objective` should run in.
 *
 * For a project-linked objective the directory MUST be the project's real
 * checkout, because every project-scoped session is isolated into a git worktree
 * cut from it. Two safety invariants (obj 1451):
 *
 *  1. Search EVERY workspace, not just `objective.workspace`. A project is
 *     registered under one workspace (e.g. operationkit under
 *     'operator'), but objectives can be tagged with a different workspace
 *     (e.g. 'example'). The old code only looked in `workspaces[objective.workspace]`,
 *     so an example-tagged operationkit objective missed the lookup and fell
 *     through to the bare projects root.
 *
 *  2. FAIL CLOSED for a project-linked objective that resolves to nothing.
 *     Never return the bare `PROJECTS_DIR` root (the `cto` registry-workdir fallback):
 *     that root is not a git repo, so `ensureWorktree` fails and the session
 *     spawns UNGUARDED in the live tree — the 2026-04-25 crash-loop class. We
 *     throw a descriptive error instead so the spawn aborts before any status
 *     mutation and the operator sees a blocked card, not a silent unguarded run.
 *
 * `deps` is injectable purely for hermetic unit testing; production passes none.
 */
export function resolveWorkdir(
  objective: Objective,
  deps: {
    workspaces?: Record<string, { projects: Array<{ name: string; path: string }> }> | null
    existsSync?: (p: string) => boolean
    /** DB-registered checkouts for a project name (workspace_repos.repo_path). */
    dbRepoPaths?: (project: string, workspace: string) => string[]
    /** Same, with each row's workspace (wins over `dbRepoPaths`). */
    dbRepoEntries?: (project: string, workspace: string) => Array<{ workspace: string; repo_path: string }>
    /** Public base URL for the Settings link in the error (tests). */
    publicBaseUrl?: () => string
  } = {},
): string {
  const existsSync = deps.existsSync ?? fs.existsSync
  // If objective has a linked project, resolve its path from workspaces.json.
  if (objective.project) {
    const tried: TriedRepoPath[] = []
    const workspaces =
      deps.workspaces !== undefined ? deps.workspaces : loadWorkspacesConfig()
    if (workspaces) {
      // Search the objective's OWN workspace first (preserves prior behaviour
      // when the project lives there), then EVERY other workspace.
      type WsEntry = { projects: Array<{ name: string; path: string }> }
      const candidates: Array<[string, WsEntry | undefined]> = [
        [objective.workspace, workspaces[objective.workspace]],
        ...Object.entries(workspaces).filter(([name]) => name !== objective.workspace),
      ]
      const ordered = candidates.filter((e): e is [string, WsEntry] => !!e[1])
      for (const [wsName, ws] of ordered) {
        const proj = ws.projects?.find(p => p.name === objective.project)
        if (proj) {
          const resolved = proj.path.replace('~', HOME_DIR).replace(/\/+$/, '')
          if (existsSync(resolved)) return resolved
          tried.push({ source: 'workspaces.json', workspace: wsName, path: resolved, problem: 'missing' })
        }
      }
    }
    // Fallback: a repo registered through the Config page / admin API lives in the
    // DB `workspace_repos` table. Fresh installs never had a workspaces.json, so
    // without this a repo registered via POST /api/admin/workspaces/:slug/repos
    // could never be resolved. Same rules as above: own workspace first, the path
    // must exist, and the bare projects root is NEVER accepted.
    const dbEntries = deps.dbRepoEntries
      ? deps.dbRepoEntries(objective.project, objective.workspace)
      : deps.dbRepoPaths
        ? deps.dbRepoPaths(objective.project, objective.workspace).map(repo_path => ({ workspace: objective.workspace, repo_path }))
        : loadDbRepoEntries(objective.project, objective.workspace)
    for (const { workspace: rowWs, repo_path: raw } of dbEntries) {
      const resolved = expandRepoPath(raw)
      if (!resolved || isBareProjectsRoot(resolved)) {
        tried.push({ source: 'workspace_repos', workspace: rowWs, path: raw, problem: resolved || raw.trim().startsWith('/') ? 'projects_root' : 'not_absolute' })
        continue
      }
      if (existsSync(resolved)) return resolved
      tried.push({ source: 'workspace_repos', workspace: rowWs, path: resolved, problem: 'missing' })
    }
    // Project-linked but unresolvable to an existing checkout → FAIL CLOSED.
    // Do NOT fall back to the bare projects root, which would spawn an unguarded
    // session in the live tree. obj 902580: name every path tried and where to fix it.
    const settingsWs = tried.find(t => t.source === 'workspace_repos')?.workspace ?? tried[0]?.workspace ?? objective.workspace
    const settingsPath = workspaceRepoSettingsPath(settingsWs)
    const base = (deps.publicBaseUrl ?? safePublicBase)()
    const settingsUrl = base ? `${base.replace(/\/+$/, '')}${settingsPath}` : settingsPath
    const triedText = tried.length > 0
      ? tried.map(t => `${t.path} (${t.source === 'workspace_repos' ? 'repo setting' : 'workspaces.json'}, workspace ${t.workspace}) — ${PROBLEM_TEXT[t.problem]}`).join('; ')
      : 'none — the project is not registered as a repo in any workspace'
    const fix = tried.length > 0
      ? `Fix the folder in Settings → Workspaces → ${settingsWs} → Repos & projects → Edit path: ${settingsUrl}`
      : `Add "${objective.project}" as a repo with its folder in Settings → Workspaces → ${settingsWs} → Repos & projects: ${settingsUrl}`
    throw new RepoPathMissingError(
      `Card #${objective.id} cannot start: the repo folder for project "${objective.project}" is missing on this server. ` +
        `Paths tried: ${triedText}. ${fix}. ` +
        `(resolveWorkdir: no workspace in workspaces.json nor any workspace_repos.repo_path maps it to an existing checkout; ` +
        `Refusing to fall back to the bare projects root "${PROJECTS_DIR}", which would spawn an UNGUARDED session — obj 1451 fail-closed.)`,
      objective.id,
      objective.project,
      settingsWs,
      tried,
      settingsPath,
      settingsUrl,
    )
  }
  // Non-project objective → agent-based workdir (unchanged).
  return resolveAgentWorkdir(resolveCardWorker(objective).workdirPersona)
}

