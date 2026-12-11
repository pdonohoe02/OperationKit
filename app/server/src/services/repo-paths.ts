/**
 * Repo checkout paths for workspace repos (obj 902580).
 *
 * After the server move (2026-12-07) two your-org repos still pointed at
 * `/home/operator/projects/...` folders that do not exist here, so every card on
 * those projects failed to start and Settings offered no way to fix the path.
 * This module is the one place that:
 *
 *  - validates a path an admin types into "Edit path" (`validateRepoPath`):
 *    absolute, exists, is a directory, is a git checkout (`.git` dir or file),
 *    and is not `/` or the bare projects root;
 *  - reports whether a stored path exists (`repoPathExists`, the per-repo
 *    `path_exists` flag on GET /api/admin/workspaces/:slug/repos);
 *  - rewrites leftover `/home/operator/...` repo paths to the matching
 *    path under the install home, LEGACY_APP_HOME (`fixLegacyRepoPaths`) — at boot and from the
 *    "Fix paths" button. It only touches `workspace_repos.repo_path` and the
 *    matching `workspaces.json` project entries; never vault_path or any other
 *    setting. A path is rewritten ONLY when the old folder is missing and the
 *    new one exists; otherwise it is left alone (and keeps its red warning).
 */
import fs from 'fs'
import path from 'path'
import type Database from 'better-sqlite3'
import { getDb } from '../db/index.js'
import { HOME_DIR, LEGACY_APP_HOME, PROJECTS_DIR, WORKSPACES_JSON } from '../config.js'
import { stripTrailingSlashes } from './workspaces-json.js'

/** The home folder the old server used; leftover repo paths start with it. */
export const OLD_SERVER_HOME = '/home/operator'

export interface RepoPathDeps {
  existsSync?: (p: string) => boolean
  isDirectory?: (p: string) => boolean
  projectsDir?: string
}

const defaultIsDirectory = (p: string): boolean => {
  try { return fs.statSync(p).isDirectory() } catch { return false }
}

/** Expand a leading `~`, trim, drop trailing slashes. */
export function normalizeRepoPath(raw: string): string {
  const p = raw.trim().replace(/^~(?=\/|$)/, HOME_DIR)
  const stripped = stripTrailingSlashes(p)
  return stripped || (p.startsWith('/') ? '/' : stripped)
}

export type RepoPathValidation =
  | { ok: true; path: string }
  | { ok: false; code: 'empty' | 'not_absolute' | 'projects_root' | 'missing' | 'not_directory' | 'not_git'; error: string; path: string }

/**
 * Server-side check for a repo path typed into Settings → Edit path. A path that
 * fails is never saved.
 */
export function validateRepoPath(raw: unknown, deps: RepoPathDeps = {}): RepoPathValidation {
  const existsSync = deps.existsSync ?? fs.existsSync
  const isDirectory = deps.isDirectory ?? defaultIsDirectory
  const projectsDir = deps.projectsDir ?? PROJECTS_DIR
  const input = typeof raw === 'string' ? raw.trim() : ''
  if (!input) return { ok: false, code: 'empty', error: 'Enter the folder of the repo checkout on this server.', path: '' }
  const p = normalizeRepoPath(input)
  if (!p.startsWith('/') || p.split('/').includes('..')) {
    return { ok: false, code: 'not_absolute', error: `"${input}" is not an absolute path. Use the full path, e.g. ${path.join(projectsDir, 'my-repo')}.`, path: p }
  }
  if (p === '/' || path.resolve(p) === path.resolve(projectsDir)) {
    return { ok: false, code: 'projects_root', error: `${p} is the projects folder itself, not a repo. Pick the repo's own folder inside it.`, path: p }
  }
  if (!existsSync(p)) {
    return { ok: false, code: 'missing', error: `${p} does not exist on this server. Nothing was saved.`, path: p }
  }
  if (!isDirectory(p)) {
    return { ok: false, code: 'not_directory', error: `${p} is a file, not a folder. Nothing was saved.`, path: p }
  }
  if (!existsSync(path.join(p, '.git'))) {
    return { ok: false, code: 'not_git', error: `${p} is not a git checkout (no .git inside). Nothing was saved.`, path: p }
  }
  return { ok: true, path: p }
}

/** `null` when no path is stored; otherwise whether the folder exists on this server. */
export function repoPathExists(repoPath: string | null | undefined, deps: RepoPathDeps = {}): boolean | null {
  if (!repoPath || !repoPath.trim()) return null
  const existsSync = deps.existsSync ?? fs.existsSync
  const p = normalizeRepoPath(repoPath)
  if (!p.startsWith('/')) return false
  try { return existsSync(p) } catch { return false }
}

/**
 * The LEGACY_APP_HOME path a leftover `/home/operator/...` path maps to, or null
 * when the path is not a leftover (or the two homes are the same).
 */
export function legacyRepoPathTarget(repoPath: string, oldHome = OLD_SERVER_HOME, newHome = LEGACY_APP_HOME): string | null {
  const p = stripTrailingSlashes(repoPath.trim())
  const from = stripTrailingSlashes(oldHome)
  const to = stripTrailingSlashes(newHome)
  if (!from || !to || from === to) return null
  if (p !== from && !p.startsWith(`${from}/`)) return null
  return to + p.slice(from.length)
}

export interface RepoPathChange {
  id: number
  workspace: string
  name: string
  from: string
  to: string
}
export interface RepoPathSkip {
  id: number
  workspace: string
  name: string
  from: string
  to: string
  reason: 'target_missing' | 'old_path_exists'
}
export interface JsonPathChange {
  workspace: string
  name: string
  from: string
  to: string
}
export interface FixLegacyRepoPathsResult {
  changed: RepoPathChange[]
  skipped: RepoPathSkip[]
  workspaces_json: JsonPathChange[]
}

export interface FixLegacyRepoPathsOpts extends RepoPathDeps {
  db?: Database.Database
  /** Only fix repos of this workspace (the Settings button). Omit = every workspace (boot). */
  workspace?: string
  workspacesJsonFile?: string
  oldHome?: string
  newHome?: string
  /** Prefix for the log lines. */
  logTag?: string
}

/**
 * Rewrite leftover `/home/operator/...` repo paths to the same path under LEGACY_APP_HOME.
 * Idempotent: a fixed path no longer starts with the old home, so a second run
 * changes nothing. Never guesses: the old folder must be missing and the new one
 * must exist.
 */
export function fixLegacyRepoPaths(opts: FixLegacyRepoPathsOpts = {}): FixLegacyRepoPathsResult {
  const db = opts.db ?? getDb()
  const existsSync = opts.existsSync ?? fs.existsSync
  const oldHome = opts.oldHome ?? OLD_SERVER_HOME
  const newHome = opts.newHome ?? LEGACY_APP_HOME
  const tag = opts.logTag ?? '[repo-paths]'
  const result: FixLegacyRepoPathsResult = { changed: [], skipped: [], workspaces_json: [] }

  const rows = (opts.workspace
    ? db.prepare(`SELECT id, workspace, name, repo_path FROM workspace_repos WHERE workspace = ? AND repo_path IS NOT NULL ORDER BY id`).all(opts.workspace)
    : db.prepare(`SELECT id, workspace, name, repo_path FROM workspace_repos WHERE repo_path IS NOT NULL ORDER BY id`).all()
  ) as { id: number; workspace: string; name: string; repo_path: string }[]

  const update = db.prepare('UPDATE workspace_repos SET repo_path = ? WHERE id = ? AND repo_path = ?')
  for (const row of rows) {
    const to = legacyRepoPathTarget(row.repo_path, oldHome, newHome)
    if (!to) continue
    const from = row.repo_path
    if (existsSync(stripTrailingSlashes(from.trim()))) {
      result.skipped.push({ id: row.id, workspace: row.workspace, name: row.name, from, to, reason: 'old_path_exists' })
      continue
    }
    if (!existsSync(to)) {
      result.skipped.push({ id: row.id, workspace: row.workspace, name: row.name, from, to, reason: 'target_missing' })
      continue
    }
    if (update.run(to, row.id, from).changes > 0) {
      result.changed.push({ id: row.id, workspace: row.workspace, name: row.name, from, to })
    }
  }

  // Matching workspaces.json entries: same workspace + project name as a repo row.
  const pairs = new Set(rows.map(r => `${r.workspace}\u0000${r.name}`))
  result.workspaces_json = fixWorkspacesJsonLegacyPaths(pairs, {
    file: opts.workspacesJsonFile ?? WORKSPACES_JSON, existsSync, oldHome, newHome, tag,
  })

  for (const c of result.changed) console.log(`${tag} repo #${c.id} ${c.workspace}/${c.name}: ${c.from} → ${c.to}`)
  for (const c of result.workspaces_json) console.log(`${tag} workspaces.json ${c.workspace}/${c.name}: ${c.from} → ${c.to}`)
  for (const s of result.skipped) {
    if (s.reason === 'target_missing') console.warn(`${tag} repo #${s.id} ${s.workspace}/${s.name}: left at ${s.from} (${s.to} does not exist either)`)
  }
  return result
}

/**
 * Same rule for `workspaces.json` project entries whose (workspace, name) is in
 * `pairs`. Never writes an unreadable/hand-broken file; atomic rename.
 */
function fixWorkspacesJsonLegacyPaths(
  pairs: Set<string>,
  o: { file: string; existsSync: (p: string) => boolean; oldHome: string; newHome: string; tag: string },
): JsonPathChange[] {
  if (pairs.size === 0) return []
  // Same guard as upsertWorkspacesJsonProject: a test never rewrites the live file.
  if (o.file === WORKSPACES_JSON && !process.env.WORKSPACES_JSON_PATH && (process.env.VITEST || process.env.NODE_ENV === 'test')) return []
  let data: { workspaces?: Record<string, { projects?: Array<{ name?: unknown; path?: unknown }> }> }
  try {
    data = JSON.parse(fs.readFileSync(o.file, 'utf8'))
  } catch {
    return []
  }
  const changes: JsonPathChange[] = []
  const workspaces = data && typeof data === 'object' && data.workspaces && typeof data.workspaces === 'object' ? data.workspaces : {}
  for (const [ws, entry] of Object.entries(workspaces)) {
    if (!entry || !Array.isArray(entry.projects)) continue
    for (const proj of entry.projects) {
      if (!proj || typeof proj.name !== 'string' || typeof proj.path !== 'string') continue
      if (!pairs.has(`${ws}\u0000${proj.name}`)) continue
      const to = legacyRepoPathTarget(proj.path, o.oldHome, o.newHome)
      if (!to) continue
      if (o.existsSync(stripTrailingSlashes(proj.path.trim())) || !o.existsSync(to)) continue
      changes.push({ workspace: ws, name: proj.name, from: proj.path, to })
      proj.path = to
    }
  }
  if (changes.length === 0) return []
  try {
    const tmp = `${o.file}.tmp-${process.pid}-${Date.now()}`
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n')
    fs.renameSync(tmp, o.file)
  } catch (err) {
    console.warn(`${o.tag} could not write ${o.file}: ${(err as Error).message}`)
    return []
  }
  return changes
}
