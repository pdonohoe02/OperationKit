import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'
import type Database from 'better-sqlite3'
import { tableExists } from '../lib/sqlite-util.js'

/**
 * Hide the installer's SAMPLE workspaces — and ONLY those (obj 900206, 902608).
 *
 * History:
 *  - It used to be an unconditional `UPDATE workspaces SET archived = 1 WHERE
 *    slug != client_slug`, which hid every real workspace on a bootstrap re-run
 *    (obj 900206: two populated workspaces archived again a day after a person
 *    restored them).
 *  - The fix for that kept any workspace holding CARDS, but still archived every
 *    other EMPTY workspace. A client's real workspace with its repo cloned and
 *    secrets scoped but no cards yet was archived the moment someone issued a
 *    break-glass admin password (obj 902608, client issue #17).
 *
 * Now a workspace is archived only when ALL of these hold:
 *   1. its slug is in `CODE_SEEDED_SAMPLE_WORKSPACE_SLUGS` — the workspaces the
 *      code itself seeds as samples (empty today). Anything else was made by a person
 *      (Settings, the API, a migration) and is never touched;
 *   2. it holds no data a person put there: no cards, no registered repo, no
 *      project, no workspace-scoped secret, and no member other than the
 *      installing admin.
 * Every workspace left visible is returned with the reason, so the installer
 * can log it.
 */

/**
 * The workspace slugs production code seeds as SAMPLES on a fresh install.
 *
 * The list lives in `app/server/sample-workspaces.json` (next to the server
 * package, shipped in the image by `COPY . .`). Today the code seeds no sample
 * workspace, so the list is EMPTY and the bootstrap archives nothing. Customer
 * or operator slugs never go in it (operator-leak rule, obj 902485).
 * A missing or unreadable file is an EMPTY list, so nothing is archived.
 * `CC_SAMPLE_WORKSPACES_FILE` points at another file (tests only).
 */
export const SAMPLE_WORKSPACES_FILE = process.env.CC_SAMPLE_WORKSPACES_FILE || path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  'sample-workspaces.json',
)

export function loadSampleWorkspaceSlugs(file: string = SAMPLE_WORKSPACES_FILE): readonly string[] {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf-8')) as { sample_workspaces?: unknown }
    const list = Array.isArray(parsed.sample_workspaces) ? parsed.sample_workspaces : []
    return Object.freeze(list.filter((s): s is string => typeof s === 'string' && /^[a-z0-9][a-z0-9_-]*$/.test(s)))
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      console.warn(`[install] ${file} is unreadable — no sample workspace will be archived:`, (err as Error).message)
    }
    return Object.freeze([])
  }
}

export const CODE_SEEDED_SAMPLE_WORKSPACE_SLUGS: readonly string[] = loadSampleWorkspaceSlugs()

export type KeepReason =
  | 'not_a_sample'
  | 'cards'
  | 'repos'
  | 'projects'
  | 'secrets'
  | 'members'

export interface KeptWorkspace {
  slug: string
  reasons: KeepReason[]
  /** Card count (0 when the workspace holds none). Kept for the log line. */
  cards: number
}

export interface WorkspaceData {
  cards: number
  repos: number
  projects: number
  secrets: number
  /** Members other than the installing admin. */
  members: number
}

/**
 * What a person has put into a workspace. A table that does not exist (a very
 * old or minimal DB) counts as zero rows. `installerUserId` is the admin the
 * installer itself grants on the client workspace; their membership alone is
 * not evidence of real use.
 */
export function workspaceData(
  db: Database.Database,
  slug: string,
  installerUserId?: number | null,
): WorkspaceData {
  const count = (table: string, sql: string, ...args: unknown[]): number =>
    tableExists(db, table) ? Number((db.prepare(sql).get(...args) as { n: number }).n) : 0
  return {
    cards: count('objectives', 'SELECT COUNT(*) n FROM objectives WHERE workspace = ?', slug),
    repos: count('workspace_repos', 'SELECT COUNT(*) n FROM workspace_repos WHERE workspace = ?', slug),
    projects: count('projects', 'SELECT COUNT(*) n FROM projects WHERE workspace = ?', slug),
    secrets: count(
      'secrets',
      "SELECT COUNT(*) n FROM secrets WHERE workspace = ? AND scope_type IN ('workspace', 'workspace_user')",
      slug,
    ),
    members: count(
      'user_workspaces',
      'SELECT COUNT(*) n FROM user_workspaces WHERE workspace = ? AND user_id != ?',
      slug,
      installerUserId ?? -1,
    ),
  }
}

function keepReasons(slug: string, data: WorkspaceData, samples: ReadonlySet<string>): KeepReason[] {
  const reasons: KeepReason[] = []
  if (!samples.has(slug)) reasons.push('not_a_sample')
  if (data.cards > 0) reasons.push('cards')
  if (data.repos > 0) reasons.push('repos')
  if (data.projects > 0) reasons.push('projects')
  if (data.secrets > 0) reasons.push('secrets')
  if (data.members > 0) reasons.push('members')
  return reasons
}

export function archiveSampleWorkspaces(
  db: Database.Database,
  clientSlug: string,
  opts: { installerUserId?: number | null; sampleSlugs?: readonly string[] } = {},
): { archived: string[]; kept: KeptWorkspace[] } {
  const samples = new Set(opts.sampleSlugs ?? CODE_SEEDED_SAMPLE_WORKSPACE_SLUGS)
  const otherSlugs = (
    db.prepare('SELECT slug FROM workspaces WHERE slug != ? AND archived = 0 ORDER BY slug').all(clientSlug) as Array<{ slug: string }>
  ).map(r => r.slug)
  const archiveOne = db.prepare('UPDATE workspaces SET archived = 1 WHERE slug = ? AND archived = 0')
  const archived: string[] = []
  const kept: KeptWorkspace[] = []
  for (const slug of otherSlugs) {
    const data = workspaceData(db, slug, opts.installerUserId)
    const reasons = keepReasons(slug, data, samples)
    if (reasons.length) {
      kept.push({ slug, reasons, cards: data.cards })
      continue
    }
    archiveOne.run(slug)
    archived.push(slug)
  }
  return { archived, kept }
}

const REASON_TEXT: Record<KeepReason, string> = {
  not_a_sample: 'not a code-seeded sample',
  cards: 'has cards',
  repos: 'has a repo',
  projects: 'has a project',
  secrets: 'has scoped secrets',
  members: 'has members',
}

/** One log line per kept workspace, e.g. `client-two (not a code-seeded sample, has a repo)`. */
export function describeKept(k: KeptWorkspace): string {
  const parts = k.reasons.map(r => (r === 'cards' ? `${k.cards} card(s)` : REASON_TEXT[r]))
  return `${k.slug} (${parts.join(', ')})`
}

export const RESTORE_HINT =
  'Settings → Workspaces → Archived workspaces → Restore (or PATCH /api/admin/workspaces/<slug> {"archived":false})'

/**
 * One-time repair report (obj 902608): ARCHIVED workspaces that hold real
 * data — most likely hidden by an older installer run. Read-only: nothing is
 * restored automatically, the operator decides.
 */
export function findArchivedWorkspacesWithData(
  db: Database.Database,
): Array<{ slug: string; data: WorkspaceData }> {
  if (!tableExists(db, 'workspaces')) return []
  const cols = new Set((db.prepare('PRAGMA table_info(workspaces)').all() as Array<{ name: string }>).map(c => c.name))
  // A DELETED workspace (obj 900870) is archived too, but a person chose that.
  const notDeleted = cols.has('deleted_at') ? ' AND deleted_at IS NULL' : ''
  const slugs = (
    db.prepare(`SELECT slug FROM workspaces WHERE archived = 1${notDeleted} ORDER BY slug`).all() as Array<{ slug: string }>
  ).map(r => r.slug)
  const out: Array<{ slug: string; data: WorkspaceData }> = []
  for (const slug of slugs) {
    // Members are not counted here: any admin is a member of what they archived.
    const data = workspaceData(db, slug)
    if (data.repos > 0 || data.secrets > 0 || data.projects > 0 || data.cards > 0) out.push({ slug, data })
  }
  return out
}

export function describeArchivedWithData(r: { slug: string; data: WorkspaceData }): string {
  const d = r.data
  const parts: string[] = []
  if (d.repos) parts.push(`${d.repos} repo(s)`)
  if (d.secrets) parts.push(`${d.secrets} secret(s)`)
  if (d.projects) parts.push(`${d.projects} project(s)`)
  if (d.cards) parts.push(`${d.cards} card(s)`)
  return `${r.slug} (${parts.join(', ')})`
}
