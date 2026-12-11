import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import Database from 'better-sqlite3'
import type { Objective } from '@operationkit/shared'

// obj 902580 — repo checkout paths: Edit path validation, path_exists, the
// resolveWorkdir error text, and the /home/operator → /home/operator fixer.
// Everything runs on temp folders + an in-memory DB.
const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-repo-paths-'))
process.env.DB_PATH = path.join(DIR, 'test.db')

const {
  validateRepoPath, repoPathExists, legacyRepoPathTarget, fixLegacyRepoPaths,
} = await import('./repo-paths.js')
const { resolveWorkdir, RepoPathMissingError, workspaceRepoSettingsPath } = await import('./prompt-builder-workdir.js')

const PROJECTS = path.join(DIR, 'projects')
function checkout(name: string, opts: { git?: boolean } = {}): string {
  const p = path.join(PROJECTS, name)
  fs.mkdirSync(p, { recursive: true })
  if (opts.git !== false) fs.mkdirSync(path.join(p, '.git'), { recursive: true })
  return p
}

afterAll(() => fs.rmSync(DIR, { recursive: true, force: true }))

describe('validateRepoPath (Edit path, server-side)', () => {
  const deps = { projectsDir: PROJECTS }
  it('accepts an existing git checkout and drops trailing slashes', () => {
    const p = checkout('good')
    expect(validateRepoPath(`${p}///`, deps)).toEqual({ ok: true, path: p })
  })
  it('accepts a worktree-style checkout whose .git is a file', () => {
    const p = checkout('wt', { git: false })
    fs.writeFileSync(path.join(p, '.git'), 'gitdir: /elsewhere\n')
    expect(validateRepoPath(p, deps).ok).toBe(true)
  })
  it('refuses an empty value', () => {
    expect(validateRepoPath('  ', deps)).toMatchObject({ ok: false, code: 'empty' })
    expect(validateRepoPath(undefined, deps)).toMatchObject({ ok: false, code: 'empty' })
  })
  it('refuses a relative path and a path with ..', () => {
    expect(validateRepoPath('projects/good', deps)).toMatchObject({ ok: false, code: 'not_absolute' })
    expect(validateRepoPath(`${PROJECTS}/good/../good`, deps)).toMatchObject({ ok: false, code: 'not_absolute' })
  })
  it('refuses the bare projects root and /', () => {
    expect(validateRepoPath(PROJECTS, deps)).toMatchObject({ ok: false, code: 'projects_root' })
    expect(validateRepoPath(`${PROJECTS}/`, deps)).toMatchObject({ ok: false, code: 'projects_root' })
    expect(validateRepoPath('/', deps)).toMatchObject({ ok: false, code: 'projects_root' })
  })
  it('refuses a folder that does not exist, with a clear message', () => {
    const r = validateRepoPath('/home/operator/projects/example-website-main', deps)
    expect(r).toMatchObject({ ok: false, code: 'missing' })
    expect(!r.ok && r.error).toMatch(/does not exist on this server/)
  })
  it('refuses a file and a folder that is not a git checkout', () => {
    const f = path.join(PROJECTS, 'a-file.txt')
    fs.mkdirSync(PROJECTS, { recursive: true })
    fs.writeFileSync(f, 'x')
    expect(validateRepoPath(f, deps)).toMatchObject({ ok: false, code: 'not_directory' })
    expect(validateRepoPath(checkout('plain', { git: false }), deps)).toMatchObject({ ok: false, code: 'not_git' })
  })
})

describe('repoPathExists (the path_exists flag)', () => {
  it('null when no path is stored', () => {
    expect(repoPathExists(null)).toBeNull()
    expect(repoPathExists('  ')).toBeNull()
  })
  it('true for an existing folder, false for a missing or relative one', () => {
    expect(repoPathExists(checkout('flag'))).toBe(true)
    expect(repoPathExists(`${checkout('flag')}/`)).toBe(true)
    expect(repoPathExists('/home/operator/projects/example-crm-infra')).toBe(false)
    expect(repoPathExists('relative/path')).toBe(false)
  })
})

describe('resolveWorkdir error when the repo folder is missing', () => {
  const obj = { id: 902002, workspace: 'your-org', project: 'example-website', agent_context: 'cto' } as Objective
  const base = () => 'https://ok.example.com'

  it('names every path tried, says each is missing, and links to Settings → Repos & projects', () => {
    let err: unknown
    try {
      resolveWorkdir(obj, {
        workspaces: { 'your-org': { projects: [{ name: 'example-website', path: '/home/operator/projects/example-website-main' }] } },
        dbRepoEntries: () => [{ workspace: 'your-org', repo_path: '/home/operator/projects/example-website-main/' }],
        existsSync: () => false,
        publicBaseUrl: base,
      })
    } catch (e) { err = e }
    expect(err).toBeInstanceOf(RepoPathMissingError)
    const e = err as InstanceType<typeof RepoPathMissingError>
    expect(e.code).toBe('repo_path_missing')
    expect(e.message).toContain('Card #902002 cannot start')
    expect(e.message).toContain('/home/operator/projects/example-website-main (workspaces.json, workspace your-org) — missing on this server')
    expect(e.message).toContain('/home/operator/projects/example-website-main (repo setting, workspace your-org) — missing on this server')
    expect(e.message).toContain('Settings → Workspaces → your-org → Repos & projects → Edit path: https://ok.example.com/settings/workspaces?workspace=your-org#repos')
    // Still the fail-closed contract (obj 1451).
    expect(e.message).toMatch(/UNGUARDED|fail-closed/)
    expect(e.tried).toEqual([
      { source: 'workspaces.json', workspace: 'your-org', path: '/home/operator/projects/example-website-main', problem: 'missing' },
      { source: 'workspace_repos', workspace: 'your-org', path: '/home/operator/projects/example-website-main', problem: 'missing' },
    ])
    expect(e.settingsPath).toBe(workspaceRepoSettingsPath('your-org'))
    expect(e.settingsUrl).toBe('https://ok.example.com/settings/workspaces?workspace=your-org#repos')
  })

  it('links to the workspace the repo row is registered in, and marks a bare projects root as such', () => {
    let err: InstanceType<typeof RepoPathMissingError> | undefined
    try {
      resolveWorkdir({ ...obj, workspace: 'other' } as Objective, {
        workspaces: null,
        dbRepoEntries: () => [{ workspace: 'your-org', repo_path: '/' }],
        existsSync: () => true,
        publicBaseUrl: base,
      })
    } catch (e) { err = e as InstanceType<typeof RepoPathMissingError> }
    expect(err?.workspace).toBe('your-org')
    expect(err?.message).toContain('/ (repo setting, workspace your-org) — the bare projects folder, not a repo')
  })

  it('a project registered nowhere says so and points at Settings to add it', () => {
    expect(() => resolveWorkdir(obj, { workspaces: null, dbRepoEntries: () => [], publicBaseUrl: base }))
      .toThrow(/Paths tried: none — the project is not registered.*Add "example-website" as a repo/)
  })

  it('still resolves when one of the tried paths exists', () => {
    const p = checkout('example-website')
    expect(resolveWorkdir(obj, {
      workspaces: null,
      dbRepoEntries: () => [{ workspace: 'your-org', repo_path: '/home/operator/x' }, { workspace: 'your-org', repo_path: p }],
      publicBaseUrl: base,
    })).toBe(p)
  })
})

describe('legacyRepoPathTarget', () => {
  const OLDH = '/srv/oldbox'
  const NEWH = '/srv/newbox'
  it('maps a path under the old home to the same path under the new home', () => {
    expect(legacyRepoPathTarget(`${OLDH}/projects/example-website-main`, OLDH, NEWH)).toBe(`${NEWH}/projects/example-website-main`)
    expect(legacyRepoPathTarget(`${OLDH}/projects/x/`, OLDH, NEWH)).toBe(`${NEWH}/projects/x`)
  })
  it('leaves every other path alone, and is a no-op when both homes are the same', () => {
    expect(legacyRepoPathTarget(`${OLDH}X/projects/a`, OLDH, NEWH)).toBeNull()
    expect(legacyRepoPathTarget(`${NEWH}/projects/a`, OLDH, NEWH)).toBeNull()
    expect(legacyRepoPathTarget(`${OLDH}/projects/a`, OLDH, OLDH)).toBeNull()
  })
  it('defaults: /home/operator → the install home (none when they are the same)', async () => {
    const { LEGACY_APP_HOME } = await import('../config.js')
    const got = legacyRepoPathTarget('/home/operator/projects/a')
    expect(got).toBe((LEGACY_APP_HOME as string) === '/home/operator' ? null : `${LEGACY_APP_HOME}/projects/a`)
  })
})

describe('fixLegacyRepoPaths (boot migration + "Fix paths")', () => {
  // Fake "server" homes inside the temp dir so nothing real is touched.
  const OLD = path.join(DIR, 'old-home')
  const NEW = path.join(DIR, 'new-home')
  const JSON_FILE = path.join(DIR, 'workspaces.json')
  let db: Database.Database

  beforeAll(() => {
    fs.mkdirSync(path.join(NEW, 'projects', 'example-website-main'), { recursive: true })
    fs.mkdirSync(path.join(OLD, 'projects', 'still-here'), { recursive: true })
    fs.mkdirSync(path.join(NEW, 'projects', 'still-here'), { recursive: true })
  })
  beforeEach(() => {
    db = new Database(':memory:')
    db.exec(`CREATE TABLE workspace_repos (id INTEGER PRIMARY KEY AUTOINCREMENT, workspace TEXT, name TEXT, repo_path TEXT, vault_path TEXT)`)
    const ins = db.prepare('INSERT INTO workspace_repos (workspace, name, repo_path, vault_path) VALUES (?, ?, ?, ?)')
    ins.run('your-org', 'example-website', `${OLD}/projects/example-website-main`, `${OLD}/second-brain`)
    ins.run('your-org', 'crm-infra', `${OLD}/projects/example-crm-infra`, null) // target missing
    ins.run('your-org', 'kept', `${OLD}/projects/still-here`, null) // old folder still exists
    ins.run('your-org', 'fine', `${NEW}/projects/example-website-main`, null) // already fixed
    ins.run('other', 'example-website', `${OLD}/projects/example-website-main`, null)
    fs.writeFileSync(JSON_FILE, JSON.stringify({
      workspaces: {
        'your-org': { projects: [
          { name: 'example-website', path: `${OLD}/projects/example-website-main`, github: 'x/y' },
          { name: 'crm-infra', path: `${OLD}/projects/example-crm-infra` },
          { name: 'not-a-repo-row', path: `${OLD}/projects/example-website-main` },
        ] },
        untouched: { projects: [{ name: 'example-website', path: `${OLD}/projects/example-website-main` }], vault_path: `${OLD}/vault` },
      },
    }, null, 2))
  })
  const run = (over: Record<string, unknown> = {}) =>
    fixLegacyRepoPaths({ db, oldHome: OLD, newHome: NEW, workspacesJsonFile: JSON_FILE, logTag: '[test]', ...over })
  const paths = () => Object.fromEntries((db.prepare("SELECT workspace || '/' || name AS k, repo_path FROM workspace_repos").all() as { k: string; repo_path: string }[]).map(r => [r.k, r.repo_path]))

  it('rewrites a leftover path when the new folder exists and the old one does not', () => {
    const r = run()
    expect(r.changed.map(c => `${c.workspace}/${c.name}`)).toEqual(['your-org/example-website', 'other/example-website'])
    expect(paths()['your-org/example-website']).toBe(`${NEW}/projects/example-website-main`)
  })

  it('target missing = untouched (and reported); old folder still there = untouched', () => {
    const r = run()
    expect(paths()['your-org/crm-infra']).toBe(`${OLD}/projects/example-crm-infra`)
    expect(paths()['your-org/kept']).toBe(`${OLD}/projects/still-here`)
    expect(r.skipped.map(s => [s.name, s.reason])).toEqual([['crm-infra', 'target_missing'], ['kept', 'old_path_exists']])
  })

  it('already fixed = no-op; a second run changes nothing', () => {
    run()
    const before = paths()
    const second = run()
    expect(second.changed).toEqual([])
    expect(second.workspaces_json).toEqual([])
    expect(paths()).toEqual(before)
    expect(before['your-org/fine']).toBe(`${NEW}/projects/example-website-main`)
  })

  it('never touches vault_path or other columns', () => {
    run()
    const row = db.prepare("SELECT vault_path FROM workspace_repos WHERE name = 'example-website' AND workspace = 'your-org'").get() as { vault_path: string }
    expect(row.vault_path).toBe(`${OLD}/second-brain`)
  })

  it('fixes only the matching workspaces.json project entries, keeping every other key', () => {
    const r = run()
    expect(r.workspaces_json).toEqual([
      { workspace: 'your-org', name: 'example-website', from: `${OLD}/projects/example-website-main`, to: `${NEW}/projects/example-website-main` },
    ])
    const data = JSON.parse(fs.readFileSync(JSON_FILE, 'utf8'))
    const ag = data.workspaces['your-org'].projects
    expect(ag[0]).toEqual({ name: 'example-website', path: `${NEW}/projects/example-website-main`, github: 'x/y' })
    expect(ag[1].path).toBe(`${OLD}/projects/example-crm-infra`) // target missing
    expect(ag[2].path).toBe(`${OLD}/projects/example-website-main`) // no repo row
    expect(data.workspaces.untouched).toEqual({ projects: [{ name: 'example-website', path: `${OLD}/projects/example-website-main` }], vault_path: `${OLD}/vault` })
  })

  it('the Settings button scope: only the named workspace', () => {
    const r = run({ workspace: 'other' })
    expect(r.changed.map(c => `${c.workspace}/${c.name}`)).toEqual(['other/example-website'])
    expect(paths()['your-org/example-website']).toBe(`${OLD}/projects/example-website-main`)
  })

  it('leaves an unreadable workspaces.json alone', () => {
    fs.writeFileSync(JSON_FILE, '{ not json')
    const r = run()
    expect(r.workspaces_json).toEqual([])
    expect(fs.readFileSync(JSON_FILE, 'utf8')).toBe('{ not json')
  })
})
