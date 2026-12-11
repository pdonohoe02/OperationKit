/**
 * obj 902606 (client issue #11) — turn the free-text `project` an agent key /
 * MCP caller sends into what the board actually keys on.
 *
 * Two different things share the word "project" on a card:
 *  - `objectives.project`    the REPO link (a registered repo name), which
 *                            resolveWorkdir needs to start a session;
 *  - `objectives.project_id` the board project (`projects` row), which the app
 *                            sets and the board/PR linking groups by.
 * A bot that sent `project: "trademark-rating"` (a board project's name, or a
 * repo that is not registered) got a card with no project_id that could never
 * start ("isn't registered under any workspace"). This resolves the text, in
 * the card's OWN workspace only, to a registered repo and/or a projects row.
 * Nothing matching = the caller gets a 400 listing what IS registered.
 */
import type Database from 'better-sqlite3'
import { loadWorkspacesConfig } from './prompt-builder-workdir.js'

export interface ProjectRefMatch {
  ok: true
  /** Canonical registered repo name (what resolveWorkdir matches), or null when only a board project matched. */
  repo: string | null
  /** Board project row in the same workspace, or null. */
  projectRow: { id: number; name: string } | null
}
export interface ProjectRefMiss {
  ok: false
  error: string
  code: 'unknown_project'
  workspace: string
  registered_projects: Array<{ id: number; name: string }>
  registered_repos: string[]
}
export type ProjectRefResult = ProjectRefMatch | ProjectRefMiss

export interface ProjectRefDeps {
  /** workspaces.json project (repo) names for a workspace. */
  jsonRepoNames?: (workspace: string) => string[]
}

/** Lower-case, trimmed, last path segment, without `owner/` and `.git`. */
export function normalizeProjectText(text: string): string {
  let t = text.trim().toLowerCase().replace(/\/+$/, '')
  const slash = t.lastIndexOf('/')
  if (slash >= 0) t = t.slice(slash + 1)
  return t.replace(/\.git$/, '')
}

function defaultJsonRepoNames(workspace: string): string[] {
  const ws = loadWorkspacesConfig()?.[workspace]
  return (ws?.projects ?? []).map(p => p.name).filter((n): n is string => typeof n === 'string' && n.length > 0)
}

function workspaceRepos(db: Database.Database, workspace: string, deps: ProjectRefDeps): Array<{ name: string; keys: string[] }> {
  const out: Array<{ name: string; keys: string[] }> = []
  try {
    const rows = db.prepare('SELECT name, github FROM workspace_repos WHERE workspace = ? ORDER BY id').all(workspace) as Array<{ name: string; github: string | null }>
    for (const r of rows) {
      const keys = [normalizeProjectText(r.name)]
      if (r.github) keys.push(normalizeProjectText(r.github))
      out.push({ name: r.name, keys })
    }
  } catch { /* no table in a bare test DB */ }
  for (const name of (deps.jsonRepoNames ?? defaultJsonRepoNames)(workspace)) {
    if (!out.some(r => r.name === name)) out.push({ name, keys: [normalizeProjectText(name)] })
  }
  return out
}

function workspaceProjects(db: Database.Database, workspace: string): Array<{ id: number; name: string }> {
  try {
    return db.prepare('SELECT id, name FROM projects WHERE workspace = ? ORDER BY archived ASC, sort_order ASC, id ASC').all(workspace) as Array<{ id: number; name: string }>
  } catch {
    return []
  }
}

/** Resolve `project` text within ONE workspace. Exact name (case-insensitive), a repo's GitHub name, or a path ending in it. */
export function resolveProjectRef(db: Database.Database, workspace: string, text: string, deps: ProjectRefDeps = {}): ProjectRefResult {
  const key = normalizeProjectText(text)
  const repos = workspaceRepos(db, workspace, deps)
  const projects = workspaceProjects(db, workspace)
  const repo = key ? repos.find(r => r.keys.includes(key)) ?? null : null
  const projectRow = key
    ? projects.find(p => normalizeProjectText(p.name) === key)
      ?? (repo ? projects.find(p => normalizeProjectText(p.name) === normalizeProjectText(repo.name)) : undefined)
      ?? null
    : null
  if (repo || projectRow) return { ok: true, repo: repo?.name ?? null, projectRow }
  const projList = projects.map(p => `${p.name} (project_id ${p.id})`).join(', ') || 'none'
  const repoList = repos.map(r => r.name).join(', ') || 'none'
  return {
    ok: false,
    code: 'unknown_project',
    workspace,
    registered_projects: projects,
    registered_repos: repos.map(r => r.name),
    error: `project '${text}' is not a project or registered repo in workspace '${workspace}', so a card for it could not start. Projects: ${projList}. Repos: ${repoList}. Pass project_id (or a listed name), or omit project.`,
  }
}
