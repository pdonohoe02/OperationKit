import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import http from 'http'
import { execFileSync } from 'child_process'
import express from 'express'
import cookieParser from 'cookie-parser'
import jwt from 'jsonwebtoken'
import type { Objective } from '@operationkit/shared'

// obj 79 — fresh installs: registering a repo must make it resolvable for
// session spawns (workspaces.json + DB fallback) and give it a repo-local
// credential helper. Everything points at temp paths; nothing live is touched.
const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-repo-reg-'))
const TMP_DB = path.join(DIR, 'test.db')
const WS_JSON = path.join(DIR, 'ai-workspace', 'workspaces.json')
process.env.DB_PATH = TMP_DB
process.env.JWT_SECRET = 'test-secret-repo-reg'
process.env.WORKSPACES_JSON_PATH = WS_JSON
// The credential helper is only set on a checkout inside the projects folder (CodeQL js/path-injection).
process.env.PROJECTS_DIR = path.join(DIR, 'projects')

const { initDb, getDb } = await import('../db/index.js')
// obj 900803: a fresh DB no longer seeds the author's workspaces — this suite uses them.
const { seedLegacyWorkspaces } = await import('../__fixtures__/legacy-workspaces.js')
const { default: adminWorkspacesRouter } = await import('./admin-workspaces.js')
const { invalidateWorkspacesCache } = await import('../services/workspaces.js')
const { resolveWorkdir, loadDbRepoPaths } = await import('../services/prompt-builder-workdir.js')
const { upsertWorkspacesJsonProject } = await import('../services/workspaces-json.js')
const { PROJECTS_DIR } = await import('../config.js')

let server: http.Server
let baseUrl: string
const cookie = `token=${jwt.sign({ id: 1, username: 'tester', role: 'admin' }, 'test-secret-repo-reg', { expiresIn: '1h' })}`

function gitRepo(name: string): string {
  const p = path.join(DIR, 'projects', name)
  fs.mkdirSync(p, { recursive: true })
  execFileSync('git', ['init', '-q', p])
  return p
}
const localHelper = (repo: string): string => {
  try {
    return execFileSync('git', ['-C', repo, 'config', '--local', '--get-all', 'credential.helper'], { encoding: 'utf8' }).trim()
  } catch { return '' }
}
const obj = (over: Partial<Objective>): Objective => ({ id: 7, workspace: 'example', project: 'proj', agent_context: 'cto', ...over } as Objective)

async function post(p: string, body: unknown) {
  const res = await fetch(`${baseUrl}${p}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookie }, body: JSON.stringify(body),
  })
  return { status: res.status, json: await res.json().catch(() => null) }
}

beforeAll(async () => {
  initDb()
  await seedLegacyWorkspaces(getDb())
  const app = express()
  app.use(express.json())
  app.use(cookieParser())
  app.use('/api/admin/workspaces', adminWorkspacesRouter)
  await new Promise<void>(r => { server = app.listen(0, () => r()) })
  const a = server.address()
  if (!a || typeof a === 'string') throw new Error('no address')
  baseUrl = `http://127.0.0.1:${a.port}`
})
afterAll(async () => {
  await new Promise<void>(r => server.close(() => r()))
  try { getDb().close() } catch {}
  fs.rmSync(DIR, { recursive: true, force: true })
})
beforeEach(() => {
  getDb().exec('DELETE FROM workspace_repos')
  invalidateWorkspacesCache()
  fs.rmSync(WS_JSON, { force: true })
})

describe('POST /api/admin/workspaces/:slug/repos — registration side effects', () => {
  it('creates workspaces.json when missing and records the project under the workspace', async () => {
    const repo = gitRepo('alpha')
    const r = await post('/api/admin/workspaces/example/repos', { name: 'alpha', repo_path: repo })
    expect(r.status).toBe(201)
    const data = JSON.parse(fs.readFileSync(WS_JSON, 'utf8'))
    expect(data.workspaces.example.projects).toEqual([{ name: 'alpha', path: repo }])
  })

  it('merges into an existing workspaces.json without dropping other workspaces/projects', async () => {
    fs.mkdirSync(path.dirname(WS_JSON), { recursive: true })
    fs.writeFileSync(WS_JSON, JSON.stringify({ version: 2, workspaces: { other: { projects: [{ name: 'x', path: '/x' }] }, example: { label: 'A', projects: [] } } }))
    const repo = gitRepo('beta')
    await post('/api/admin/workspaces/example/repos', { name: 'beta', repo_path: repo })
    const data = JSON.parse(fs.readFileSync(WS_JSON, 'utf8'))
    expect(data.version).toBe(2)
    expect(data.workspaces.other.projects).toEqual([{ name: 'x', path: '/x' }])
    expect(data.workspaces.example.label).toBe('A')
    expect(data.workspaces.example.projects).toEqual([{ name: 'beta', path: repo }])
  })

  it('then resolveWorkdir resolves a card linked to that project (was: fail-closed on fresh installs)', async () => {
    const repo = gitRepo('gamma')
    await post('/api/admin/workspaces/example/repos', { name: 'gamma', repo_path: repo })
    expect(resolveWorkdir(obj({ project: 'gamma' }))).toBe(repo)
  })

  it('sets a repo-local credential.helper "!gh auth git-credential" on the checkout', async () => {
    const repo = gitRepo('delta')
    await post('/api/admin/workspaces/example/repos', { name: 'delta', repo_path: repo })
    expect(localHelper(repo)).toBe('!gh auth git-credential')
  })

  it('a repo registered OUTSIDE the projects folder is still registered, but gets no credential helper', async () => {
    const repo = path.join(DIR, 'elsewhere', 'omega')
    fs.mkdirSync(repo, { recursive: true })
    execFileSync('git', ['init', '-q', repo])
    const r = await post('/api/admin/workspaces/example/repos', { name: 'omega', repo_path: repo })
    expect(r.status).toBe(201)
    expect(localHelper(repo)).toBe('')
    expect(resolveWorkdir(obj({ project: 'omega' }))).toBe(repo)
  })

  it('keeps an existing repo-local credential helper', async () => {
    const repo = gitRepo('epsilon')
    execFileSync('git', ['-C', repo, 'config', '--local', 'credential.helper', 'store'])
    await post('/api/admin/workspaces/example/repos', { name: 'epsilon', repo_path: repo })
    expect(localHelper(repo)).toBe('store')
  })

  it('never overwrites an unparseable workspaces.json (hand-edited)', async () => {
    fs.mkdirSync(path.dirname(WS_JSON), { recursive: true })
    fs.writeFileSync(WS_JSON, '{ not json')
    const r = await post('/api/admin/workspaces/example/repos', { name: 'zeta', repo_path: gitRepo('zeta') })
    expect(r.status).toBe(201) // registration itself still succeeds
    expect(fs.readFileSync(WS_JSON, 'utf8')).toBe('{ not json')
  })

  it('a repo without repo_path writes nothing', async () => {
    await post('/api/admin/workspaces/example/repos', { name: 'no-path' })
    expect(fs.existsSync(WS_JSON)).toBe(false)
  })
})

describe('upsertWorkspacesJsonProject', () => {
  it('updates a moved path and reports unchanged on a repeat', () => {
    const f = path.join(DIR, 'ws-upsert.json')
    expect(upsertWorkspacesJsonProject({ workspace: 'w', name: 'p', repoPath: '/a/p/' }, f)).toBe('created')
    expect(upsertWorkspacesJsonProject({ workspace: 'w', name: 'p', repoPath: '/a/p' }, f)).toBe('unchanged')
    expect(upsertWorkspacesJsonProject({ workspace: 'w', name: 'p', repoPath: '/b/p' }, f)).toBe('updated')
    expect(JSON.parse(fs.readFileSync(f, 'utf8')).workspaces.w.projects).toEqual([{ name: 'p', path: '/b/p' }])
  })
  it('rejects a relative path', () => {
    expect(upsertWorkspacesJsonProject({ workspace: 'w', name: 'p', repoPath: 'rel/p' }, path.join(DIR, 'rel.json'))).toBe('skipped')
  })
})

describe('resolveWorkdir — workspace_repos DB fallback, still fail-closed', () => {
  const exists = (set: string[]) => (p: string) => set.includes(p)

  it('no workspaces.json + a DB-registered repo → its repo_path', () => {
    expect(resolveWorkdir(obj({}), {
      workspaces: null,
      dbRepoPaths: () => ['/srv/projects/proj/'],
      existsSync: exists(['/srv/projects/proj']),
    })).toBe('/srv/projects/proj')
  })

  it('workspaces.json still wins when it maps the project', () => {
    expect(resolveWorkdir(obj({}), {
      workspaces: { example: { projects: [{ name: 'proj', path: '/json/proj' }] } },
      dbRepoPaths: () => ['/db/proj'],
      existsSync: exists(['/json/proj', '/db/proj']),
    })).toBe('/json/proj')
  })

  it('skips DB rows whose path does not exist, then fails closed', () => {
    expect(() => resolveWorkdir(obj({}), {
      workspaces: null, dbRepoPaths: () => ['/gone/proj'], existsSync: () => false,
    })).toThrow(/fail-closed/)
  })

  it('NEVER falls back to the bare projects root, even when a DB row points at it', () => {
    expect(() => resolveWorkdir(obj({}), {
      workspaces: null, dbRepoPaths: () => [PROJECTS_DIR, `${PROJECTS_DIR}/`, '/'], existsSync: () => true,
    })).toThrow(/Refusing to fall back to the bare projects root/)
  })

  it('ignores relative DB paths', () => {
    expect(() => resolveWorkdir(obj({}), {
      workspaces: null, dbRepoPaths: () => ['projects/proj'], existsSync: () => true,
    })).toThrow(/fail-closed/)
  })

  it('no project at all → no DB lookup, agent workdir as before', () => {
    let asked = false
    resolveWorkdir(obj({ project: null as unknown as string }), { dbRepoPaths: () => { asked = true; return [] } })
    expect(asked).toBe(false)
  })

  it('loadDbRepoPaths reads workspace_repos, the objective’s own workspace first', () => {
    const ins = getDb().prepare('INSERT INTO workspace_repos (workspace, name, repo_path) VALUES (?, ?, ?)')
    ins.run('operator', 'shared', '/other/shared')
    ins.run('example', 'shared', '/own/shared')
    ins.run('example', 'shared', null)
    expect(loadDbRepoPaths('shared', 'example')).toEqual(['/own/shared', '/other/shared'])
    expect(loadDbRepoPaths('shared', 'operator')).toEqual(['/other/shared', '/own/shared'])
    expect(loadDbRepoPaths('nope', 'example')).toEqual([])
  })
})

// obj 902580 — Edit path (server-side validation), path_exists, Fix paths.
describe('Repo paths in workspace Settings (obj 902580)', () => {
  async function req(method: string, p: string, body?: unknown) {
    const res = await fetch(`${baseUrl}${p}`, {
      method, headers: { 'Content-Type': 'application/json', Cookie: cookie }, body: body === undefined ? undefined : JSON.stringify(body),
    })
    return { status: res.status, json: await res.json().catch(() => null) }
  }
  const insertRepo = (name: string, repoPath: string | null) => Number(getDb()
    .prepare('INSERT INTO workspace_repos (workspace, name, repo_path) VALUES (?, ?, ?)')
    .run('example', name, repoPath).lastInsertRowid)

  it('GET …/repos reports path_exists per repo (true / false / null)', async () => {
    insertRepo('here', gitRepo('here'))
    insertRepo('gone', '/home/operator/projects/example-website-main')
    insertRepo('nopath', null)
    const r = await req('GET', '/api/admin/workspaces/example/repos')
    expect(r.status).toBe(200)
    const byName = Object.fromEntries((r.json as Array<{ name: string; path_exists: unknown }>).map(x => [x.name, x.path_exists]))
    expect(byName).toEqual({ gone: false, here: true, nopath: null })
  })

  it('PATCH repo_path saves a real git checkout and syncs workspaces.json', async () => {
    const id = insertRepo('site', '/home/operator/projects/example-website-main')
    const repo = gitRepo('site-new')
    const r = await req('PATCH', `/api/admin/workspaces/example/repos/${id}`, { repo_path: `${repo}/` })
    expect(r.status).toBe(200)
    expect(r.json).toMatchObject({ repo_path: repo, path_exists: true })
    expect(JSON.parse(fs.readFileSync(WS_JSON, 'utf8')).workspaces.example.projects).toEqual([{ name: 'site', path: repo }])
  })

  it.each([
    ['a missing folder', '/home/operator/projects/example-website-main', 'repo_path_missing', /does not exist on this server/],
    ['a relative path', 'projects/site', 'repo_path_not_absolute', /not an absolute path/],
    ['the bare projects root', '__ROOT__', 'repo_path_projects_root', /projects folder itself/],
    ['a folder without .git', '__PLAIN__', 'repo_path_not_git', /not a git checkout/],
    ['an empty value', '', 'repo_path_empty', /Enter the folder/],
  ])('PATCH refuses %s with a clear message and saves nothing', async (_label, value, code, msg) => {
    const id = insertRepo('site', '/old/path')
    let v = value
    if (v === '__ROOT__') v = PROJECTS_DIR
    if (v === '__PLAIN__') { v = path.join(DIR, 'projects', 'plain'); fs.mkdirSync(v, { recursive: true }) }
    const r = await req('PATCH', `/api/admin/workspaces/example/repos/${id}`, { repo_path: v })
    expect(r.status).toBe(400)
    expect(r.json).toMatchObject({ code })
    expect(String((r.json as { error: string }).error)).toMatch(msg)
    expect((getDb().prepare('SELECT repo_path FROM workspace_repos WHERE id = ?').get(id) as { repo_path: string }).repo_path).toBe('/old/path')
  })

  it('PATCH without repo_path (docs toggle) is not validated against the stored path', async () => {
    const id = insertRepo('site', '/home/operator/projects/gone')
    const r = await req('PATCH', `/api/admin/workspaces/example/repos/${id}`, { docs_enabled: false })
    expect(r.status).toBe(200)
    expect(r.json).toMatchObject({ docs_enabled: false, repo_path: '/home/operator/projects/gone', path_exists: false })
  })

  it('POST …/repos/fix-paths leaves a leftover path alone when its /home/operator target is missing, and returns the list', async () => {
    const id = insertRepo('crm-infra', '/home/operator/projects/cc-test-902580-no-such-repo')
    const r = await req('POST', '/api/admin/workspaces/example/repos/fix-paths')
    expect(r.status).toBe(200)
    const body = r.json as { changed: unknown[]; skipped: Array<{ id: number; reason: string; to: string }>; repos: Array<{ id: number; path_exists: boolean }> }
    expect(body.changed).toEqual([])
    // The public mirror rewrites the install home to /home/operator itself; there
    // the fixer is a no-op (nothing to map), so nothing is reported as skipped.
    const { LEGACY_APP_HOME } = await import('../config.js')
    expect(body.skipped).toEqual((LEGACY_APP_HOME as string) === '/home/operator'
      ? []
      : [expect.objectContaining({ id, reason: 'target_missing', to: `${LEGACY_APP_HOME}/projects/cc-test-902580-no-such-repo` })])
    expect(body.repos.find(x => x.id === id)?.path_exists).toBe(false)
    expect((getDb().prepare('SELECT repo_path FROM workspace_repos WHERE id = ?').get(id) as { repo_path: string }).repo_path)
      .toBe('/home/operator/projects/cc-test-902580-no-such-repo')
  })

  it('fix-paths on an unknown workspace is a 404', async () => {
    expect((await req('POST', '/api/admin/workspaces/nope-902580/repos/fix-paths')).status).toBe(404)
  })
})
