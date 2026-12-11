/**
 * OSS sync watcher IO (obj 902568) against a real temp DB and a fake `gh`:
 * card filed once per blocker key, threads resolved only for fixed alerts (and
 * logged), the 15-minute clock, config, and that nothing ever dismisses an
 * alert, merges, or touches settings on GitHub.
 */
import { describe, it, expect, beforeAll, beforeEach } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-oss-sync-watch-'))
process.env.DB_PATH = path.join(TMP, 'db.sqlite')
process.env.JWT_SECRET = 'test-secret-oss-sync-watch'
process.env.TRANSCRIPT_DIR = TMP

type Db = import('better-sqlite3').Database
let db: Db
let W: typeof import('./watch.js')

const REPO = 'acme/public-kit'
const HEAD = 'a'.repeat(40)
const MERGE = 'm'.repeat(40)

interface Fake {
  calls: string[][]
  pr: { head: string; mergeable: boolean | null; state: string; body: string }
  threads: { id: string; isResolved: boolean; login: string; type: string; body: string }[]
  alerts: Record<number, { state: string; rule: string; sev: string; path: string; line: number }>
  instances: Record<number, { state: string; commit_sha: string }[]>
  checks: { id: number; name: string; status: string; conclusion: string | null; app: string | null }[]
  prAlerts: number[]
}
let fake: Fake
const link = (n: number) => `https://github.com/${REPO}/security/code-scanning/${n}`

async function exec(file: string, args: string[]): Promise<string> {
  fake.calls.push([file, ...args])
  if (file !== 'gh') throw new Error('unexpected exec')
  if (args[0] === 'pr' && args[1] === 'list') return JSON.stringify([{ number: 176 }])
  if (args[0] !== 'api') throw new Error(`unexpected gh ${args.join(' ')}`)
  if (args[1] === 'graphql') {
    const q = args.find(a => a.startsWith('query=')) ?? ''
    if (q.includes('resolveReviewThread')) {
      const id = (args.find(a => a.startsWith('id=')) ?? '').slice(3)
      const t = fake.threads.find(x => x.id === id)
      if (t) t.isResolved = true
      return JSON.stringify({ data: { resolveReviewThread: { thread: { isResolved: true } } } })
    }
    return JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { nodes: fake.threads.map(t => ({
      id: t.id, isResolved: t.isResolved, isOutdated: true, path: 'a.ts', comments: { nodes: [{ body: t.body, author: { login: t.login, __typename: t.type } }] },
    })) } } } } })
  }
  const url = args.find(a => a.startsWith('repos/')) ?? ''
  if (url === `repos/${REPO}/pulls/176`) {
    return JSON.stringify({ number: 176, html_url: `https://github.com/${REPO}/pull/176`, head: { sha: fake.pr.head }, mergeable: fake.pr.mergeable, mergeable_state: fake.pr.state, merge_commit_sha: MERGE, body: fake.pr.body })
  }
  if (url.startsWith(`repos/${REPO}/commits/`) && url.includes('/check-runs')) return fake.checks.map(c => JSON.stringify(c)).join('\n')
  if (url.startsWith(`repos/${REPO}/commits/`) && url.endsWith('/status')) return JSON.stringify({ statuses: [] })
  const inst = url.match(/code-scanning\/alerts\/(\d+)\/instances/)
  if (inst) return (fake.instances[Number(inst[1])] ?? []).map(i => JSON.stringify(i)).join('\n')
  const one = url.match(/code-scanning\/alerts\/(\d+)$/)
  if (one) {
    const a = fake.alerts[Number(one[1])]
    if (!a) throw new Error('HTTP 404')
    return JSON.stringify({ number: Number(one[1]), state: a.state, html_url: link(Number(one[1])), rule: { id: a.rule, security_severity_level: a.sev }, most_recent_instance: { location: { path: a.path, start_line: a.line } } })
  }
  if (url.includes('code-scanning/alerts?pr=176')) {
    return fake.prAlerts.map(n => { const a = fake.alerts[n]; return JSON.stringify({ number: n, state: a.state, html_url: link(n), rule: { id: a.rule, security_severity_level: a.sev }, most_recent_instance: { location: { path: a.path, start_line: a.line } } }) }).join('\n')
  }
  throw new Error(`unexpected gh api ${args.join(' ')}`)
}

const config = { publicRepo: REPO, privateRepo: 'acme/private-kit', workspace: 'operationkit' }
const deps = () => ({ db, exec, config, requiredChecks: async () => ['gate'], log: () => {} })

beforeAll(async () => {
  const dbMod = await import('../../db/index.js')
  dbMod.initDb()
  db = dbMod.getDb() as Db
  W = await import('./watch.js')
  db.prepare("INSERT OR IGNORE INTO workspaces (slug, name) VALUES ('operationkit', 'Operation Kit')").run()
})

beforeEach(() => {
  db.exec('DELETE FROM oss_sync_blocker_cards; DELETE FROM oss_sync_thread_resolutions; DELETE FROM oss_sync_watch_state')
  db.prepare("DELETE FROM objectives WHERE origin = 'oss-sync-watch'").run()
  fake = {
    calls: [],
    pr: { head: HEAD, mergeable: true, state: 'blocked', body: '' },
    threads: [
      { id: 'T-fixed', isResolved: false, login: 'github-advanced-security', type: 'Bot', body: `Finding\n${link(11)}` },
      { id: 'T-open', isResolved: false, login: 'github-advanced-security', type: 'Bot', body: `Finding\n${link(12)}` },
      { id: 'T-dismissed', isResolved: false, login: 'github-advanced-security', type: 'Bot', body: `Finding\n${link(13)}` },
      { id: 'T-person', isResolved: false, login: 'reviewer', type: 'User', body: 'please rename' },
      { id: 'T-nolink', isResolved: false, login: 'github-advanced-security', type: 'Bot', body: 'no link' },
    ],
    alerts: {
      11: { state: 'fixed', rule: 'js/sql-injection', sev: 'high', path: 'app/server/src/a.ts', line: 3 },
      12: { state: 'open', rule: 'js/redos', sev: 'medium', path: 'app/server/src/b.ts', line: 9 },
      13: { state: 'dismissed', rule: 'js/xss', sev: 'high', path: 'c.ts', line: 1 },
    },
    instances: { 11: [{ state: 'fixed', commit_sha: MERGE }], 12: [{ state: 'open', commit_sha: MERGE }] },
    checks: [
      { id: 1, name: 'gate', status: 'completed', conclusion: 'success', app: 'github-actions' },
      { id: 2, name: 'Analyze (javascript-typescript)', status: 'completed', conclusion: 'success', app: 'github-actions' },
      { id: 3, name: 'CodeQL', status: 'completed', conclusion: 'failure', app: 'github-advanced-security' },
    ],
    prAlerts: [12],
  }
})

describe('checkSyncPr', () => {
  it('resolves ONLY the fixed-alert thread, logs it, keeps the rest, and files one card', async () => {
    const r = await W.checkSyncPr(deps(), 176)
    expect(r.resolved.map(x => x.threadId)).toEqual(['T-fixed'])
    expect(Object.fromEntries(r.kept.map(k => [k.threadId, k.reason]))).toEqual({
      'T-open': 'open_on_pr', 'T-dismissed': 'alert_dismissed', 'T-person': 'not_code_scanning_bot', 'T-nolink': 'alert_unparseable',
    })
    const log = db.prepare('SELECT thread_id, alert_number, alert_state, instance_states, reason, head_sha FROM oss_sync_thread_resolutions').all()
    expect(log).toEqual([{ thread_id: 'T-fixed', alert_number: 11, alert_state: 'fixed', instance_states: '["fixed"]', reason: 'alert_fixed', head_sha: HEAD }])
    expect(r.blockers.outcome).toBe('blocked')
    expect(r.blockers.failingChecks).toEqual(['CodeQL'])
    expect(r.card?.filed).toBe(true)
    const card = db.prepare('SELECT * FROM objectives WHERE id = ?').get(r.card!.objectiveId) as Record<string, unknown>
    expect(card).toMatchObject({ workspace: 'operationkit', project: 'private-kit', status: 'queue', origin: 'oss-sync-watch', create_pr: 1, owner_bot: 'Operation Kit', dedupe_key: `oss-sync-blocker:${r.key}` })
    expect(String(card.title)).toMatch(/^Unblock public sync PR #176: 1 CodeQL alert, 1 failing check/)
    expect(String(card.description)).toContain(`[#12](${link(12)})`)
    expect(String(card.description)).toContain('`js/redos`')
    expect(String(card.description)).toContain(HEAD)
  })

  it('files at most one card per key: the same blockers again file nothing; a new alert files a new card', async () => {
    const first = await W.checkSyncPr(deps(), 176)
    const again = await W.checkSyncPr(deps(), 176)
    expect(again.key).toBe(first.key)
    expect(again.card).toMatchObject({ filed: false, objectiveId: first.card!.objectiveId })
    fake.alerts[14] = { state: 'open', rule: 'js/path-injection', sev: 'high', path: 'd.ts', line: 2 }
    fake.prAlerts = [12, 14]
    const third = await W.checkSyncPr(deps(), 176)
    expect(third.key).not.toBe(first.key)
    expect(third.card?.filed).toBe(true)
    expect((db.prepare("SELECT COUNT(*) AS n FROM objectives WHERE origin = 'oss-sync-watch'").get() as { n: number }).n).toBe(2)
  })

  it('a key that already has a ledger row is never re-filed, even after its card is closed', async () => {
    const first = await W.checkSyncPr(deps(), 176)
    db.prepare("UPDATE objectives SET status = 'done' WHERE id = ?").run(first.card!.objectiveId)
    const again = await W.checkSyncPr(deps(), 176)
    expect(again.card?.filed).toBe(false)
  })

  it('while CodeQL is still running nothing is resolved and no card is filed (waiting)', async () => {
    fake.checks[2] = { id: 3, name: 'CodeQL', status: 'in_progress', conclusion: null, app: 'github-advanced-security' }
    const r = await W.checkSyncPr(deps(), 176)
    expect(r.resolved).toEqual([])
    expect(r.kept.find(k => k.threadId === 'T-fixed')?.reason).toBe('analysis_missing')
    expect(r.blockers.outcome).toBe('waiting')
    expect(r.card).toBeNull()
  })

  it('a clean PR files nothing', async () => {
    fake.threads = []
    fake.prAlerts = []
    fake.checks[2].conclusion = 'success'
    fake.pr.state = 'clean'
    const r = await W.checkSyncPr(deps(), 176)
    expect(r.blockers.outcome).toBe('clean')
    expect(r.card).toBeNull()
  })

  it('never dismisses an alert, merges, or writes anything on GitHub except resolveReviewThread', async () => {
    await W.checkSyncPr(deps(), 176)
    const writes = fake.calls.filter(c => c.includes('--method') || c.includes('-X') || c.includes('PATCH') || c.includes('PUT') || c.includes('POST') || c[1] === 'pr' && c[2] === 'merge')
    expect(writes).toEqual([])
    const mutations = fake.calls.filter(c => c.some(a => a.startsWith('query=mutation')))
    expect(mutations.every(c => c.some(a => a.includes('resolveReviewThread')))).toBe(true)
    expect(fake.calls.some(c => c.some(a => /dismiss|pulls\/\d+\/merge|mergePullRequest|enablePullRequestAutoMerge|state=dismissed/i.test(a)))).toBe(false)
  })
})

describe('watchTick — the clock', () => {
  it('a new head waits 15 minutes, then looks; a refresh restarts the wait', async () => {
    const t0 = 2_000_000_000_000
    expect(await W.watchTick({ ...deps(), now: t0 })).toMatchObject({ ran: false, reason: 'not due' })
    expect(await W.watchTick({ ...deps(), now: t0 + 10 * 60_000 })).toMatchObject({ ran: false })
    const r = await W.watchTick({ ...deps(), now: t0 + 15 * 60_000 })
    expect(r.ran).toBe(true)
    const st = db.prepare('SELECT * FROM oss_sync_watch_state WHERE repo = ?').get(REPO) as { last_outcome: string; head_seen_at: number }
    expect(st.last_outcome).toBe('blocked')
    expect(st.head_seen_at).toBe(t0)
    // Blocked: nothing for 45 minutes.
    expect(await W.watchTick({ ...deps(), now: t0 + 30 * 60_000 })).toMatchObject({ ran: false })
    expect((await W.watchTick({ ...deps(), now: t0 + 60 * 60_000 })).ran).toBe(true)
    // A refresh (new head) waits 15 minutes again.
    fake.pr.head = 'b'.repeat(40)
    expect(await W.watchTick({ ...deps(), now: t0 + 61 * 60_000 })).toMatchObject({ ran: false, reason: 'not due' })
  })

  it('the private check already reported findings in the PR body → looks at once', async () => {
    fake.pr.body = 'Public-tree CodeQL: 2 open findings from private PR #1109'
    expect((await W.watchTick({ ...deps(), now: 3_000_000_000_000 })).ran).toBe(true)
  })
})

describe('watchConfig', () => {
  it('off by switch, idle with no public repo, reads the private checkout file, needs the workspace', () => {
    const dir = fs.mkdtempSync(path.join(TMP, 'repo-'))
    expect(W.watchConfig(db, { env: {}, repoDir: dir })).toMatchObject({ ok: false })
    fs.mkdirSync(path.join(dir, 'scripts'))
    fs.writeFileSync(path.join(dir, 'scripts', 'oss-public-repo.txt'), '# comment\nrepo: acme/public-kit\n')
    expect(W.watchConfig(db, { env: {}, repoDir: dir, privateRepo: 'acme/private-kit' })).toEqual({ ok: true, config })
    expect(W.watchConfig(db, { env: { CC_OSS_SYNC_PUBLIC_REPO: 'other/repo' }, repoDir: dir })).toMatchObject({ ok: true, config: { publicRepo: 'other/repo' } })
    db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('oss_sync_watch_workspace', 'nope')").run()
    expect(W.watchConfig(db, { env: {}, repoDir: dir })).toMatchObject({ ok: false, reason: 'workspace nope does not exist' })
    db.prepare("DELETE FROM settings WHERE key = 'oss_sync_watch_workspace'").run()
    db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('oss_sync_watch_enabled', '0')").run()
    expect(W.watchConfig(db, { env: {}, repoDir: dir })).toMatchObject({ ok: false })
    db.prepare("DELETE FROM settings WHERE key = 'oss_sync_watch_enabled'").run()
  })
})
