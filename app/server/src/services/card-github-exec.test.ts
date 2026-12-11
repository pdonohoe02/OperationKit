/**
 * obj 902308 — the CI-green gate and the status-claim guard read GitHub with the
 * card owner's connection (the session broker's credential) when the server has no
 * gh login of its own, instead of failing open on "gh auth login".
 *
 * A fake `gh` on PATH answers only when the owner's token is in its env, and
 * otherwise prints gh's real "not logged in" text — the exact failure of card
 * #902226 / PR 1022 on 2026-12-05.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { spawnSync } from 'child_process'

vi.mock('node-pty', () => ({ spawn: () => { throw new Error('node-pty is not available in card-github-exec tests') } }))

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-card-gh-'))
process.env.DB_PATH = path.join(TMP, 'cc.db')
process.env.JWT_SECRET = 'test-secret-card-github-exec-xxxxxx'
process.env.SECRETS_MASTER_KEY = Buffer.alloc(32, 7).toString('base64')
process.env.TEST_CRED_ENCRYPTION_KEY = Buffer.alloc(32, 8).toString('base64')

const { initDb, getDb } = await import('../db/index.js')
const githubTokens = await import('./user-github-tokens.js')
const { cardGithubExec } = await import('./card-github-exec.js')
const { githubSessionAccess } = await import('./session-spawn-env.js')
const { githubCredentialForCard } = await import('./connector-broker.js')
const { setAccess } = await import('../connectors/access.js')
const { runCompletionGate, applyGateHandback, clearRequiredChecksCache } = await import('./ci-green-gate.js')
const { checkStatusClaims } = await import('./status-claims-check.js')

const OWNER = 21
const PAT = 'github_pat_11GATE_ownerSecret_0000000000000'
const REPO = 'Acme/App'
const PR_URL = 'https://github.com/Acme/App/pull/1022'
/** The fake gh must be executable; some sandboxes mount /tmp noexec, so fall back to node_modules. */
function execDir(): string {
  for (const base of [TMP, path.resolve('node_modules'), path.resolve('../node_modules')]) {
    try {
      const d = fs.mkdtempSync(path.join(base, '.cc-card-gh-bin-'))
      const probe = path.join(d, 'probe')
      fs.writeFileSync(probe, '#!/bin/sh\nexit 0\n', { mode: 0o755 })
      if (spawnSync(probe).status === 0) { fs.rmSync(probe); return d }
      fs.rmSync(d, { recursive: true, force: true })
    } catch { /* try the next */ }
  }
  throw new Error('no executable temp dir for the fake gh')
}
const BIN = execDir()
const CALLS = path.join(TMP, 'gh-calls.log')
const saved: Record<string, string | undefined> = {}

function addCard(id: number, over: Record<string, unknown> = {}): void {
  const row = {
    id, title: `card ${id}`, status: 'review', workspace: 'ws-a', project: 'app', created_by: OWNER,
    agent_context: 'general', pr_number: 1022, pr_url: PR_URL, ...over,
  }
  const cols = Object.keys(row)
  getDb().prepare(`INSERT INTO objectives (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`)
    .run(...cols.map(c => (row as Record<string, unknown>)[c]))
}

function ghCalls(): string[] {
  return fs.existsSync(CALLS) ? fs.readFileSync(CALLS, 'utf8').trim().split('\n').filter(Boolean) : []
}

beforeAll(() => {
  initDb()
  // Logs whether a token reached it (never the token), then answers like gh.
  fs.writeFileSync(path.join(BIN, 'gh'), `#!/bin/sh
if [ "$GH_TOKEN" = "${PAT}" ]; then echo "token $*" >> "${CALLS}"; else echo "no-token $*" >> "${CALLS}"
  echo "To get started with GitHub CLI, please run:  gh auth login" >&2
  echo "Alternatively, populate the GH_TOKEN environment variable with a GitHub API authentication token." >&2
  exit 4
fi
case "$*" in
  *rules/branches*) echo '[{"type":"required_status_checks","parameters":{"required_status_checks":[{"context":"gate"}]}}]' ;;
  *mergeStateStatus*) echo '{"state":"MERGED","mergeStateStatus":"UNKNOWN","statusCheckRollup":[{"__typename":"CheckRun","name":"gate","status":"COMPLETED","conclusion":"SUCCESS"}]}' ;;
  "pr view"*) echo '{"number":1022,"url":"${PR_URL}","headRefOid":"9dc544bc","baseRefName":"main","state":"MERGED","statusCheckRollup":[{"__typename":"CheckRun","name":"gate","status":"COMPLETED","conclusion":"SUCCESS"}]}' ;;
  *) echo "unexpected $*" >&2; exit 1 ;;
esac
`, { mode: 0o755 })
  for (const k of ['PATH', 'GH_TOKEN', 'GITHUB_TOKEN', 'GH_CONFIG_DIR']) saved[k] = process.env[k]
  process.env.PATH = `${BIN}:${process.env.PATH}`
  delete process.env.GH_TOKEN
  delete process.env.GITHUB_TOKEN
  process.env.GH_CONFIG_DIR = path.join(TMP, 'empty-gh-config') // no hosts.yml = no server login
})

afterAll(() => {
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v }
  fs.rmSync(TMP, { recursive: true, force: true })
  fs.rmSync(BIN, { recursive: true, force: true })
})

beforeEach(() => {
  const db = getDb()
  db.exec(`DELETE FROM objectives; DELETE FROM user_github_tokens; DELETE FROM users; DELETE FROM workspace_repos;
           DELETE FROM settings WHERE key IN ('bot_session_scope_enabled','connector_access_default_deny');`)
  try { db.exec('DELETE FROM objective_completion_gate') } catch { /* lazy table */ }
  try { db.exec('DELETE FROM connector_access') } catch { /* lazy table */ }
  db.prepare(`INSERT INTO users (id, username, password_hash, role) VALUES (?, 'owner', 'x', 'admin')`).run(OWNER)
  for (const ws of ['ws-a', 'ws-b']) db.prepare(`INSERT OR IGNORE INTO workspaces (slug, name) VALUES (?, ?)`).run(ws, ws)
  db.prepare(`INSERT INTO workspace_repos (workspace, name, github) VALUES ('ws-a', 'app', ?)`).run(REPO)
  githubTokens.upsert(OWNER, { rawToken: PAT, login: 'owner-gh', githubUserId: 1, email: '1+owner-gh@users.noreply.github.com', scopes: null, tokenType: 'pat_fine' })
  clearRequiredChecksCache()
  fs.rmSync(CALLS, { force: true })
})

describe('cardGithubExec — which credential', () => {
  it('the server\'s own login still wins when it has one (unchanged behaviour)', () => {
    addCard(1)
    expect(cardGithubExec(getDb(), 1, REPO, { env: { GH_TOKEN: 'server' } }).source).toBe('server_env')
    expect(cardGithubExec(getDb(), 1, REPO, { env: {}, serverGhLogin: () => true }).source).toBe('server_gh_login')
  })

  it('no server login → the card owner\'s connection, the session broker\'s resolver', () => {
    addCard(1)
    const r = cardGithubExec(getDb(), 1, REPO)
    expect(r.source).toBe('connection')
    expect(JSON.stringify(r)).not.toContain(PAT)
  })

  it('a done card still resolves (the gate runs as a merge closes it)', () => {
    addCard(1, { status: 'done' })
    expect(cardGithubExec(getDb(), 1, REPO).source).toBe('connection')
  })

  it('a repo not linked to the card\'s workspace gets no credential and a plain error, never gh\'s auth text', async () => {
    addCard(1, { workspace: 'ws-b' })
    const r = cardGithubExec(getDb(), 1, REPO)
    expect(r.source).toBe('none')
    expect(r.code).toBe('repo_out_of_scope')
    await expect(r.exec('gh', ['pr', 'view', '1'])).rejects.toThrow(/No GitHub credential for Acme\/App .*repo_out_of_scope/)
    expect(ghCalls()).toEqual([])
  })

  it('an owner with no GitHub connection gets no credential', () => {
    addCard(1)
    getDb().exec('DELETE FROM user_github_tokens')
    expect(cardGithubExec(getDb(), 1, REPO)).toMatchObject({ source: 'none', code: 'github_not_connected' })
  })
})

describe('runCompletionGate with no injected runner (the 902226 path)', () => {
  it('confirms a green merged PR through the owner\'s connection instead of failing open', async () => {
    addCard(902226)
    const r = await runCompletionGate(getDb(), { id: 902226, pr_number: 1022, pr_url: PR_URL }, { pathway: 'test' })
    expect(r.decision.action).toBe('allow')
    expect(r.decision.reason).not.toMatch(/errored|failing open/)
    expect(r.decision.requiredChecks).toEqual(['gate'])
    const row = getDb().prepare('SELECT resolution, head_sha, last_action FROM objective_completion_gate WHERE objective_id = ?').get(902226) as Record<string, string>
    expect(row).toMatchObject({ resolution: 'green', head_sha: '9dc544bc', last_action: 'allow' })
    expect(ghCalls().every(l => l.startsWith('token '))).toBe(true)
    expect(ghCalls().length).toBeGreaterThan(0)
  })

  it('without a usable connection it fails CLOSED: blocked, never allow, no completed-unverified', async () => {
    addCard(902226)
    getDb().exec('DELETE FROM user_github_tokens')
    const alerts: unknown[] = []
    const r = await runCompletionGate(getDb(), { id: 902226, pr_number: 1022, pr_url: PR_URL }, { pathway: 'test', alert: a => { alerts.push(a) } })
    expect(r.blocked).toBe(true)
    expect(r.decision.action).not.toBe('allow')
    expect(r.decision.reason).toMatch(/github_not_connected/)
    expect(r.decision.reason).not.toMatch(/gh auth login/)
    expect(r.handback).toMatch(/held/)
    const row = getDb().prepare('SELECT resolution, last_action, last_reason FROM objective_completion_gate WHERE objective_id = ?').get(902226) as Record<string, string | null>
    expect(row.resolution).toBeNull()
    expect(row.last_action).toBe('error')
    expect(row.last_reason).toMatch(/github_not_connected/)
    expect(alerts).toHaveLength(1)
  })

  it('a held card parks in review (no worker respawn) and is not closed', async () => {
    addCard(902226, { status: 'review' })
    getDb().exec('DELETE FROM user_github_tokens')
    const obj = { id: 902226, pr_number: 1022, pr_url: PR_URL, session_id: 'sess-x' }
    const r = await runCompletionGate(getDb(), obj, { pathway: 'test' })
    let respawned = false
    const landed = applyGateHandback(getDb(), obj, r, { sendFollowUp: () => { respawned = true; return 'new' } })
    expect(landed).toBe('review')
    expect(respawned).toBe(false)
    const card = getDb().prepare('SELECT status, ai_review_verdict FROM objectives WHERE id = ?').get(902226) as Record<string, string | null>
    expect(card.status).toBe('review')
    expect(card.ai_review_verdict).not.toBe('fail')
  })
})

describe('checkStatusClaims with no injected runner', () => {
  it('reads the card\'s PR with the owner\'s connection, so "green" is backed, not "not checked"', async () => {
    addCard(7, { ai_review_verdict: 'pass' })
    const r = await checkStatusClaims(getDb(), 'PR #1022 is green.', { objectiveId: 7 })
    expect(r.text).not.toMatch(/not confirmed now|not checked|could not be read/i)
    expect(ghCalls().every(l => l.startsWith('token '))).toBe(true)
    expect(ghCalls().length).toBe(1)
  })
})

/**
 * obj 902823 — a card of a bot with its own connector list (the Example CTO pack
 * lists GitHub) under the owner's "All agents" rule. Cards 902806 / 902807 were
 * refused `github_no_grant` while Settings showed GitHub on for all agents.
 * The server gate, the session broker and the worker's start decision must agree.
 */
describe('obj 902823 — pack-scoped bot: the gate and the worker make the same decision', () => {
  const row = (id: number) => getDb().prepare('SELECT * FROM objectives WHERE id = ?').get(id) as Parameters<typeof githubSessionAccess>[0]

  it('All agents (no rule) + GitHub on the bot\'s list → worker, broker and gate all resolve the owner\'s connection', () => {
    addCard(1, { agent_context: 'example-cto' })
    expect(githubSessionAccess(row(1))).toMatchObject({ state: 'connected', login: 'owner-gh' })
    expect(githubCredentialForCard(row(1), OWNER, REPO)).toMatchObject({ ok: true, source: 'connection' })
    const gate = cardGithubExec(getDb(), 1, REPO)
    expect(gate.source).toBe('connection')
    expect(JSON.stringify(gate)).not.toContain(PAT)
  })

  it('a list that names the bot (or its worker-persona alias) still works', () => {
    addCard(1, { agent_context: 'example-cto' })
    setAccess('github', OWNER, { agents: ['example-cto'], workspaces: null, allow_delegated: false })
    expect(cardGithubExec(getDb(), 1, REPO).source).toBe('connection')
  })

  it('an explicit list that leaves the bot out still refuses, for the worker and the gate alike', async () => {
    addCard(1, { agent_context: 'example-cto' })
    setAccess('github', OWNER, { agents: ['general'], workspaces: null, allow_delegated: false })
    expect(githubSessionAccess(row(1))).toMatchObject({ state: 'unavailable', reason: 'access_rule' })
    const gate = cardGithubExec(getDb(), 1, REPO)
    expect(gate).toMatchObject({ source: 'none', code: 'github_access_rule' })
    await expect(gate.exec('gh', ['pr', 'view', '1'])).rejects.toThrow(/github_access_rule/)
    // "Nobody" is a refusal too.
    setAccess('github', OWNER, { agents: [], workspaces: null, allow_delegated: false })
    expect(cardGithubExec(getDb(), 1, REPO)).toMatchObject({ source: 'none', code: 'github_access_rule' })
    expect(ghCalls()).toEqual([])
  })

  it('a workspace list that leaves the card\'s workspace out still refuses', () => {
    addCard(1, { agent_context: 'example-cto' })
    setAccess('github', OWNER, { agents: null, workspaces: ['ws-b'], allow_delegated: false })
    expect(cardGithubExec(getDb(), 1, REPO)).toMatchObject({ source: 'none', code: 'github_access_rule' })
  })

  it('the repo wall is unchanged: a repo not linked to the workspace is refused before any rule is read', () => {
    addCard(1, { agent_context: 'example-cto' })
    expect(cardGithubExec(getDb(), 1, 'Acme/Other')).toMatchObject({ source: 'none', code: 'repo_out_of_scope' })
    const cred = githubCredentialForCard(row(1), OWNER, 'Acme/Other')
    expect(cred).toMatchObject({ ok: false, code: 'repo_out_of_scope' })
  })

  it('the bot\'s own list stays the ceiling: All agents does not give GitHub to a bot whose list leaves it out, and the refusal says so', () => {
    addCard(1, { agent_context: 'example-cfo' })
    expect(githubSessionAccess(row(1))).toMatchObject({ state: 'unavailable', reason: 'bot_scope' })
    const cred = githubCredentialForCard(row(1), OWNER, REPO)
    expect(cred).toMatchObject({ ok: false, code: 'github_bot_scope' })
    expect(cred.ok ? '' : cred.error).toMatch(/bot's own connector list \(pack example-cfo\)/)
    expect(cardGithubExec(getDb(), 1, REPO)).toMatchObject({ source: 'none', code: 'github_bot_scope' })
  })

  it('connector_access_default_deny=1 keeps "must be named": All agents is then no grant, and the refusal names the rule', () => {
    getDb().prepare(`INSERT INTO settings (key, value) VALUES ('connector_access_default_deny', '1')`).run()
    addCard(1, { agent_context: 'example-cto' })
    const cred = githubCredentialForCard(row(1), OWNER, REPO)
    expect(cred).toMatchObject({ ok: false, code: 'github_no_grant' })
    expect(cred.ok ? '' : cred.error).toMatch(/Who can use it rule: it says All agents, but github must name the bot example-cto/)
    setAccess('github', OWNER, { agents: ['example-cto'], workspaces: null, allow_delegated: false })
    expect(githubCredentialForCard(row(1), OWNER, REPO)).toMatchObject({ ok: true, source: 'connection' })
  })
})
