/**
 * obj 902620 — the delivery loop reported `github_credential_missing` while card
 * workers opened PRs on the same repo every day.
 *
 * Root cause (pinned in section 1): the loop used the grant-merge chain, which
 * asks for the admin's GitHub connection with a use of `{ workspace }` and no
 * agent. A "Who can use it" rule that names agents then refuses it
 * (`access_rule`), while the card worker's broker asks with
 * `{ agent: card.agent_context, workspace }` and passes.
 *
 * These tests pin:
 *  1. the root-cause case now resolves (and the old chain still refuses it);
 *  2. the order: workspace integration → loop admin's connection → the card
 *     worker's own credential → the server's login;
 *  3. a classic token without `repo` is skipped and, with nothing else, is a
 *     `github_scope_missing: needs …` reason; GitHub's 403 at merge time says the same;
 *  4. no token ever reaches a result, a log line, a status row, a card line or
 *     the in-memory last tick.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import type { ExecFn } from '../ci-green-gate-decide.js'

process.env.TEST_CRED_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString('base64')
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-loop-gh-auth-'))
process.env.DB_PATH = path.join(TMP, 'db.sqlite')
delete process.env.GH_TOKEN
delete process.env.GITHUB_TOKEN

// Every `gh` the sweep would run with a stored token answers GitHub's
// "this token may not do that" 403. Which token it was built with is recorded.
const builtWith: string[] = []
vi.mock('../grant-merge-github-auth.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../grant-merge-github-auth.js')>()),
  serverGhLoginPresent: () => false,
  ghExecWithToken: (token: string): ExecFn => {
    builtWith.push(token)
    return async () => { throw new Error('GraphQL: Resource not accessible by personal access token (repository.pullRequest)') }
  },
}))

const { initDb, getDb } = await import('../../db/index.js')
const tokens = await import('../user-github-tokens.js')
const { setAccess } = await import('../../connectors/access.js')
const { createWorkspace } = await import('../workspaces.js')
const { resolveMergeGithubAuth } = await import('../grant-merge-github-auth.js')
const {
  resolveLoopGithubAuth, classicScopesTooNarrow, githubScopeErrorNeeds, scopeMissingWhy, LOOP_GITHUB_NEEDS,
} = await import('./github-auth.js')
const { runDeliveryLoopSweep, readLoopTick, readLoopStatus, __resetLoopTickForTests } = await import('./sweep.js')

const ADMIN = 31
const OWNER = 32
const REPO = 'your-org/operationkit'
const ADMIN_PAT = 'github_pat_11LOOP_adminSecret_9911'
const OWNER_PAT = 'github_pat_11LOOP_ownerSecret_7722'
const CLASSIC_NARROW = 'ghp_LOOPclassicNarrowSecret_5533'
const SECRETS = [ADMIN_PAT, OWNER_PAT, CLASSIC_NARROW]
const NO_SERVER = { env: {} as NodeJS.ProcessEnv, serverGhLogin: () => false }

function link(userId: number, raw: string, type: 'pat_fine' | 'pat_classic' = 'pat_fine', scopes: string | null = null): void {
  tokens.upsert(userId, { rawToken: raw, login: `gh-${userId}`, githubUserId: userId, email: `${userId}@users.noreply.github.com`, scopes, tokenType: type })
}

/** A `gh` runner factory that records which token each runner was built for. */
function recorder() {
  const used: string[] = []
  const tokenExec = (t: string): ExecFn => { used.push(t); return async () => '' }
  return { used, tokenExec }
}

const tickCards = () => readLoopTick()?.cards

let nextId = 800
function card(over: { assigned_user_id?: number | null; created_by?: number | null; agent_context?: string | null } = {}) {
  const id = nextId++
  getDb().prepare(`INSERT INTO objectives (id, title, description, status, type, workspace, project, pr_url, pr_number, ai_review_verdict, agent_context, assigned_user_id, created_by)
    VALUES (?, 'Fix x', 'small fix', 'review', 'task', 'ops', 'operationkit', ?, 9, 'pass', ?, ?, ?)`)
    .run(id, `https://github.com/${REPO}/pull/9`, over.agent_context === undefined ? 'general' : over.agent_context, over.assigned_user_id ?? null, over.created_by ?? OWNER)
  return getDb().prepare('SELECT * FROM objectives WHERE id = ?').get(id) as import('./merge.js').LoopCard
}

beforeAll(() => {
  initDb()
  const db = getDb()
  for (const [id, name] of [[ADMIN, 'loopadmin'], [OWNER, 'cardowner']] as const) {
    db.prepare(`INSERT OR IGNORE INTO users (id, username, password_hash, role) VALUES (?, ?, 'x', 'admin')`).run(id, name)
  }
  createWorkspace({ slug: 'ops', name: 'Ops', default_agent_pool: ['general'] })
  db.prepare("INSERT INTO workspace_repos (workspace, name, github) VALUES ('ops', 'operationkit', ?)").run(REPO)
})

beforeEach(() => {
  getDb().exec('DELETE FROM user_github_tokens; DELETE FROM workspace_integrations;')
  setAccess('github', ADMIN, { agents: null, workspaces: null })
  setAccess('github', OWNER, { agents: null, workspaces: null })
  builtWith.length = 0
})
afterEach(() => { vi.restoreAllMocks() })

describe('1. the root cause: a Who-can-use-it rule that names agents', () => {
  it('the old chain refuses the admin connection; the loop now finds it for the card worker\'s use', async () => {
    link(ADMIN, ADMIN_PAT)
    setAccess('github', ADMIN, { agents: ['general'], workspaces: ['ops'] })
    const c = card()
    // Before: workspace-only use → access_rule → null → github_credential_missing.
    expect(resolveMergeGithubAuth({ workspace: 'ops', grantorUserId: ADMIN }, NO_SERVER)).toBeNull()
    // After: the same use the card worker presents.
    const r = recorder()
    const out = await resolveLoopGithubAuth({ card: c, workspace: 'ops', repo: REPO, grantorUserId: ADMIN }, { ...NO_SERVER, tokenExec: r.tokenExec })
    expect(out).toMatchObject({ ok: true, source: 'admin_connection', userId: ADMIN })
    expect(r.used).toEqual([ADMIN_PAT])
  })

  it("a rule naming another agent still refuses the admin's connection (the owner's rule is kept)", async () => {
    link(ADMIN, ADMIN_PAT)
    setAccess('github', ADMIN, { agents: ['someone-else'], workspaces: null })
    const r = recorder()
    const out = await resolveLoopGithubAuth({ card: card(), repo: REPO, grantorUserId: ADMIN }, { ...NO_SERVER, tokenExec: r.tokenExec })
    expect(out.ok).toBe(false)
    if (!out.ok) {
      expect(out.code).toBe('github_credential_missing')
      expect(out.why).toContain(`admin #${ADMIN}'s GitHub connection: access_rule`)
    }
    expect(r.used).toEqual([])
  })
})

describe('2. resolution order', () => {
  it('workspace integration first, even when the admin and the card owner are connected', async () => {
    link(ADMIN, ADMIN_PAT)
    link(OWNER, OWNER_PAT)
    const r = recorder()
    const out = await resolveLoopGithubAuth({ card: card(), repo: REPO, grantorUserId: ADMIN }, { ...NO_SERVER, tokenExec: r.tokenExec, workspaceToken: () => 'ws-integration-token' })
    expect(out).toMatchObject({ ok: true, source: 'workspace_integration' })
    expect(r.used).toEqual(['ws-integration-token'])
  })

  it("then the loop admin's connection", async () => {
    link(ADMIN, ADMIN_PAT)
    link(OWNER, OWNER_PAT)
    const r = recorder()
    const out = await resolveLoopGithubAuth({ card: card(), repo: REPO, grantorUserId: ADMIN }, { ...NO_SERVER, tokenExec: r.tokenExec })
    expect(out).toMatchObject({ ok: true, source: 'admin_connection' })
    expect(r.used).toEqual([ADMIN_PAT])
  })

  it("then exactly the credential the card's worker uses (the card owner's connection, broker path)", async () => {
    link(OWNER, OWNER_PAT)
    const r = recorder()
    const out = await resolveLoopGithubAuth({ card: card({ created_by: OWNER }), repo: REPO, grantorUserId: ADMIN }, { ...NO_SERVER, tokenExec: r.tokenExec })
    expect(out).toMatchObject({ ok: true, source: 'card_worker_credential', userId: OWNER })
    expect(r.used).toEqual([OWNER_PAT])
  })

  it('the card worker path keeps the repo wall: a repo not linked to the workspace gets nothing', async () => {
    link(OWNER, OWNER_PAT)
    const r = recorder()
    const out = await resolveLoopGithubAuth({ card: card(), repo: 'someone/else', grantorUserId: null }, { ...NO_SERVER, tokenExec: r.tokenExec })
    expect(out.ok).toBe(false)
    if (!out.ok) expect(out.why).toContain('repo_out_of_scope')
    expect(r.used).toEqual([])
  })

  it("then the server's own login", async () => {
    const r = recorder()
    const out = await resolveLoopGithubAuth({ card: card(), repo: REPO, grantorUserId: ADMIN }, { env: { GH_TOKEN: 'server-env-token' }, serverGhLogin: () => false, tokenExec: r.tokenExec })
    expect(out).toMatchObject({ ok: true, source: 'server_login' })
    expect(r.used).toEqual([])
    const r2 = await resolveLoopGithubAuth({ card: card(), repo: REPO, grantorUserId: ADMIN }, { env: {}, serverGhLogin: () => true, tokenExec: r.tokenExec })
    expect(r2).toMatchObject({ ok: true, source: 'server_login' })
  })

  it('nothing anywhere: github_credential_missing that names every source tried', async () => {
    const out = await resolveLoopGithubAuth({ card: card(), repo: REPO, grantorUserId: ADMIN }, NO_SERVER)
    expect(out.ok).toBe(false)
    if (out.ok) return
    expect(out.code).toBe('github_credential_missing')
    expect(out.why).toMatch(/workspace "ops" has no GitHub integration/)
    expect(out.why).toMatch(/admin #31's GitHub connection: not_connected/)
    expect(out.why).toMatch(/worker credential: github_not_connected/)
    expect(out.why).toMatch(/the server has no GitHub login/)
    expect(out.why).toContain('Settings → Integrations → GitHub')
  })
})

describe('3. scope missing is said, never a silent wait', () => {
  it('a classic token without repo is skipped; with nothing else the reason is github_scope_missing: needs …', async () => {
    link(ADMIN, CLASSIC_NARROW, 'pat_classic', 'read:org, workflow')
    const r = recorder()
    const out = await resolveLoopGithubAuth({ card: card({ created_by: ADMIN }), repo: REPO, grantorUserId: ADMIN }, { ...NO_SERVER, tokenExec: r.tokenExec })
    expect(out.ok).toBe(false)
    if (out.ok) return
    expect(out.code).toBe('github_scope_missing')
    expect(out.needs).toBe(LOOP_GITHUB_NEEDS)
    expect(out.why).toMatch(/^github_scope_missing: needs .*Contents: write.*Pull requests: write.*repo scope/)
    expect(r.used).toEqual([])
  })

  it('a narrow admin token falls through to a usable card-worker credential', async () => {
    link(ADMIN, CLASSIC_NARROW, 'pat_classic', 'read:org')
    link(OWNER, OWNER_PAT)
    const r = recorder()
    const out = await resolveLoopGithubAuth({ card: card(), repo: REPO, grantorUserId: ADMIN }, { ...NO_SERVER, tokenExec: r.tokenExec })
    expect(out).toMatchObject({ ok: true, source: 'card_worker_credential' })
    expect(r.used).toEqual([OWNER_PAT])
  })

  it('scope helpers', () => {
    expect(classicScopesTooNarrow({ token_type: 'pat_classic', scopes: 'repo, workflow' })).toBe(false)
    expect(classicScopesTooNarrow({ token_type: 'pat_classic', scopes: 'public_repo' })).toBe(true)
    expect(classicScopesTooNarrow({ token_type: 'pat_fine', scopes: null })).toBe(false)
    expect(classicScopesTooNarrow({ token_type: 'pat_classic', scopes: '' })).toBe(false)
    expect(githubScopeErrorNeeds('GraphQL: Resource not accessible by personal access token (mergePullRequest)')).toBe(LOOP_GITHUB_NEEDS)
    expect(githubScopeErrorNeeds('m1 does not have the correct permissions to execute `MergePullRequest`')).toBe(LOOP_GITHUB_NEEDS)
    expect(githubScopeErrorNeeds('GraphQL: Could not resolve to a Repository with the name x/y')).toMatch(/private repository/)
    expect(githubScopeErrorNeeds('HTTP 502 Bad Gateway')).toBeNull()
    expect(scopeMissingWhy('X')).toBe('github_scope_missing: needs X. Connect GitHub with that access in Settings → Integrations → GitHub.')
  })

  it('a sweep whose credential GitHub refuses (403) shows github_scope_missing per card and in the last tick', async () => {
    const db = getDb()
    db.prepare("UPDATE settings SET value = '1' WHERE key = 'delivery_loop_enabled'").run()
    db.prepare("UPDATE settings SET value = 'ops' WHERE key = 'delivery_loop_workspaces'").run()
    db.prepare("INSERT INTO setting_changes (key, old_value, new_value, actor, actor_user_id, via) VALUES ('delivery_loop_enabled', '0', '1', 'loopadmin', ?, 'test')").run(ADMIN)
    link(ADMIN, ADMIN_PAT)
    __resetLoopTickForTests()
    const logs: string[] = []
    for (const m of ['log', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation((...a: unknown[]) => { logs.push(a.map(String).join(' ')) })
    db.prepare("UPDATE objectives SET status = 'done' WHERE status = 'review'").run()
    const c = card()
    const res = await runDeliveryLoopSweep({ skipDeploy: true, skipCleanup: true })
    expect(tickCards()).toBe(1)
    expect(builtWith).toEqual([ADMIN_PAT])
    expect(res.cards).toEqual([expect.objectContaining({ objective_id: c.id, outcome: 'waiting', code: 'github_scope_missing' })])
    expect(readLoopStatus(db).find(r => r.objective_id === c.id)).toMatchObject({ code: 'github_scope_missing' })
    expect(String(readLoopStatus(db).find(r => r.objective_id === c.id)?.detail)).toMatch(/^github_scope_missing: needs /)
    const tick = readLoopTick()
    expect(tick?.github).toMatchObject({ ok: false, code: 'github_scope_missing', needs: LOOP_GITHUB_NEEDS })

    // 4. No token anywhere a person or a log can see.
    const cardLines = JSON.stringify(db.prepare('SELECT * FROM activity_log WHERE objective_id = ?').all(c.id))
    const surfaces = [JSON.stringify(res), JSON.stringify(readLoopStatus(db)), JSON.stringify(tick), cardLines, logs.join('\n')]
    for (const s of surfaces) for (const secret of SECRETS) expect(s).not.toContain(secret)
  })
})

describe('4. no-leak: resolver results never carry a token', () => {
  it('ok and failure results are token-free when serialized', async () => {
    link(ADMIN, ADMIN_PAT)
    link(OWNER, OWNER_PAT)
    const ok = await resolveLoopGithubAuth({ card: card(), repo: REPO, grantorUserId: ADMIN }, NO_SERVER)
    expect(ok.ok).toBe(true)
    const { exec: _exec, ...rest } = ok as { exec: unknown }
    for (const s of SECRETS) expect(JSON.stringify(rest)).not.toContain(s)
    getDb().exec('DELETE FROM user_github_tokens')
    link(ADMIN, CLASSIC_NARROW, 'pat_classic', 'gist')
    const bad = await resolveLoopGithubAuth({ card: card({ created_by: ADMIN }), repo: REPO, grantorUserId: ADMIN }, NO_SERVER)
    expect(bad.ok).toBe(false)
    for (const s of SECRETS) expect(JSON.stringify(bad)).not.toContain(s)
  })
})
