/**
 * obj 902598 — the delivery loop's deploy start + the sweep's switch.
 *  - switch off: the sweep reads no card (no SELECT on objectives at all);
 *  - one deploy at a time: a running deploy, the cooldown, the shared lock and a
 *    loop rollback that failed all wait or stop;
 *  - an unreviewed commit riding along, or a new foreign-key miss, refuses
 *    before anything runs on the host;
 *  - a clean start runs `loop-deploy` with the exact argv (no token in it, the
 *    app checkout's HOST path last) and writes the request file the host runner reads;
 *  - the target missing from the app's own checkout after the server-side fetch
 *    waits (never launches, never refuses); an update.sh already running on the
 *    host waits;
 *  - a host refusal before anything changed (preflight, lock) puts the merges back.
 */
import { describe, it, expect, beforeAll, afterEach } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-delivery-loop-deploy-'))
process.env.DB_PATH = path.join(TMP, 'cc.db')
process.env.CC_AUTO_DEPLOY_LOCK = path.join(TMP, 'deploy.lock')
process.env.CC_DEV_OPS_DATA_DIR = path.join(TMP, 'data')
process.env.CC_DEV_OPS_HOST_DATA_DIR = '/srv/ok-data'
process.env.CC_DELIVERY_LOOP_BARE_STORE = '/opt/operationkit-private.git'
process.env.CC_DEV_OPS_HEALTH_URL = 'https://ok.example.test/api/health'

const { initDb, getDb } = await import('../../db/index.js')
const d = await import('./deploy.js')
const { runDeliveryLoopSweep } = await import('./sweep.js')
const { readDeliveryLoopSettings } = await import('./settings.js')
const { setHostRunnerForTests } = await import('../dev-ops/host-exec.js')
const W = await import('./host-watcher.js')

const REPO = 'your-org/operationkit'
const LIVE = 'a'.repeat(40)
const MID = 'b'.repeat(40)
const TARGET = 'c'.repeat(40)
const CHECKOUT = '/home/operator/projects/operationkit'
const HOST_CHECKOUT = '/opt/operationkit/state/home/projects/operationkit'

beforeAll(() => { initDb() })
afterEach(() => {
  setHostRunnerForTests(null)
  for (const t of ['delivery_loop_merges', 'delivery_loop_deploys', 'delivery_loop_reviews', 'delivery_loop_audit', 'dev_ops_deploys']) getDb().prepare(`DELETE FROM ${t}`).run()
  getDb().prepare("UPDATE settings SET value = '0' WHERE key = 'delivery_loop_enabled'").run()
  try { fs.unlinkSync(process.env.CC_AUTO_DEPLOY_LOCK!) } catch { /* none */ }
})

function merge(sha: string, pr = 9) {
  getDb().prepare('INSERT INTO delivery_loop_merges (repo, pr_number, objective_id, head_sha, merge_sha) VALUES (?, ?, NULL, ?, ?)').run(REPO, pr, 'f'.repeat(40), sha)
}

/** compare live...target = live → MID → TARGET; MID is the commit that may or may not be reviewed. */
function fakeGh(opts: { midPulls?: unknown[] } = {}) {
  const calls: string[][] = []
  const exec = async (_f: string, args: string[]) => {
    calls.push(args)
    const a = args.join(' ')
    if (a.includes(`compare/main...${TARGET}`)) return JSON.stringify({ status: 'behind' })
    if (a.includes(`compare/${LIVE}...${TARGET}`)) {
      return JSON.stringify({ status: 'ahead', ahead_by: 2, commits: [{ sha: MID, parents: [{ sha: LIVE }] }, { sha: TARGET, parents: [{ sha: MID }] }] })
    }
    if (a.includes(`commits/${MID}/pulls`)) return JSON.stringify(opts.midPulls ?? [])
    throw new Error(`unexpected gh ${a}`)
  }
  return { exec, calls }
}

function deps(exec: (f: string, a: string[]) => Promise<string>, over: Partial<Parameters<typeof d.startLoopDeploy>[0]> = {}) {
  return {
    db: getDb(), exec, settings: readDeliveryLoopSettings(getDb()), liveSha: async () => LIVE, lockAgeMs: () => null,
    prepareCheckout: async () => ({ ok: true as const, dir: CHECKOUT, hostDir: HOST_CHECKOUT }),
    ...over,
  }
}

describe('the switch', () => {
  it('off: the sweep reads no card and no other table beyond the switch', async () => {
    const db = getDb()
    const seen: string[] = []
    const spy = new Proxy(db, {
      get(target, prop, recv) {
        if (prop === 'prepare') return (sql: string) => { seen.push(sql); return target.prepare(sql) }
        const v = Reflect.get(target, prop, recv)
        return typeof v === 'function' ? v.bind(target) : v
      },
    })
    const r = await runDeliveryLoopSweep({ db: spy, exec: async () => { throw new Error('no GitHub call while off') } })
    expect(r).toEqual({ enabled: false, cards: [] })
    expect(seen.some(s => /objectives/i.test(s))).toBe(false)
    expect(seen.every(s => /FROM settings/i.test(s))).toBe(true)
  })
  it('anything but exactly "1" is off', async () => {
    for (const v of ['true', 'yes', ' 1', '']) {
      getDb().prepare("UPDATE settings SET value = ? WHERE key = 'delivery_loop_enabled'").run(v)
      expect((await runDeliveryLoopSweep({ exec: async () => { throw new Error('x') } })).enabled, v).toBe(false)
    }
  })
})

describe('one deploy at a time', () => {
  it('a running deploy, the cooldown and the shared lock wait; nothing reaches the host', async () => {
    merge(TARGET)
    let hostCalls = 0
    setHostRunnerForTests(async () => { hostCalls++; return { code: 0, stdout: '', stderr: '' } })
    getDb().prepare("INSERT INTO dev_ops_deploys (bot_slug, status, step) VALUES ('operation-kit-dev', 'started', 'update')").run()
    expect(await d.startLoopDeploy(deps(fakeGh().exec))).toMatchObject({ action: 'wait', code: 'deploy_running' })
    getDb().prepare("UPDATE dev_ops_deploys SET status = 'deployed'").run()
    expect(await d.startLoopDeploy(deps(fakeGh().exec))).toMatchObject({ action: 'wait', code: 'cooldown' })
    getDb().prepare('DELETE FROM dev_ops_deploys').run()
    expect(await d.startLoopDeploy(deps(fakeGh().exec, { lockAgeMs: () => 5_000 }))).toMatchObject({ action: 'wait', code: 'deploy_lock' })
    expect(hostCalls).toBe(0)
  })
  it('a loop rollback that failed stops the loop until a person deploys', () => {
    getDb().prepare("INSERT INTO dev_ops_deploys (bot_slug, status, created_at) VALUES ('delivery-loop', 'rollback_failed', datetime('now', '-1 hour'))").run()
    expect(d.deployBusy(getDb(), Date.now(), null)?.code).toBe('needs_person')
    getDb().prepare("INSERT INTO dev_ops_deploys (bot_slug, status, created_at) VALUES ('operation-kit-dev', 'deployed', datetime('now', '-1 hour'))").run()
    expect(d.deployBusy(getDb(), Date.now(), null)).toBeNull()
  })
})

describe('refusals before the host', () => {
  it('an unreviewed commit riding along refuses (ride_along)', async () => {
    merge(TARGET)
    let hostCalls = 0
    setHostRunnerForTests(async () => { hostCalls++; return { code: 0, stdout: '', stderr: '' } })
    const r = await d.startLoopDeploy(deps(fakeGh().exec))
    expect(r).toMatchObject({ action: 'refused', code: 'ride_along' })
    expect(hostCalls).toBe(0)
  })
  it('a commit merged from a PR with an independent PASS for its final head may ride along', async () => {
    merge(TARGET)
    getDb().prepare("INSERT INTO delivery_loop_reviews (repo, pr_number, head_sha, guard_verdict, verdict) VALUES (?, 12, ?, 'pass', 'pass')").run(REPO, '9'.repeat(40))
    const pulls = [{ number: 12, merged_at: '2026-12-07T00:00:00Z', merge_commit_sha: MID, head: { sha: '9'.repeat(40) }, base: { ref: 'main' } }]
    const argv: string[][] = []
    setHostRunnerForTests(async (_img, args) => { argv.push(args); return { code: 0, stdout: '', stderr: '' } })
    expect((await d.startLoopDeploy(deps(fakeGh({ midPulls: pulls }).exec))).action).toBe('started')
    expect(argv).toHaveLength(1)
  })
  it('a new foreign-key miss refuses before anything runs (fk_preflight)', async () => {
    merge(MID, 12)
    merge(TARGET)
    const db = getDb()
    db.exec('CREATE TABLE IF NOT EXISTS fk_parent_t (id INTEGER PRIMARY KEY); CREATE TABLE IF NOT EXISTS fk_child_t (p INTEGER REFERENCES fk_parent_t(id))')
    db.pragma('foreign_keys = OFF')
    db.prepare('INSERT INTO fk_child_t (p) VALUES (5)').run()
    db.pragma('foreign_keys = ON')
    let hostCalls = 0
    setHostRunnerForTests(async () => { hostCalls++; return { code: 0, stdout: '', stderr: '' } })
    try {
      const r = await d.startLoopDeploy(deps(fakeGh().exec))
      expect(r).toMatchObject({ action: 'refused', code: 'fk_preflight' })
      expect((r as { why: string }).why).toContain('fk_child_t')
      expect(hostCalls).toBe(0)
    } finally {
      db.exec('DROP TABLE fk_child_t; DROP TABLE fk_parent_t')
    }
  })
  it('the target already in the running code is already_live (no deploy)', async () => {
    merge(TARGET)
    const r = await d.startLoopDeploy(deps(fakeGh().exec, { liveSha: async () => TARGET }))
    expect(r).toMatchObject({ action: 'already_live' })
  })
})

describe('a clean start', () => {
  it('runs loop-deploy with the exact argv (no token), one row, a request file', async () => {
    merge(MID, 12)
    merge(TARGET, 13)
    const seen: Array<{ image: string; args: string[]; name?: string; detached?: boolean }> = []
    setHostRunnerForTests(async (image, args, o) => { seen.push({ image, args, name: o.name, detached: o.detached }); return { code: 0, stdout: '', stderr: '' } })
    const r = await d.startLoopDeploy(deps(fakeGh().exec))
    expect(r.action).toBe('started')
    const id = (r as { deployId: number }).deployId
    expect(seen).toHaveLength(1)
    expect(seen[0].args).toEqual(['loop-deploy', '/opt/operationkit-src', '/opt/operationkit-src/client.conf', String(id), expect.stringMatching(/\/api\/health$/), '/srv/ok-data', '/opt/operationkit-private.git', TARGET, HOST_CHECKOUT])
    expect(seen[0]).toMatchObject({ detached: true, name: `ok-dev-ops-loopdeploy-${id}` })
    expect(seen[0].args.join(' ')).not.toMatch(/token|secret|ghp_|github_pat_|Bearer|x-access/i)
    const req = JSON.parse(fs.readFileSync(d.requestFilePath(process.env.CC_DEV_OPS_DATA_DIR!, id), 'utf8'))
    expect(req).toEqual({ allowed: [TARGET, MID], fk_known: 'secret_versions:57', target: TARGET, checkout: HOST_CHECKOUT })
    // No host deploy watcher here: nothing for one to pick up.
    expect(fs.existsSync(path.join(process.env.CC_DEV_OPS_DATA_DIR!, 'delivery-loop', 'deploy-request.json'))).toBe(false)
    expect(getDb().prepare('SELECT bot_slug, status FROM dev_ops_deploys WHERE id = ?').get(id)).toEqual({ bot_slug: 'delivery-loop', status: 'started' })
    expect((getDb().prepare('SELECT COUNT(*) n FROM delivery_loop_merges WHERE deploy_id = ?').get(id) as { n: number }).n).toBe(2)
    // A second start while it runs waits, even with a new merge queued.
    merge('e'.repeat(40), 14)
    expect(await d.startLoopDeploy(deps(fakeGh().exec))).toMatchObject({ action: 'wait', code: 'deploy_running' })
    expect(seen).toHaveLength(1)
  })

  it('a deploy that could not start puts its merges back; one that rolled back does not', async () => {
    merge(TARGET)
    getDb().prepare("INSERT INTO dev_ops_deploys (id, bot_slug, status, step, created_at) VALUES (900, 'delivery-loop', 'failed', 'spawn', datetime('now','-1 hour'))").run()
    getDb().prepare("INSERT INTO delivery_loop_deploys (deploy_id, target_sha, prs_json) VALUES (900, ?, '[]')").run(TARGET)
    getDb().prepare('UPDATE delivery_loop_merges SET deploy_id = 900').run()
    getDb().prepare("INSERT INTO dev_ops_deploys (id, bot_slug, status, step, created_at) VALUES (901, 'delivery-loop', 'rolled_back', 'post-checks', datetime('now','-1 hour'))").run()
    getDb().prepare("INSERT INTO delivery_loop_deploys (deploy_id, target_sha, prs_json) VALUES (901, ?, '[]')").run(MID)
    getDb().prepare('INSERT INTO delivery_loop_merges (repo, pr_number, head_sha, merge_sha, deploy_id) VALUES (?, 12, ?, ?, 901)').run(REPO, 'f'.repeat(40), MID)
    const settled = d.takeSettledLoopDeploys(getDb())
    expect(settled.map(s => [s.deployId, s.status])).toEqual([[900, 'failed'], [901, 'rolled_back']])
    expect(d.pendingMerges(getDb()).map(m => m.merge_sha)).toEqual([TARGET])
    expect(d.takeSettledLoopDeploys(getDb())).toEqual([])
  })
})

describe('the target reaches the host through the app checkout', () => {
  const MAP = { SESSION_JAIL_HOST_PATH_MAP: '/tmp=/opt/operationkit/state/tmp,/home/operator=/opt/operationkit/state/home' }

  it('missing from the app checkout after the server-side fetch → wait; nothing reaches the host', async () => {
    merge(MID, 12)
    merge(TARGET)
    let hostCalls = 0
    setHostRunnerForTests(async () => { hostCalls++; return { code: 0, stdout: '', stderr: '' } })
    const fetched: Array<[string, string | null]> = []
    const r = await d.startLoopDeploy(deps(fakeGh().exec, {
      prepareCheckout: async (t, m) => d.prepareAppCheckout(getDb(), REPO, t, m, {
        dir: CHECKOUT, env: MAP, token: () => 'tok-from-the-card', hasCommit: () => false,
        fetch: (dir, token) => { fetched.push([dir, token]); return false },
      }),
    }))
    expect(r).toMatchObject({ action: 'wait', code: 'target_not_fetched' })
    expect(fetched).toEqual([[CHECKOUT, 'tok-from-the-card']])
    expect(hostCalls).toBe(0)
    expect(getDb().prepare('SELECT COUNT(*) n FROM dev_ops_deploys').get()).toEqual({ n: 0 })
    expect(d.pendingMerges(getDb()).map(m => m.merge_sha)).toEqual([MID, TARGET])
  })

  it('fetched into the app checkout → launches with the HOST path of that checkout', async () => {
    merge(TARGET)
    const pulls = [{ number: 12, merged_at: '2026-12-07T00:00:00Z', merge_commit_sha: MID, head: { sha: '9'.repeat(40) }, base: { ref: 'main' } }]
    getDb().prepare("INSERT INTO delivery_loop_reviews (repo, pr_number, head_sha, guard_verdict, verdict) VALUES (?, 12, ?, 'pass', 'pass')").run(REPO, '9'.repeat(40))
    const seen: string[][] = []
    setHostRunnerForTests(async (_i, args) => { seen.push(args); return { code: 0, stdout: '', stderr: '' } })
    let present = false
    const r = await d.startLoopDeploy(deps(fakeGh({ midPulls: pulls }).exec, {
      prepareCheckout: async (t, m) => d.prepareAppCheckout(getDb(), REPO, t, m, {
        dir: CHECKOUT, env: MAP, token: () => null, hasCommit: () => present, fetch: () => { present = true; return true },
      }),
    }))
    expect(r.action).toBe('started')
    expect(seen[0][seen[0].length - 1]).toBe(HOST_CHECKOUT)
    expect(seen[0].join(' ')).not.toContain('tok')
  })

  it('prepareAppCheckout: no fetch when the commit is already there; a bad path map or path refuses', () => {
    let fetches = 0
    const ok = d.prepareAppCheckout(getDb(), REPO, TARGET, [], { dir: CHECKOUT, env: {}, hasCommit: () => true, fetch: () => { fetches++; return true } })
    expect(ok).toEqual({ ok: true, dir: CHECKOUT, hostDir: CHECKOUT })
    expect(fetches).toBe(0)
    expect(d.prepareAppCheckout(getDb(), REPO, TARGET, [], { dir: CHECKOUT, env: { SESSION_JAIL_HOST_PATH_MAP: 'relative=/x' }, hasCommit: () => true })).toMatchObject({ ok: false, retry: false, code: 'host_path_map' })
    expect(d.prepareAppCheckout(getDb(), REPO, TARGET, [], { dir: '/home/operator/../etc', env: {}, hasCommit: () => true })).toMatchObject({ ok: false, retry: false, code: 'checkout_path' })
  })

  it('appCheckoutDir: the loop repo\'s workspace_repos path when it exists, else the default', () => {
    const db = getDb()
    expect(d.appCheckoutDir(db, REPO, '/fallback/checkout')).toBe('/fallback/checkout')
    db.prepare("INSERT OR IGNORE INTO workspaces (slug, name) VALUES ('dl-test-ws', 'DL test')").run()
    db.prepare("INSERT INTO workspace_repos (workspace, name, github, repo_path) VALUES ('dl-test-ws', 'cci', ?, ?)").run(REPO.toLowerCase(), TMP)
    try {
      expect(d.appCheckoutDir(db, REPO, '/fallback/checkout')).toBe(TMP)
    } finally {
      db.prepare("DELETE FROM workspace_repos WHERE name = 'cci'").run()
    }
  })

  it('an update.sh running on the host (a manual deploy) → wait; nothing reaches the host', async () => {
    merge(TARGET)
    let hostCalls = 0
    setHostRunnerForTests(async () => { hostCalls++; return { code: 0, stdout: '', stderr: '' } })
    expect(await d.startLoopDeploy(deps(fakeGh().exec, { updateRunning: async () => true }))).toMatchObject({ action: 'wait', code: 'host_update_running' })
    expect(hostCalls).toBe(0)
  })
})

describe('a host refusal before anything changed', () => {
  function settled(id: number, step: string, status = 'failed', target = TARGET) {
    getDb().prepare("INSERT INTO dev_ops_deploys (id, bot_slug, status, step, detail, created_at) VALUES (?, 'delivery-loop', ?, ?, 'x', datetime('now','-1 hour'))").run(id, status, step)
    getDb().prepare("INSERT INTO delivery_loop_deploys (deploy_id, target_sha, prs_json) VALUES (?, ?, '[]')").run(id, target)
    getDb().prepare('INSERT INTO delivery_loop_merges (repo, pr_number, head_sha, merge_sha, deploy_id) VALUES (?, ?, ?, ?, ?)').run(REPO, id, 'f'.repeat(40), target, id)
  }
  it('preflight (e.g. target_missing) and lock (update.sh running) leave the merges pending; a failed update.sh does not', () => {
    settled(910, 'preflight')
    settled(911, 'lock', 'failed', MID)
    settled(912, 'update', 'failed', 'e'.repeat(40))
    const out = d.takeSettledLoopDeploys(getDb())
    expect(out.map(o => [o.deployId, o.step, o.retry])).toEqual([[910, 'preflight', true], [911, 'lock', true], [912, 'update', false]])
    expect(d.pendingMerges(getDb()).map(m => m.merge_sha).sort()).toEqual([MID, TARGET].sort())
  })
})

// obj 902616 — a PR a PERSON merged (e.g. #1124) used to refuse every later loop
// deploy forever. Now it gets the same independent review on its final head.
describe('ride-along: a hand-merged PR gets the independent review (obj 902616)', () => {
  const PR_HEAD = 'd'.repeat(40)
  const pulls = (number: number) => [{ number, title: 'Hand merged', merged_at: '2026-12-08T00:42:39Z', merge_commit_sha: MID, head: { sha: PR_HEAD }, base: { ref: 'main' } }]
  function ghWithFiles(number: number) {
    const base = fakeGh({ midPulls: pulls(number) })
    const exec = async (f: string, args: string[]) => {
      const a = args.join(' ')
      if (a.includes(`pulls/${number}/files?`)) { base.calls.push(args); return JSON.stringify([{ filename: 'app/server/src/x.ts', status: 'modified', patch: '@@ -1 +1 @@\n-a\n+b' }]) }
      return base.exec(f, args)
    }
    return { exec, calls: base.calls }
  }
  async function withModel(verdict: 'PASS' | 'FAIL', fn: () => Promise<void>) {
    const rv = await import('./review.js')
    let calls = 0
    rv.setDeliveryLoopReviewBackendForTests(async () => { calls++; return { text: `{"verdict":"${verdict}","reasons":["r"]}` } as never })
    try { await fn() } finally { rv.setDeliveryLoopReviewBackendForTests(null) }
    return calls
  }

  it('a hand-merged PR that passes the independent review rides along (stored, so not reviewed twice)', async () => {
    merge(TARGET)
    setHostRunnerForTests(async () => ({ code: 0, stdout: '', stderr: '' }))
    const gh = ghWithFiles(1124)
    const settings = readDeliveryLoopSettings(getDb())
    const calls = await withModel('PASS', async () => {
      const r = await d.startLoopDeploy(deps(gh.exec, { reviewMergedCommit: sha => d.reviewMergedPrCommit(getDb(), gh.exec, settings, sha) }))
      expect(r.action).not.toBe('refused')
      // second look: the stored PASS is read, no second model call
      expect(await d.reviewMergedPrCommit(getDb(), gh.exec, settings, MID)).toBe(true)
    })
    expect(calls).toBe(1)
    expect(getDb().prepare("SELECT verdict FROM delivery_loop_reviews WHERE pr_number = 1124").get()).toEqual({ verdict: 'pass' })
  })

  it('a FAIL keeps it out: the deploy refuses ride_along as before', async () => {
    merge(TARGET)
    const gh = ghWithFiles(1124)
    const settings = readDeliveryLoopSettings(getDb())
    await withModel('FAIL', async () => {
      const r = await d.startLoopDeploy(deps(gh.exec, { reviewMergedCommit: sha => d.reviewMergedPrCommit(getDb(), gh.exec, settings, sha) }))
      expect(r).toMatchObject({ action: 'refused', code: 'ride_along' })
    })
  })

  it('an excluded / reserved PR is never reviewed into a deploy (645, 961)', async () => {
    const settings = readDeliveryLoopSettings(getDb())
    for (const n of [645, 961]) {
      const gh = ghWithFiles(n)
      const calls = await withModel('PASS', async () => {
        expect(await d.reviewMergedPrCommit(getDb(), gh.exec, settings, MID)).toBe(false)
      })
      expect(calls).toBe(0)
      expect(gh.calls.some(a => a.join(' ').includes('/files?'))).toBe(false)
    }
  })

  it('no reviewer given = the old rule (refuse)', async () => {
    merge(TARGET)
    expect(await d.startLoopDeploy(deps(ghWithFiles(1124).exec))).toMatchObject({ action: 'refused', code: 'ride_along' })
  })
})

describe('the live commit without the host runner (obj 902635)', () => {
  const OFF_STDERR = 'docker: Error response from daemon: privileged / host-namespace containers are not allowed. The only exception is the Operation Kit Dev host runner, which is off on this install (set HOST_RUNNER="on" in client.conf and re-run install.sh to allow it).'
  const saved = process.env.GIT_SHA
  afterEach(() => { if (saved === undefined) delete process.env.GIT_SHA; else process.env.GIT_SHA = saved })

  it('resolveLiveCommit: src-info wins; GIT_SHA only as a full 40-char fallback; a mismatch logs a code only', () => {
    const logs: string[] = []
    const log = (l: string) => { logs.push(l) }
    expect(d.resolveLiveCommit({ ok: true, head: LIVE }, { GIT_SHA: TARGET }, log)).toEqual({ sha: LIVE, source: 'src_info', hostRunnerOff: false })
    expect(logs).toHaveLength(1)
    expect(logs[0]).toContain('live_sha_mismatch')
    expect(logs[0]).not.toContain(LIVE)
    expect(logs[0]).not.toContain(TARGET)
    expect(d.resolveLiveCommit({ ok: true, head: LIVE }, { GIT_SHA: LIVE }, log).source).toBe('src_info')
    expect(logs).toHaveLength(1)
    expect(d.resolveLiveCommit({ ok: false, host_runner_off: true }, { GIT_SHA: TARGET.toUpperCase() }, log)).toEqual({ sha: TARGET, source: 'git_sha', hostRunnerOff: true })
    expect(d.resolveLiveCommit({ ok: true, head: null }, { GIT_SHA: TARGET }, log)).toEqual({ sha: TARGET, source: 'git_sha', hostRunnerOff: false })
    for (const bad of ['', 'cccccccccccc', 'z'.repeat(40), `${TARGET}0`]) {
      expect(d.resolveLiveCommit({ ok: false }, { GIT_SHA: bad }, log), bad).toEqual({ sha: null, source: null, hostRunnerOff: false })
    }
  })

  it('live_unknown only when neither src-info nor GIT_SHA gives a sha; host runner off says so instead', async () => {
    merge(TARGET)
    expect(await d.startLoopDeploy(deps(fakeGh().exec, { liveSha: async () => null }))).toMatchObject({ action: 'refused', code: 'live_unknown' })
    const r = await d.startLoopDeploy(deps(fakeGh().exec, { liveSha: async () => null, hostRunnerOff: async () => true }))
    expect(r).toMatchObject({ action: 'refused', code: 'host_runner_off', why: 'the host runner is off on this install, so the loop cannot start a deploy on the server' })
  })

  it('host runner off with a GIT_SHA: the ride-along checks run, then host_runner_off before any fetch or deploy row', async () => {
    merge(MID, 12)
    merge(TARGET, 13)
    let prepared = 0
    const r = await d.startLoopDeploy(deps(fakeGh({ midPulls: [] }).exec, {
      hostRunnerOff: async () => true,
      reviewMergedCommit: async () => true,
      prepareCheckout: async () => { prepared++; return { ok: true as const, dir: CHECKOUT, hostDir: HOST_CHECKOUT } },
    }))
    expect(r).toMatchObject({ action: 'refused', code: 'host_runner_off' })
    expect(prepared).toBe(0)
    expect(getDb().prepare('SELECT COUNT(*) n FROM dev_ops_deploys').get()).toEqual({ n: 0 })
    // The target already running is still settled as already_live.
    expect(await d.startLoopDeploy(deps(fakeGh().exec, { liveSha: async () => TARGET, hostRunnerOff: async () => true }))).toMatchObject({ action: 'already_live' })
  })

  it('a refused loop-deploy helper maps to host_runner_off with the plain reason (no raw output)', async () => {
    merge(MID, 12)
    merge(TARGET, 13)
    setHostRunnerForTests(async () => ({ code: 125, stdout: '', stderr: OFF_STDERR }))
    const r = await d.startLoopDeploy(deps(fakeGh().exec, { reviewMergedCommit: async () => true }))
    expect(r).toMatchObject({ action: 'refused', code: 'host_runner_off' })
    const row = getDb().prepare('SELECT status, detail FROM dev_ops_deploys').get() as { status: string; detail: string }
    expect(row.status).toBe('failed')
    expect(row.detail).toBe('the host runner is off on this install, so the loop cannot start a deploy on the server')
  })

  it('sweep: src-info refused by the docker proxy → GIT_SHA is the live commit, the refusal is host_runner_off, shown in the tick', async () => {
    const { readLoopTick, __resetLoopTickForTests } = await import('./sweep.js')
    __resetLoopTickForTests()
    getDb().prepare("UPDATE settings SET value = '1' WHERE key = 'delivery_loop_enabled'").run()
    process.env.GIT_SHA = LIVE
    merge(MID, 12)
    merge(TARGET, 13)
    const ops: string[] = []
    setHostRunnerForTests(async (_i, args) => { ops.push(args[0]); return { code: 125, stdout: '', stderr: OFF_STDERR } })
    const gh = fakeGh()
    const r = await runDeliveryLoopSweep({ exec: gh.exec, skipCleanup: true, reviewMergedCommit: async () => true })
    expect(r.deploy).toMatchObject({ action: 'refused', code: 'host_runner_off' })
    // The live commit came from GIT_SHA: GitHub was asked to compare from it.
    expect(gh.calls.some(a => a.join(' ').includes(`compare/${LIVE}...${TARGET}`))).toBe(true)
    expect(ops).toEqual(['src-info'])
    const tick = readLoopTick()
    expect(tick?.deploy).toMatchObject({ action: 'refused', code: 'host_runner_off', target: TARGET })
    expect(tick?.deploy?.why).toContain('the host runner is off on this install, so the loop cannot start a deploy on the server')
    // obj 902638: and no host deploy watcher has checked in either.
    expect(tick?.deploy?.why).toContain('host deploy watcher has never checked in')
    const audit = getDb().prepare("SELECT code, detail FROM delivery_loop_audit WHERE action = 'deploy'").get() as { code: string; detail: string }
    expect(audit.code).toBe('host_runner_off')
    expect(audit.detail).not.toContain('docker')
  })

  it('sweep: neither src-info nor a valid GIT_SHA → live_unknown', async () => {
    getDb().prepare("UPDATE settings SET value = '1' WHERE key = 'delivery_loop_enabled'").run()
    process.env.GIT_SHA = 'not-a-sha'
    merge(TARGET)
    setHostRunnerForTests(async () => ({ code: 1, stdout: '', stderr: 'boom' }))
    const r = await runDeliveryLoopSweep({ exec: fakeGh().exec, skipCleanup: true })
    expect(r.deploy).toMatchObject({ action: 'refused', code: 'live_unknown' })
  })
})

describe('the host deploy watcher (obj 902638): deploys with the host runner off', () => {
  const DATA = () => process.env.CC_DEV_OPS_DATA_DIR!
  const OFF_STDERR = 'docker: Error response from daemon: The only exception is the Operation Kit Dev host runner, which is off on this install (set HOST_RUNNER="on" in client.conf).'
  const beat = (o: Partial<import('./host-watcher.js').WatcherHeartbeat> = {}) => ({
    present: true, fresh: true, at: new Date().toISOString(), enabled: true, head: LIVE, update_running: false, next_allowed_at: null, last: null, ...o,
  })
  afterEach(() => {
    fs.rmSync(path.join(DATA(), 'delivery-loop'), { recursive: true, force: true })
    fs.rmSync(path.join(DATA(), 'dev-ops'), { recursive: true, force: true })
  })

  it('a fresh heartbeat: no helper, one row, the fixed-schema request file and the loop request with the checkout', async () => {
    merge(MID, 12)
    merge(TARGET, 13)
    let hostCalls = 0
    setHostRunnerForTests(async () => { hostCalls++; return { code: 125, stdout: '', stderr: OFF_STDERR } })
    const now = Date.parse('2026-12-08T12:00:00.000Z')
    const r = await d.startLoopDeploy(deps(fakeGh().exec, { reviewMergedCommit: async () => true, hostRunnerOff: async () => true, watcher: () => beat(), now: () => now }))
    expect(r).toMatchObject({ action: 'started', via: 'host_watcher' })
    const id = (r as { deployId: number }).deployId
    expect(hostCalls).toBe(0)
    expect(JSON.parse(fs.readFileSync(W.watcherRequestPath(DATA()), 'utf8'))).toEqual({ v: 1, deploy_id: id, target_sha: TARGET, requested_at: '2026-12-08T12:00:00.000Z' })
    expect(JSON.parse(fs.readFileSync(d.requestFilePath(DATA(), id), 'utf8'))).toMatchObject({ target: TARGET, checkout: HOST_CHECKOUT })
    expect(getDb().prepare('SELECT bot_slug, status, step FROM dev_ops_deploys WHERE id = ?').get(id)).toEqual({ bot_slug: 'delivery-loop', status: 'started', step: 'requested' })
    // The host-status cross-check the watcher makes says exactly this deploy, this sha, merged by the loop.
    const { loopDeployFacts } = await import('../../routes/internal-delivery-loop.js')
    expect(loopDeployFacts(getDb(), id)).toEqual({ id, target_sha: TARGET, state: 'started', merged_by_loop: true })
    expect(loopDeployFacts(getDb(), id + 1)).toBeNull()
  })

  it('no / stale / switched-off watcher with the runner off → host_runner_off naming why, no row, no request', async () => {
    merge(TARGET)
    const cases: Array<[Partial<import('./host-watcher.js').WatcherHeartbeat>, RegExp]> = [
      [{ present: false, fresh: false }, /never checked in/],
      [{ fresh: false, at: '2026-12-08T10:00:00Z' }, /last checked in at 2026-12-08T10:00:00Z/],
      [{ enabled: false }, /LOOP_DEPLOY_WATCHER="off"/],
    ]
    for (const [o, re] of cases) {
      const r = await d.startLoopDeploy(deps(fakeGh().exec, { reviewMergedCommit: async () => true, hostRunnerOff: async () => true, watcher: () => beat(o) }))
      expect(r).toMatchObject({ action: 'refused', code: 'host_runner_off' })
      expect((r as { why: string }).why).toMatch(re)
    }
    expect(getDb().prepare('SELECT COUNT(*) n FROM dev_ops_deploys').get()).toEqual({ n: 0 })
    expect(fs.existsSync(W.watcherRequestPath(DATA()))).toBe(false)
  })

  it('an update.sh running, or the host rate limit, waits without a row', async () => {
    merge(TARGET)
    expect(await d.startLoopDeploy(deps(fakeGh().exec, { reviewMergedCommit: async () => true, hostRunnerOff: async () => true, watcher: () => beat({ update_running: true }) })))
      .toMatchObject({ action: 'wait', code: 'host_update_running' })
    const later = new Date(Date.now() + 5 * 60_000).toISOString()
    expect(await d.startLoopDeploy(deps(fakeGh().exec, { reviewMergedCommit: async () => true, hostRunnerOff: async () => true, watcher: () => beat({ next_allowed_at: later }) })))
      .toMatchObject({ action: 'wait', code: 'host_rate_limited' })
    expect(getDb().prepare('SELECT COUNT(*) n FROM dev_ops_deploys').get()).toEqual({ n: 0 })
  })

  it('a watcher refusal (result file, no runner file) settles retryable with plain words; the merges go back', async () => {
    merge(TARGET)
    const r = await d.startLoopDeploy(deps(fakeGh().exec, { reviewMergedCommit: async () => true, hostRunnerOff: async () => true, watcher: () => beat() }))
    const id = (r as { deployId: number }).deployId
    fs.mkdirSync(path.join(DATA(), 'delivery-loop', 'results'), { recursive: true })
    fs.writeFileSync(W.watcherResultPath(DATA(), id), JSON.stringify({ v: 1, deploy_id: id, status: 'failed', step: 'request', code: 'rate_limited', live_sha: LIVE, backup_dir: '', at: '2026-12-08T12:01:00Z', message: 'ghp_' + 'Z'.repeat(36) }))
    const settled = d.takeSettledLoopDeploys(getDb())
    expect(settled).toEqual([expect.objectContaining({ deployId: id, status: 'failed', step: 'request', retry: true })])
    const row = getDb().prepare('SELECT detail, to_sha FROM dev_ops_deploys WHERE id = ?').get(id) as { detail: string; to_sha: string }
    expect(row.detail).toBe('host deploy watcher: rate_limited: the host deploy watcher allows one deploy start per 10 minutes and 12 a day')
    expect(row.to_sha).toBe(LIVE)
    expect(getDb().prepare('SELECT COUNT(*) n FROM delivery_loop_merges WHERE deploy_id IS NULL').get()).toEqual({ n: 1 })
  })

  it('a refusal that will not clear by itself (bad checkout) settles as a guard refusal: preflight step, merges back', async () => {
    merge(TARGET)
    const r = await d.startLoopDeploy(deps(fakeGh().exec, { reviewMergedCommit: async () => true, hostRunnerOff: async () => true, watcher: () => beat() }))
    const id = (r as { deployId: number }).deployId
    fs.mkdirSync(path.join(DATA(), 'delivery-loop', 'results'), { recursive: true })
    fs.writeFileSync(W.watcherResultPath(DATA(), id), JSON.stringify({ v: 1, deploy_id: id, status: 'failed', step: 'request', code: 'bad_checkout', live_sha: LIVE, backup_dir: '', at: '2026-12-08T12:01:00Z' }))
    expect(d.takeSettledLoopDeploys(getDb())).toEqual([expect.objectContaining({ deployId: id, step: 'preflight', retry: true })])
  })

  it('a deploy the runner ran is settled from its own outcome file (backup, rollback), not the result', async () => {
    merge(TARGET)
    const r = await d.startLoopDeploy(deps(fakeGh().exec, { reviewMergedCommit: async () => true, hostRunnerOff: async () => true, watcher: () => beat() }))
    const id = (r as { deployId: number }).deployId
    fs.writeFileSync(path.join(DATA(), 'dev-ops', `deploy-${id}.json`), JSON.stringify({ id, state: 'rolled_back', step: 'post-checks', message: 'post-checks (boot-log) failed; rolled back', from_sha: LIVE, to_sha: LIVE, backup_dir: '/opt/operationkit/backups/pre-update-x', log_tail: '' }))
    fs.mkdirSync(path.join(DATA(), 'delivery-loop', 'results'), { recursive: true })
    fs.writeFileSync(W.watcherResultPath(DATA(), id), JSON.stringify({ v: 1, deploy_id: id, status: 'rolled_back', step: 'post-checks', code: 'rolled_back', live_sha: LIVE, backup_dir: '/opt/operationkit/backups/pre-update-x', at: '2026-12-08T12:30:00Z' }))
    const settled = d.takeSettledLoopDeploys(getDb())
    expect(settled).toEqual([expect.objectContaining({ deployId: id, status: 'rolled_back', retry: false })])
    expect(getDb().prepare('SELECT backup_dir FROM dev_ops_deploys WHERE id = ?').get(id)).toEqual({ backup_dir: '/opt/operationkit/backups/pre-update-x' })
  })

  it('a request the watcher never took is settled not_picked_up after 10 minutes and removed', async () => {
    merge(TARGET)
    const r = await d.startLoopDeploy(deps(fakeGh().exec, { reviewMergedCommit: async () => true, hostRunnerOff: async () => true, watcher: () => beat() }))
    const id = (r as { deployId: number }).deployId
    expect(W.settleWatcherDeploys(getDb(), DATA(), Date.now())).toEqual([])
    expect(W.settleWatcherDeploys(getDb(), DATA(), Date.now() + 11 * 60_000)).toEqual([id])
    expect(fs.existsSync(W.watcherRequestPath(DATA()))).toBe(false)
    expect(getDb().prepare('SELECT status, step FROM dev_ops_deploys WHERE id = ?').get(id)).toEqual({ status: 'failed', step: 'request' })
  })

  it('the live commit: src-info, else the watcher heartbeat, else GIT_SHA', () => {
    const log = () => {}
    expect(d.resolveLiveCommit({ ok: true, head: LIVE }, { GIT_SHA: TARGET }, log, MID)).toMatchObject({ sha: LIVE, source: 'src_info' })
    expect(d.resolveLiveCommit({ ok: false, host_runner_off: true }, { GIT_SHA: TARGET }, log, MID)).toEqual({ sha: MID, source: 'host_watcher', hostRunnerOff: true })
    expect(d.resolveLiveCommit({ ok: false, host_runner_off: true }, { GIT_SHA: TARGET }, log, 'nope')).toEqual({ sha: TARGET, source: 'git_sha', hostRunnerOff: true })
  })
})

describe('ride-along (obj 902739): admin Dev merges qualify; unaccounted commits get ONE Needs-you decision', () => {
  const ADMIN = 7701
  const MEMBER = 7702
  const PR_HEAD = 'e'.repeat(40)
  const pulls = [{ number: 77, merged_at: '2026-12-09T00:00:00Z', merge_commit_sha: MID, head: { sha: PR_HEAD }, base: { ref: 'main' } }]
  const green = [{ name: 'gate', status: 'COMPLETED', conclusion: 'SUCCESS' }]
  const red = [{ name: 'gate', status: 'COMPLETED', conclusion: 'FAILURE' }]
  /** fakeGh + `gh pr view 77 … statusCheckRollup`. */
  function gh(rollup: unknown[] = green) {
    const base = fakeGh({ midPulls: pulls })
    const exec = async (f: string, args: string[]) => {
      if (args[0] === 'pr' && args[1] === 'view') return JSON.stringify({ state: 'MERGED', statusCheckRollup: rollup })
      return base.exec(f, args)
    }
    return { exec }
  }
  const devMergeAudit = (userId: number, code = 'merged', action = 'merge') =>
    getDb().prepare("INSERT INTO dev_ops_audit (bot_slug, user_id, username, action, target, outcome, code) VALUES ('operation-kit-dev', ?, 'x', ?, ?, 'done', ?)").run(userId, action, `${REPO}#77`, code)
  beforeAll(() => {
    getDb().prepare(`INSERT OR IGNORE INTO users (id, username, password_hash, role) VALUES (?, 'loop-admin', 'x', 'admin')`).run(ADMIN)
    getDb().prepare(`INSERT OR IGNORE INTO users (id, username, password_hash, role) VALUES (?, 'loop-member', 'x', 'member')`).run(MEMBER)
  })
  afterEach(() => {
    for (const t of ['dev_ops_audit', 'delivery_loop_ride_along_holds']) getDb().prepare(`DELETE FROM ${t}`).run()
    getDb().prepare("DELETE FROM decisions WHERE objective_id IN (SELECT id FROM objectives WHERE origin = 'delivery-loop')").run()
    getDb().prepare("DELETE FROM objectives WHERE origin = 'delivery-loop'").run()
  })
  const started = () => { const argv: string[][] = []; setHostRunnerForTests(async (_i, a) => { argv.push(a); return { code: 0, stdout: '', stderr: '' } }); return argv }

  it('a PR Operation Kit Dev merged for an admin, with every check green, rides along', async () => {
    merge(TARGET)
    devMergeAudit(ADMIN)
    const argv = started()
    expect((await d.startLoopDeploy(deps(gh().exec))).action).toBe('started')
    expect(argv).toHaveLength(1)
  })
  it.each([
    ['a red check on that head', () => devMergeAudit(ADMIN), red],
    ['no checks at all', () => devMergeAudit(ADMIN), []],
    ['a merge asked for by a non-admin', () => devMergeAudit(MEMBER), green],
    ['a Dev merge that did not happen (already merged by someone else)', () => devMergeAudit(ADMIN, 'already_merged'), green],
    ['a refused Dev merge', () => devMergeAudit(ADMIN, 'ci_failed'), green],
  ])('not qualified: %s', async (_n, seed, rollup) => {
    merge(TARGET)
    seed()
    expect(await d.devAdminMergeQualifies(getDb(), gh(rollup).exec, REPO, 77)).toBe(false)
    expect(await d.startLoopDeploy(deps(gh(rollup).exec))).toMatchObject({ action: 'refused', code: 'ride_along' })
  })
  it('merge_on_green and repo_merge count the same as an inline merge', async () => {
    for (const action of ['merge_on_green', 'repo_merge']) {
      getDb().prepare('DELETE FROM dev_ops_audit').run()
      devMergeAudit(ADMIN, 'merged', action)
      expect(await d.devAdminMergeQualifies(getDb(), gh().exec, REPO, 77), action).toBe(true)
    }
  })

  it('unaccounted commits: ONE decision (a held card that the stale sweep keeps), then quiet waits; Deploy anyway lets them ride; Hold keeps waiting', async () => {
    merge(TARGET)
    const { staleReasonForCard } = await import('../decision-queue.js')
    const { recordChoice } = await import('../decisions.js')
    const argv = started()
    const run = () => d.startLoopDeploy(deps(fakeGh({ midPulls: [] }).exec, { rideAlongDecisions: true }))

    const first = await run()
    expect(first).toMatchObject({ action: 'held', code: 'ride_along_asked' })
    const decisionId = (first as { decisionId: number }).decisionId
    const dec = getDb().prepare('SELECT objective_id, state, question, options, workspace FROM decisions WHERE id = ?').get(decisionId) as { objective_id: number; state: string; question: string; options: string; workspace: string }
    expect(dec.state).toBe('open')
    expect(dec.question).toMatch(/Deploy these 1 commit/)
    expect(JSON.parse(dec.options).map((o: { key: string; label: string }) => `${o.key}:${o.label}`)).toEqual(['A:Deploy anyway', 'B:Hold'])
    const card = getDb().prepare('SELECT status, job_disposition, origin FROM objectives WHERE id = ?').get(dec.objective_id)
    expect(card).toEqual({ status: 'done', job_disposition: 'needs_review', origin: 'delivery-loop' })
    expect(staleReasonForCard(getDb(), dec.objective_id)).toBeNull()

    // Next passes: the same set waits on the same decision; no second decision.
    expect(await run()).toMatchObject({ action: 'held', code: 'ride_along_open', decisionId })
    expect(await run()).toMatchObject({ action: 'held', code: 'ride_along_open', decisionId })
    expect(getDb().prepare("SELECT COUNT(*) AS n FROM decisions WHERE objective_id IN (SELECT id FROM objectives WHERE origin = 'delivery-loop')").get()).toEqual({ n: 1 })
    expect(argv).toHaveLength(0)

    // Hold → keeps waiting, still no new decision.
    recordChoice(getDb(), decisionId, { choice: 'B', by: 'operator' })
    const held = await run()
    expect(held).toMatchObject({ action: 'held', code: 'ride_along_held' })
    expect(argv).toHaveLength(0)
  })

  it('Deploy anyway (option A) lets exactly those commits ride along; the host still gets the full allowed line', async () => {
    merge(TARGET)
    const { recordChoice } = await import('../decisions.js')
    const argv = started()
    const run = () => d.startLoopDeploy(deps(fakeGh({ midPulls: [] }).exec, { rideAlongDecisions: true }))
    const first = await run() as { decisionId: number }
    recordChoice(getDb(), first.decisionId, { choice: 'A', by: 'operator' })
    const r = await run()
    expect(r.action).toBe('started')
    expect(argv).toHaveLength(1)
    const id = (r as { deployId: number }).deployId
    const req = JSON.parse(fs.readFileSync(d.requestFilePath(process.env.CC_DEV_OPS_DATA_DIR!, id), 'utf8'))
    expect(req.allowed).toEqual([TARGET, MID])
  })

  it('a withdrawn decision is asked again; a NEW unaccounted commit gets a new decision', async () => {
    const S = await import('./ride-along-hold.js')
    const settings = readDeliveryLoopSettings(getDb())
    const a = S.raiseRideAlongDecision(getDb(), settings, LIVE, TARGET, [MID])
    expect(a.ok).toBe(true)
    expect(S.rideAlongHoldState(getDb(), REPO, [MID]).state).toBe('open')
    expect(S.rideAlongHoldState(getDb(), REPO, [MID, '1'.repeat(40)])).toMatchObject({ state: 'none' })
    getDb().prepare("UPDATE decisions SET state = 'withdrawn' WHERE id = ?").run((a as { decisionId: number }).decisionId)
    expect(S.rideAlongHoldState(getDb(), REPO, [MID])).toMatchObject({ state: 'none', remaining: [MID] })
  })

  it('without rideAlongDecisions the old refusal stands (other callers unchanged)', async () => {
    merge(TARGET)
    expect(await d.startLoopDeploy(deps(fakeGh({ midPulls: [] }).exec))).toMatchObject({ action: 'refused', code: 'ride_along' })
  })
})
