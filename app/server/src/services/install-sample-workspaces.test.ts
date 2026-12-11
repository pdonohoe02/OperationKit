/**
 * The installer must not hide a business.
 *
 * obj 900206: `runBootstrap` used to archive EVERY workspace but the client's;
 * a bootstrap re-run silently removed thousands of cards from the board.
 * obj 902608 (client issue #17): the follow-up still archived every EMPTY
 * workspace, so a real client workspace with its repo and secrets but no cards
 * yet vanished when a break-glass admin password was issued. Now only the
 * code-seeded sample slugs, with no data in them, are archived.
 *
 * Slugs for non-sample workspaces are deliberately brand-neutral: the OSS
 * publish step rewrites product brand names in-tree, and two different slugs
 * that genericize to the same string would collide on `workspaces.slug`.
 */
import { describe, it, expect, beforeEach } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import Database from 'better-sqlite3'
import {
  archiveSampleWorkspaces, CODE_SEEDED_SAMPLE_WORKSPACE_SLUGS, loadSampleWorkspaceSlugs, describeKept, findArchivedWorkspacesWithData,
} from './install-sample-workspaces.js'

const CLIENT = 'client-co'
const BIG = 'big-business'          // 8,703 cards — the one that kept getting hidden
const REAL_EMPTY = 'partner-firm'   // issue #17: real, no cards yet, not a sample
// Neutral sample slugs, passed in explicitly: the shipped list is empty today.
const SAMPLES = ['sample-one', 'sample-two', 'sample-three', 'sample-four', 'sample-five'] as const
const [SAMPLE_A, SAMPLE_B, SAMPLE_C, SAMPLE_D] = SAMPLES
const opts = { installerUserId: 1, sampleSlugs: SAMPLES }
const INSTALLER = opts.installerUserId

function db(): Database.Database {
  const d = new Database(':memory:')
  d.exec(`
    CREATE TABLE workspaces (slug TEXT PRIMARY KEY, name TEXT NOT NULL, archived INTEGER NOT NULL DEFAULT 0, deleted_at TEXT);
    CREATE TABLE objectives (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT, workspace TEXT NOT NULL);
    CREATE TABLE workspace_repos (id INTEGER PRIMARY KEY AUTOINCREMENT, workspace TEXT NOT NULL, name TEXT NOT NULL);
    CREATE TABLE projects (id INTEGER PRIMARY KEY AUTOINCREMENT, workspace TEXT NOT NULL, name TEXT NOT NULL);
    CREATE TABLE secrets (id INTEGER PRIMARY KEY AUTOINCREMENT, scope_type TEXT NOT NULL, workspace TEXT NOT NULL DEFAULT '', user_id INTEGER NOT NULL DEFAULT 0, key TEXT NOT NULL);
    CREATE TABLE user_workspaces (user_id INTEGER NOT NULL, workspace TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'member', PRIMARY KEY (user_id, workspace));
  `)
  const ws = d.prepare('INSERT INTO workspaces (slug, name) VALUES (?, ?)')
  for (const s of [CLIENT, BIG, REAL_EMPTY, ...SAMPLES]) ws.run(s, s)
  const card = d.prepare('INSERT INTO objectives (title, workspace) VALUES (?, ?)')
  for (let i = 0; i < 8703; i++) card.run('card', BIG)
  for (let i = 0; i < 16; i++) card.run('card', CLIENT)
  return d
}
const archivedSlugs = (d: Database.Database) =>
  (d.prepare('SELECT slug FROM workspaces WHERE archived = 1 ORDER BY slug').all() as Array<{ slug: string }>)
    .map(r => r.slug)
const isArchived = (d: Database.Database, slug: string) =>
  (d.prepare('SELECT archived FROM workspaces WHERE slug = ?').get(slug) as { archived: number }).archived === 1

describe('archiveSampleWorkspaces', () => {
  let d: Database.Database
  beforeEach(() => { d = db() })

  it('archives the code-seeded samples that hold no data', () => {
    const r = archiveSampleWorkspaces(d, CLIENT, opts)
    expect(r.archived).toEqual([...SAMPLES].sort())
    expect(archivedSlugs(d)).toEqual([...SAMPLES].sort())
  })

  it('never archives an empty workspace that is not a code-seeded sample (issue #17)', () => {
    const r = archiveSampleWorkspaces(d, CLIENT, opts)
    expect(isArchived(d, REAL_EMPTY)).toBe(false)
    expect(r.kept.find(k => k.slug === REAL_EMPTY)).toEqual({ slug: REAL_EMPTY, reasons: ['not_a_sample'], cards: 0 })
    expect(describeKept(r.kept.find(k => k.slug === REAL_EMPTY)!)).toBe(`${REAL_EMPTY} (not a code-seeded sample)`)
  })

  it('keeps a workspace with cards, and reports why', () => {
    const r = archiveSampleWorkspaces(d, CLIENT, opts)
    expect(r.kept.find(k => k.slug === BIG)).toEqual({ slug: BIG, reasons: ['not_a_sample', 'cards'], cards: 8703 })
    expect(isArchived(d, BIG)).toBe(false)
  })

  it('keeps a SAMPLE slug that holds a repo, project, scoped secret, card or another member', () => {
    d.prepare('INSERT INTO workspace_repos (workspace, name) VALUES (?, ?)').run(SAMPLE_A, 'app')
    d.prepare('INSERT INTO projects (workspace, name) VALUES (?, ?)').run(SAMPLE_B, 'Launch')
    d.prepare("INSERT INTO secrets (scope_type, workspace, key) VALUES ('workspace', ?, 'API_KEY')").run(SAMPLE_C)
    d.prepare("INSERT INTO user_workspaces (user_id, workspace) VALUES (7, ?)").run(SAMPLE_D)
    const r = archiveSampleWorkspaces(d, CLIENT, opts)
    const reasons = Object.fromEntries(r.kept.map(k => [k.slug, k.reasons]))
    expect(reasons[SAMPLE_A]).toEqual(['repos'])
    expect(reasons[SAMPLE_B]).toEqual(['projects'])
    expect(reasons[SAMPLE_C]).toEqual(['secrets'])
    expect(reasons[SAMPLE_D]).toEqual(['members'])
    for (const s of [SAMPLE_A, SAMPLE_B, SAMPLE_C, SAMPLE_D]) expect(isArchived(d, s)).toBe(false)
    expect(r.archived).toEqual([SAMPLES[4]])
  })

  it('a workspace_user secret counts; a global or user secret does not', () => {
    d.prepare("INSERT INTO secrets (scope_type, workspace, user_id, key) VALUES ('workspace_user', ?, 3, 'K')").run(SAMPLE_A)
    d.prepare("INSERT INTO secrets (scope_type, workspace, key) VALUES ('global', '', 'G')").run()
    const r = archiveSampleWorkspaces(d, CLIENT, opts)
    expect(isArchived(d, SAMPLE_A)).toBe(false)
    expect(r.archived).not.toContain(SAMPLE_A)
    expect(isArchived(d, SAMPLE_B)).toBe(true)
  })

  it('the installing admin alone as a member does not make a sample real', () => {
    d.prepare("INSERT INTO user_workspaces (user_id, workspace, role) VALUES (?, ?, 'admin')").run(INSTALLER, SAMPLE_A)
    archiveSampleWorkspaces(d, CLIENT, opts)
    expect(isArchived(d, SAMPLE_A)).toBe(true)
  })

  it('never touches the client workspace itself', () => {
    archiveSampleWorkspaces(d, CLIENT, opts)
    expect(isArchived(d, CLIENT)).toBe(false)
  })

  it('is idempotent — a re-run does not re-archive a sample a person restored and used', () => {
    archiveSampleWorkspaces(d, CLIENT, opts)
    d.prepare('UPDATE workspaces SET archived = 0 WHERE slug = ?').run(SAMPLE_A)
    d.prepare('INSERT INTO objectives (title, workspace) VALUES (?, ?)').run('real work', SAMPLE_A)
    expect(archiveSampleWorkspaces(d, CLIENT, opts).archived).toEqual([])
    expect(isArchived(d, SAMPLE_A)).toBe(false)
  })

  it('works on a minimal DB with no repos / projects / secrets / members tables', () => {
    const m = new Database(':memory:')
    m.exec(`
      CREATE TABLE workspaces (slug TEXT PRIMARY KEY, name TEXT NOT NULL, archived INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE objectives (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT, workspace TEXT NOT NULL);
    `)
    m.prepare('INSERT INTO workspaces (slug, name) VALUES (?, ?), (?, ?), (?, ?)').run('acme', 'Acme', SAMPLE_A, 'S', 'mine', 'Mine')
    expect(archiveSampleWorkspaces(m, 'acme', { sampleSlugs: SAMPLES }).archived).toEqual([SAMPLE_A])
  })

  it('a missing sample-workspaces.json means no samples, so nothing is archived', () => {
    expect(loadSampleWorkspaceSlugs('/nonexistent/sample-workspaces.json')).toEqual([])
    const r = archiveSampleWorkspaces(d, CLIENT, { installerUserId: INSTALLER, sampleSlugs: [] })
    expect(r.archived).toEqual([])
  })

  it('reads the list from a file and drops anything that is not a slug', () => {
    const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'samples-')), 'sample-workspaces.json')
    fs.writeFileSync(f, JSON.stringify({ sample_workspaces: ['sample-one', '../etc', 7, 'Sample Two'] }))
    expect(loadSampleWorkspaceSlugs(f)).toEqual(['sample-one'])
  })

  it('the shipped list holds no workspace, so a default run archives nothing', () => {
    expect(CODE_SEEDED_SAMPLE_WORKSPACE_SLUGS).toEqual([])
    expect(archiveSampleWorkspaces(d, CLIENT, { installerUserId: INSTALLER }).archived).toEqual([])
    expect(archivedSlugs(d)).toEqual([])
  })
})

describe('findArchivedWorkspacesWithData (one-time repair report)', () => {
  it('lists archived workspaces with repos, secrets, projects or cards, never deleted or empty ones', () => {
    const d = db()
    d.prepare("UPDATE workspaces SET archived = 1 WHERE slug IN (?, ?, ?, ?)").run(REAL_EMPTY, SAMPLE_A, SAMPLE_B, BIG)
    d.prepare("UPDATE workspaces SET archived = 1, deleted_at = datetime('now') WHERE slug = ?").run(SAMPLE_C)
    d.prepare('INSERT INTO workspace_repos (workspace, name) VALUES (?, ?)').run(REAL_EMPTY, 'app')
    d.prepare("INSERT INTO secrets (scope_type, workspace, key) VALUES ('workspace', ?, 'K')").run(REAL_EMPTY)
    d.prepare('INSERT INTO projects (workspace, name) VALUES (?, ?)').run(SAMPLE_A, 'P')
    d.prepare('INSERT INTO workspace_repos (workspace, name) VALUES (?, ?)').run(SAMPLE_C, 'deleted-on-purpose')
    const hits = findArchivedWorkspacesWithData(d)
    expect(hits.map(h => h.slug).sort()).toEqual([BIG, REAL_EMPTY, SAMPLE_A].sort())
    expect(hits.find(h => h.slug === REAL_EMPTY)!.data).toMatchObject({ repos: 1, secrets: 1, projects: 0, cards: 0 })
    // Read-only: nothing restored.
    expect(isArchived(d, REAL_EMPTY)).toBe(true)
  })
})
