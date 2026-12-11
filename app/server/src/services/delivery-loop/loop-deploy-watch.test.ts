/**
 * obj 902638 — install/loop-deploy-watch.sh (the delivery loop's host deploy
 * watcher), run under bash with git / docker / sudo stubbed, the repo's real
 * install/lib.sh, and a FAKE host-runner.sh in place of the real one (the real
 * runner's `loop-deploy` steps are covered by dev-ops/host-runner-loop.test.ts):
 *
 *  - a valid request: the runner gets exactly `loop-deploy <src> <conf> <id>
 *    https://<DOMAIN>/api/health <data> <bare> <sha> <checkout>` with no log tail,
 *    the request file is gone, the result + heartbeat are written;
 *  - schema validation: an extra key, a short / upper-case / option-carrying sha,
 *    a string id, an old request, a symlinked or oversize request → refused
 *    before the runner;
 *  - the app's cross-check: loop switched off, a deploy id that is not a started
 *    loop deploy of that sha, a target the loop did not merge → refused;
 *  - LOOP_DEPLOY_WATCHER="off", the rate limit, a bad checkout path → refused;
 *  - the shared deploy lock held by a concurrent update.sh → the runner's lock
 *    refusal is reported as lock_busy / update_running (retryable);
 *  - no secret in any result, heartbeat or watcher log line;
 *  - lib.sh: ok_deploy_lock refuses while another holder (update.sh, a deploy)
 *    has the lock; loop_deploy_watch_ensure writes the three units idempotently
 *    and removes them when LOOP_DEPLOY_WATCHER="off".
 *
 * Needs bash + jq + flock + GNU date/dd; skipped where missing.
 */
import { describe, it, expect, afterEach } from 'vitest'
import { spawn, spawnSync, type ChildProcess } from 'child_process'
import fs from 'fs'
import os from 'os'
import path from 'path'

const REPO = path.resolve(__dirname, '../../../../..')
const WATCH = path.join(REPO, 'install/loop-deploy-watch.sh')
const LIB = path.join(REPO, 'install/lib.sh')
const PATHS = `${process.env.HOME}/bin:/usr/local/bin:/usr/bin:/bin`
const has = (bin: string) => spawnSync('bash', ['-c', `command -v ${bin}`], { env: { PATH: PATHS } }).status === 0
function tmpExecOk(): boolean {
  try {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-exec-probe-'))
    const f = path.join(d, 'x')
    fs.writeFileSync(f, '#!/bin/sh\nexit 0\n', { mode: 0o755 })
    const ok = spawnSync(f).status === 0
    fs.rmSync(d, { recursive: true, force: true })
    return ok
  } catch { return false }
}
const READY = has('jq') && has('flock') && has('dd') && spawnSync('date', ['-u', '-d', '2026-12-08T12:00:00Z', '+%s']).status === 0 && tmpExecOk()

const TARGET = 'c'.repeat(40)
const LIVE = 'a'.repeat(40)
const SECRET = 'ghp_' + 'S3cr3tT0k3nV4lu3'.repeat(3)

let T = ''
let SRC = ''
let CONF = ''
let OPT = ''
let DATA = ''
let BIN = ''
let BARE = ''
let CHECKOUT = ''
let other: ChildProcess | null = null

function w(file: string, body: string, mode = 0o644) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, body, { mode })
}
const read = (f: string) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : '')

interface Opts {
  conf?: string
  hostStatus?: Record<string, unknown>
  /** What the fake runner writes to deploy-<id>.json. */
  runnerOut?: Record<string, unknown> | null
  checkout?: string
}

function setup(o: Opts = {}) {
  T = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-loop-watch-'))
  SRC = path.join(T, 'src'); OPT = path.join(T, 'opt'); BIN = path.join(T, 'bin')
  DATA = path.join(OPT, 'state/data'); BARE = path.join(T, 'private.git'); CHECKOUT = path.join(T, 'checkout')
  CONF = path.join(SRC, 'client.conf')
  fs.mkdirSync(BARE, { recursive: true }); fs.mkdirSync(path.join(CHECKOUT, '.git'), { recursive: true })
  w(path.join(SRC, 'install/lib.sh'), fs.readFileSync(LIB, 'utf8'))
  w(path.join(SRC, 'install/loop-deploy-watch.sh'), fs.readFileSync(WATCH, 'utf8'), 0o755)
  w(CONF, `CLIENT_NAME="Test"\nCLIENT_SLUG="test-co"\nDOMAIN="ai.example.test"\nZONE="example.test"\nINSTALL_DIR="${OPT}"\nLOOP_DEPLOY_BARE_STORE="${BARE}"\n${o.conf ?? ''}`)
  w(path.join(OPT, 'install.env'), 'OK_LOCAL_ONLY=0\nCOMPOSE_PROFILES=tunnel\n')
  const hs = { ok: true, loop_enabled: true, dev_ops_enabled: true, fk: {}, deploy: { id: 7, target_sha: TARGET, state: 'started', merged_by_loop: true }, dev_deploy: { id: 7, state: 'started', by_admin: true }, ...o.hostStatus }
  w(path.join(T, 'hs.json'), JSON.stringify(hs))
  const out = o.runnerOut === undefined
    ? { id: 7, state: 'deployed', step: 'done', message: `deployed ${TARGET}; ${SECRET}`, from_sha: LIVE, to_sha: TARGET, backup_dir: `${OPT}/backups/pre-update-20261208T120000Z`, log_tail: `token=${SECRET}` }
    : o.runnerOut
  w(path.join(T, 'runner-out.json'), out ? JSON.stringify(out) : '')
  // The fake host runner: records its argv + the log-tail switch, writes the outcome file.
  w(path.join(SRC, 'app/server/src/services/dev-ops/host-runner.sh'), `#!/usr/bin/env bash
case "$1" in
  src-info) printf '{"ok":true,"code":"ok","head":"${LIVE}","origin_repo":"acme/public","origin_main":"","update_running":false}\\n'; exit 0 ;;
  deploy|loop-deploy)
    printf '%s\\n' "$*" >> "${T}/runner.args"
    echo "NO_LOG_TAIL=\${OK_DEVOPS_NO_LOG_TAIL:-}" >> "${T}/runner.env"
    if [ -s "${T}/runner-out.json" ]; then install -d "$6/dev-ops"; cp "${T}/runner-out.json" "$6/dev-ops/deploy-$4.json"; fi
    exit 0 ;;
esac
exit 2
`, 0o755)
  w(path.join(BIN, 'docker'), `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "${T}/docker.args"
[ "$1" = exec ] && cat "${T}/hs.json"
exit 0
`, 0o755)
  w(path.join(BIN, 'git'), `#!/usr/bin/env bash
case " $* " in *" rev-parse HEAD "*) echo ${LIVE} ;; esac
exit 0
`, 0o755)
  w(path.join(BIN, 'sudo'), '#!/usr/bin/env bash\nwhile [ $# -gt 0 ]; do case "$1" in -u) shift 2 ;; -H) shift ;; *) break ;; esac; done\nexec "$@"\n', 0o755)
}

function request(body: unknown, raw?: string) {
  w(path.join(DATA, 'delivery-loop/deploy-request.json'), raw ?? JSON.stringify(body))
}
const valid = (o: Record<string, unknown> = {}) => ({ v: 1, deploy_id: 7, target_sha: TARGET, requested_at: new Date().toISOString(), ...o })
const validDev = (o: Record<string, unknown> = {}) => ({ v: 1, kind: 'dev_deploy', deploy_id: 7, requested_at: new Date().toISOString(), ...o })
function loopRequest(checkout = CHECKOUT) {
  w(path.join(DATA, 'dev-ops/loop-deploy-7.request.json'), JSON.stringify({ allowed: [TARGET], fk_known: '', target: TARGET, checkout }))
}

function run(cmd = 'run', env: Record<string, string> = {}) {
  const r = spawnSync('bash', [path.join(SRC, 'install/loop-deploy-watch.sh'), cmd, '--config', CONF], {
    encoding: 'utf8', timeout: 60_000, env: { PATH: `${BIN}:${PATHS}`, HOME: T, TMPDIR: T, OK_LOOP_DEPLOY_MIN_GAP_S: '600', ...env },
  })
  return { code: r.status, stdout: r.stdout, stderr: r.stderr }
}
const result = (id = 7) => JSON.parse(read(path.join(DATA, `delivery-loop/results/${id}.json`)) || 'null') as Record<string, unknown> | null
const heartbeat = () => JSON.parse(read(path.join(DATA, 'delivery-loop/host.json')) || 'null') as Record<string, unknown> | null
const runnerArgs = () => read(path.join(T, 'runner.args'))

afterEach(() => {
  if (other) { try { process.kill(-other.pid!, 'SIGKILL') } catch { /* gone */ } other = null }
  if (T) fs.rmSync(T, { recursive: true, force: true })
})

describe.skipIf(!READY)('install/loop-deploy-watch.sh', () => {
  it('a valid request: the loop deploy runs with the exact argv and no log tail; result + heartbeat written; request gone', () => {
    setup(); loopRequest(); request(valid())
    expect(run().code).toBe(0)
    expect(runnerArgs().trim()).toBe(`loop-deploy ${SRC} ${CONF} 7 https://ai.example.test/api/health ${DATA} ${BARE} ${TARGET} ${CHECKOUT}`)
    expect(read(path.join(T, 'runner.env')).trim()).toBe('NO_LOG_TAIL=1')
    expect(fs.existsSync(path.join(DATA, 'delivery-loop/deploy-request.json'))).toBe(false)
    expect(result()).toEqual({ v: 1, deploy_id: 7, status: 'deployed', step: 'done', code: 'deployed', live_sha: LIVE, backup_dir: `${OPT}/backups/pre-update-20261208T120000Z`, at: expect.any(String) })
    expect(heartbeat()).toMatchObject({ v: 1, enabled: true, head: LIVE, update_running: false, last: { deploy_id: 7, status: 'deployed', code: 'deployed' } })
    // the app cross-check asked about exactly this deploy id
    expect(read(path.join(T, 'docker.args'))).toContain('GET /api/internal/delivery-loop/host-status?deploy_id=7')
  })

  it('no request: only the heartbeat, nothing runs', () => {
    setup()
    expect(run().code).toBe(0)
    expect(runnerArgs()).toBe('')
    expect(heartbeat()).toMatchObject({ v: 1, enabled: true, head: LIVE, last: null })
  })

  const badBodies: Array<[string, string, string | null]> = [
    ['an extra key', JSON.stringify(valid({ checkout: '/etc' })), 'bad_request'],
    ['a short sha', JSON.stringify(valid({ target_sha: 'c'.repeat(39) })), 'bad_request'],
    ['an upper-case sha', JSON.stringify(valid({ target_sha: TARGET.toUpperCase() })), 'bad_request'],
    ['an option in the sha', JSON.stringify(valid({ target_sha: `${TARGET} --force` })), 'bad_request'],
    ['a branch name', JSON.stringify(valid({ target_sha: 'main' })), 'bad_request'],
    ['v 2', JSON.stringify(valid({ v: 2 })), 'bad_request'],
    ['a request from two hours ago', JSON.stringify(valid({ requested_at: new Date(Date.now() - 2 * 3600_000).toISOString() })), 'stale_request'],
    ['a string id', JSON.stringify(valid({ deploy_id: '7' })), null],
    ['not JSON', 'deploy 7 please', null],
    ['over 4 KB', JSON.stringify(valid({ pad: 'x'.repeat(5000) })), null],
  ]
  it.each(badBodies)('refuses %s before the runner', (_n, raw, code) => {
    setup(); loopRequest(); request(null, raw)
    expect(run().code).toBe(0)
    expect(runnerArgs()).toBe('')
    expect(fs.existsSync(path.join(DATA, 'delivery-loop/deploy-request.json'))).toBe(false)
    if (code) expect(result()).toMatchObject({ status: 'failed', step: 'request', code })
    else expect(result()).toBeNull()
  })

  it('a symlinked request is never followed', () => {
    setup(); loopRequest()
    w(path.join(T, 'elsewhere.json'), JSON.stringify(valid()))
    fs.mkdirSync(path.join(DATA, 'delivery-loop'), { recursive: true })
    fs.symlinkSync(path.join(T, 'elsewhere.json'), path.join(DATA, 'delivery-loop/deploy-request.json'))
    run()
    expect(runnerArgs()).toBe('')
    expect(fs.existsSync(path.join(T, 'elsewhere.json'))).toBe(true)
    expect(fs.existsSync(path.join(DATA, 'delivery-loop/deploy-request.json'))).toBe(false)
  })

  it.each([
    ['the loop switched off in the app', { loop_enabled: false }, 'loop_off'],
    ['another target for that deploy id', { deploy: { id: 7, target_sha: 'd'.repeat(40), state: 'started', merged_by_loop: true } }, 'not_loop_deploy'],
    ['a target the loop did not merge', { deploy: { id: 7, target_sha: TARGET, state: 'started', merged_by_loop: false } }, 'not_loop_deploy'],
    ['a deploy that already finished', { deploy: { id: 7, target_sha: TARGET, state: 'deployed', merged_by_loop: true } }, 'not_loop_deploy'],
    ['no such loop deploy', { deploy: null }, 'not_loop_deploy'],
    ['the app not answering', { ok: false }, 'app_unreachable'],
  ])('the app cross-check: %s → refused', (_n, hostStatus, code) => {
    setup({ hostStatus }); loopRequest(); request(valid())
    run()
    expect(runnerArgs()).toBe('')
    expect(result()).toMatchObject({ status: 'failed', step: 'request', code })
  })

  it('LOOP_DEPLOY_WATCHER="off" in client.conf → refused, heartbeat says off', () => {
    setup({ conf: 'LOOP_DEPLOY_WATCHER="off"\n' }); loopRequest(); request(valid())
    run()
    expect(runnerArgs()).toBe('')
    expect(result()).toMatchObject({ code: 'watcher_off' })
    expect(heartbeat()).toMatchObject({ enabled: false })
  })

  it('rate limited: a second start inside the gap is refused; the heartbeat says when the next may start', () => {
    setup(); loopRequest(); request(valid())
    run()
    expect(result()).toMatchObject({ code: 'deployed' })
    fs.rmSync(path.join(DATA, 'dev-ops/deploy-7.json'))
    request(valid())
    run()
    expect(result()).toMatchObject({ status: 'failed', code: 'rate_limited' })
    expect(runnerArgs().trim().split('\n')).toHaveLength(1)
    expect(Date.parse(String(heartbeat()!.next_allowed_at))).toBeGreaterThan(Date.now() + 8 * 60_000)
  })

  it('a bad checkout path in the loop request → refused', () => {
    for (const bad of ['relative/path', `${T}/../etc`, `${T}/nope`, '/tmp']) {
      setup(); loopRequest(bad); request(valid())
      run()
      expect(runnerArgs(), bad).toBe('')
      expect(result(), bad).toMatchObject({ code: 'bad_checkout' })
      fs.rmSync(T, { recursive: true, force: true })
    }
    T = ''
  })

  it('the runner refused at the shared lock (a concurrent update.sh) → retryable lock codes, nothing deployed', () => {
    setup({ runnerOut: { id: 7, state: 'failed', step: 'lock', message: 'an update.sh is already running on this server (a manual or other deploy); nothing was changed' } })
    loopRequest(); request(valid())
    run()
    expect(result()).toMatchObject({ status: 'failed', step: 'lock', code: 'update_running' })
    fs.rmSync(T, { recursive: true, force: true })
    setup({ runnerOut: { id: 7, state: 'failed', step: 'lock', message: 'another deploy is already running on this server' } })
    loopRequest(); request(valid())
    run()
    expect(result()).toMatchObject({ status: 'failed', step: 'lock', code: 'lock_busy' })
  })

  it('a preflight refusal keeps its code; a runner with no outcome is runner_failed', () => {
    setup({ runnerOut: { id: 7, state: 'failed', step: 'preflight', message: `refused before any change (not_on_main): ${TARGET} is not on main` } })
    loopRequest(); request(valid())
    run()
    expect(result()).toMatchObject({ status: 'failed', step: 'preflight', code: 'not_on_main' })
    fs.rmSync(T, { recursive: true, force: true })
    setup({ runnerOut: null }); loopRequest(); request(valid())
    run()
    expect(result()).toMatchObject({ status: 'failed', step: 'spawn', code: 'runner_failed' })
  })

  it('no secret in the result, the heartbeat or the watcher log', () => {
    setup({ hostStatus: { note: SECRET } }); loopRequest(); request(valid())
    run()
    const all = read(path.join(DATA, 'delivery-loop/results/7.json')) + read(path.join(DATA, 'delivery-loop/host.json')) + read(path.join(OPT, 'loop-deploy/watch.log'))
    expect(all).toContain('deployed')
    expect(all).not.toContain(SECRET)
    expect(all).not.toMatch(/token|log_tail|message/i)
  })

  it('obj 902740 dev_deploy: runs host-runner.sh deploy even when loop_enabled is false and without a bare store or loop request', () => {
    setup({ hostStatus: { loop_enabled: false, deploy: null } })
    fs.rmSync(BARE, { recursive: true, force: true }) // no bare store needed for dev_deploy
    request(validDev())
    expect(run().code).toBe(0)
    expect(runnerArgs().trim()).toBe(`deploy ${SRC} ${CONF} 7 https://ai.example.test/api/health ${DATA}`)
    expect(read(path.join(T, 'runner.env')).trim()).toBe('NO_LOG_TAIL=1')
    expect(fs.existsSync(path.join(DATA, 'delivery-loop/deploy-request.json'))).toBe(false)
    expect(result()).toEqual({ v: 1, deploy_id: 7, status: 'deployed', step: 'done', code: 'deployed', live_sha: LIVE, backup_dir: `${OPT}/backups/pre-update-20261208T120000Z`, at: expect.any(String) })
    expect(heartbeat()).toMatchObject({ v: 1, enabled: true, head: LIVE, origin_repo: 'acme/public', update_running: false, last: { deploy_id: 7, status: 'deployed', code: 'deployed' } })
  })

  it.each([
    ['Dev operator tools switched off', { dev_ops_enabled: false }, 'dev_ops_off'],
    ['no such Dev deploy', { dev_deploy: null }, 'not_dev_deploy'],
    ['not filed by an admin', { dev_deploy: { id: 7, state: 'started', by_admin: false } }, 'not_dev_deploy'],
    ['already finished', { dev_deploy: { id: 7, state: 'deployed', by_admin: true } }, 'not_dev_deploy'],
    ['different deploy id', { dev_deploy: { id: 9, state: 'started', by_admin: true } }, 'not_dev_deploy'],
    ['app unreachable', { ok: false }, 'app_unreachable'],
  ])('obj 902740 dev_deploy cross-check: %s → refused', (_n, hostStatus, code) => {
    setup({ hostStatus }); request(validDev())
    run()
    expect(runnerArgs()).toBe('')
    expect(result()).toMatchObject({ status: 'failed', step: 'request', code })
  })

  it('obj 902740 dev_deploy: end-to-end with the REAL host-runner.sh runs update.sh --config, verify.sh and public health', () => {
    setup({ hostStatus: { loop_enabled: false, deploy: null } })
    // Swap in the REAL host-runner.sh + stubbed update.sh / verify.sh / curl / git.
    const realRunner = fs.readFileSync(path.join(REPO, 'app/server/src/services/dev-ops/host-runner.sh'), 'utf8')
    w(path.join(SRC, 'app/server/src/services/dev-ops/host-runner.sh'), realRunner, 0o755)
    const NEXT = 'b'.repeat(40)
    w(path.join(T, 'head'), `${LIVE}\n`)
    w(path.join(SRC, 'install/update.sh'), `#!/usr/bin/env bash
echo "$@" >> "${T}/update.args"
echo "LOCK_HELD=\${OK_DEPLOY_LOCK_HELD:-}" >> "${T}/update.env"
b="${OPT}/backups/pre-update-$(date -u +%Y%m%dT%H%M%SZ)"; mkdir -p "$b"; touch "$b/command-center.db" "$b/data.tar.gz"
echo "${NEXT}" > "${T}/head"
exit 0
`, 0o755)
    w(path.join(SRC, 'install/verify.sh'), `#!/usr/bin/env bash\necho "$@" >> "${T}/verify.args"\nexit 0\n`, 0o755)
    w(path.join(BIN, 'git'), `#!/usr/bin/env bash
for a in "$@"; do
  case "$a" in
    rev-parse) cat "${T}/head"; exit 0 ;;
    remote) echo 'https://github.com/acme/public.git'; exit 0 ;;
  esac
done
exit 0
`, 0o755)
    w(path.join(BIN, 'curl'), `#!/usr/bin/env bash
url="\${@: -1}"
case "$url" in
  http://127.0.0.1:3002/api/health) exit 0 ;;
  https://ai.example.test/api/health) printf 200; exit 0 ;;
esac
exit 0
`, 0o755)
    request(validDev())
    expect(run('run', { OK_DEVOPS_PAUSE: '0' }).code).toBe(0)
    expect(read(path.join(T, 'update.args')).trim()).toBe(`--config ${CONF}`)
    expect(read(path.join(T, 'update.env')).trim()).toBe('LOCK_HELD=1')
    expect(read(path.join(T, 'verify.args')).trim()).toBe(`--config ${CONF}`)
    const statusFile = JSON.parse(read(path.join(DATA, 'dev-ops/deploy-7.json'))) as Record<string, unknown>
    expect(statusFile).toMatchObject({ id: 7, state: 'deployed', step: 'done', from_sha: LIVE, to_sha: NEXT })
    expect(result()).toMatchObject({ v: 1, deploy_id: 7, status: 'deployed', step: 'done', code: 'deployed', live_sha: NEXT })
    expect(heartbeat()).toMatchObject({ head: NEXT, origin_repo: 'acme/public', last: { deploy_id: 7, status: 'deployed', code: 'deployed' } })
  })
})

describe.skipIf(!READY)('install/loop-deploy-watch.sh: disk check (obj 902830)', () => {
  /** A df that reports the used % in ${T}/pct (the cleanup stub lowers it to ${T}/pct-after). */
  function diskStubs(pct: number, after: number | null) {
    w(path.join(T, 'pct'), String(pct))
    w(path.join(BIN, 'df'), `#!/usr/bin/env bash\nprintf 'Filesystem 1024-blocks Used Available Capacity Mounted\\n/dev/x 100 50 50 %s%% /\\n' "$(cat "${T}/pct")"\n`, 0o755)
    w(path.join(SRC, 'install/disk-cleanup.sh'), `#!/usr/bin/env bash
echo "$*" >> "${T}/cleanup.args"
${after == null ? '' : `echo ${after} > "${T}/pct"`}
exit 0
`, 0o755)
  }

  it('heartbeat carries disk_used_pct and the last cleanup summary (numbers only)', () => {
    setup(); diskStubs(42, null)
    w(path.join(DATA, 'delivery-loop/disk-cleanup.json'), JSON.stringify({ v: 1, at: '2026-12-10T18:00:00Z', reason: 'timer', before_pct: 91, after_pct: 57, removed: 12, dry_run: false, extra: 'x' }))
    expect(run('beat').code).toBe(0)
    expect(heartbeat()).toMatchObject({ disk_used_pct: 42, disk_cleanup: { at: '2026-12-10T18:00:00Z', reason: 'timer', before_pct: 91, after_pct: 57, removed: 12 } })
    expect(JSON.stringify(heartbeat())).not.toContain('extra')
  })

  it('over 85%: the cleanup runs first, then the deploy; after it, the post-deploy cleanup', () => {
    setup(); diskStubs(90, 60); loopRequest(); request(valid())
    expect(run().code).toBe(0)
    expect(read(path.join(T, 'cleanup.args'))).toMatch(/run --config \S+ --reason preflight\n.*--reason post-deploy/)
    expect(runnerArgs()).toContain('loop-deploy')
    expect(result()).toMatchObject({ status: 'deployed' })
  })

  it('still at 95% or more after the cleanup: refused disk_full, nothing runs', () => {
    setup(); diskStubs(97, 96); loopRequest(); request(valid())
    expect(run().code).toBe(0)
    expect(read(path.join(T, 'cleanup.args'))).toContain('--reason preflight')
    expect(runnerArgs()).toBe('')
    expect(result()).toMatchObject({ status: 'failed', step: 'request', code: 'disk_full' })
  })

  it('under 85%: no preflight cleanup, only the post-deploy one', () => {
    setup(); diskStubs(50, null); loopRequest(); request(valid())
    expect(run().code).toBe(0)
    expect(read(path.join(T, 'cleanup.args')).trim().split('\n')).toEqual([expect.stringContaining('--reason post-deploy')])
  })

  it('install.sh installs the hourly cleanup too', () => {
    expect(fs.readFileSync(path.join(REPO, 'install.sh'), 'utf8')).toMatch(/^disk_cleanup_ensure "\$CONFIG"$/m)
  })
})

describe.skipIf(!READY)('install/lib.sh: the shared deploy lock', () => {
  const lockScript = (f: string) => `source "${LIB}"; set +e; OK_DIR=${T}; OK_DEPLOY_LOCK_FILE=${f}; ok_deploy_lock 8 && echo GOT`

  it('a person\'s update.sh (or the watcher\'s deploy) holding the lock → the other refuses; OK_DEPLOY_LOCK_HELD skips it', async () => {
    T = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-deploy-lock-'))
    const f = path.join(T, 'dev-ops/deploy.lock')
    fs.mkdirSync(path.dirname(f), { recursive: true })
    const free = spawnSync('bash', ['-c', lockScript(f)], { encoding: 'utf8', env: { PATH: PATHS } })
    expect(free.stdout).toContain('GOT')
    other = spawn('flock', [f, 'sleep', '30'], { detached: true, stdio: 'ignore' })
    for (let i = 0; i < 50 && spawnSync('flock', ['-n', f, 'true']).status === 0; i++) await new Promise(r => setTimeout(r, 50))
    const busy = spawnSync('bash', ['-c', lockScript(f)], { encoding: 'utf8', env: { PATH: PATHS } })
    expect(busy.status).not.toBe(0)
    expect(busy.stdout).not.toContain('GOT')
    expect(busy.stderr).toMatch(/another deploy or update is running on this server/)
    const held = spawnSync('bash', ['-c', lockScript(f)], { encoding: 'utf8', env: { PATH: PATHS, OK_DEPLOY_LOCK_HELD: '1' } })
    expect(held.stdout).toContain('GOT')
  })

  it('update.sh takes the lock (outside --dry-run) and keeps it from install.sh\'s children; host-runner passes OK_DEPLOY_LOCK_HELD', () => {
    const upd = fs.readFileSync(path.join(REPO, 'install/update.sh'), 'utf8')
    expect(upd).toMatch(/\[ "\$DRY_RUN" -eq 1 \] \|\| ok_deploy_lock 8/)
    expect(upd).toMatch(/install\.sh" .* 8>&-; then/)
    const runner = fs.readFileSync(path.join(REPO, 'app/server/src/services/dev-ops/host-runner.sh'), 'utf8')
    expect(runner).toContain('exec 9>"$LOG_DIR/deploy.lock"')
    // the same file: $OK_DIR/dev-ops/deploy.lock
    expect(fs.readFileSync(LIB, 'utf8')).toContain('${OK_DEPLOY_LOCK_FILE:-$OK_DIR/dev-ops/deploy.lock}')
    expect(runner).toMatch(/LOG_DIR=\$OK_DIR\/dev-ops/)
  })
})

describe.skipIf(!READY)('install/lib.sh: loop_deploy_watch_ensure', () => {
  function ensure(conf: string) {
    const units = path.join(T, 'systemd')
    fs.mkdirSync(units, { recursive: true })
    w(path.join(T, 'client.conf'), `INSTALL_DIR="${T}/opt"\n${conf}`)
    w(path.join(T, 'bin/systemctl'), `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >> "${T}/systemctl.args"\nexit 0\n`, 0o755)
    const r = spawnSync('bash', ['-c', `source "${LIB}"; conf_load "${T}/client.conf"; ok_paths; loop_deploy_watch_ensure "${T}/client.conf"`], {
      encoding: 'utf8', env: { PATH: `${T}/bin:${PATHS}`, OK_SYSTEMD_DIR: units, OK_SYSTEMCTL: `${T}/bin/systemctl`, HOME: T, TMPDIR: T },
    })
    return { ...r, units }
  }

  it('writes the three units, enables + checks path and timer; a second run changes nothing', () => {
    T = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-watch-units-'))
    const r = ensure('')
    expect(r.status).toBe(0)
    expect(fs.readdirSync(r.units).sort()).toEqual(['ok-loop-deploy.path', 'ok-loop-deploy.service', 'ok-loop-deploy.timer'])
    const svc = read(path.join(r.units, 'ok-loop-deploy.service'))
    expect(svc).toContain(`ExecStart=/bin/bash ${path.join(REPO, 'install')}/loop-deploy-watch.sh run --config ${T}/client.conf`)
    expect(svc).toContain('Type=oneshot')
    expect(read(path.join(r.units, 'ok-loop-deploy.path'))).toContain(`PathExists=${T}/opt/state/data/delivery-loop/deploy-request.json`)
    expect(read(path.join(r.units, 'ok-loop-deploy.timer'))).toContain('OnUnitActiveSec=1min')
    const calls = read(path.join(T, 'systemctl.args'))
    expect(calls).toContain('daemon-reload')
    expect(calls).toContain('enable --now ok-loop-deploy.path ok-loop-deploy.timer')
    expect(calls).toContain('is-active --quiet ok-loop-deploy.timer')
    expect(r.stdout).toContain('delivery loop host deploy watcher: on')
    fs.rmSync(path.join(T, 'systemctl.args'))
    const before = fs.statSync(path.join(r.units, 'ok-loop-deploy.service')).mtimeMs
    ensure('')
    expect(read(path.join(T, 'systemctl.args'))).not.toContain('daemon-reload')
    expect(fs.statSync(path.join(r.units, 'ok-loop-deploy.service')).mtimeMs).toBe(before)
  })

  it('LOOP_DEPLOY_WATCHER="off": disabled and removed; client.conf is only read', () => {
    T = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-watch-units-'))
    ensure('')
    const confBefore = read(path.join(T, 'client.conf'))
    const r = ensure('LOOP_DEPLOY_WATCHER="off"\n')
    expect(fs.readdirSync(r.units)).toEqual([])
    expect(read(path.join(T, 'systemctl.args'))).toContain('disable --now ok-loop-deploy.path ok-loop-deploy.timer')
    expect(r.stdout).toContain('OFF')
    expect(read(path.join(T, 'client.conf'))).toBe(`INSTALL_DIR="${T}/opt"\nLOOP_DEPLOY_WATCHER="off"\n`)
    expect(confBefore).toBe(`INSTALL_DIR="${T}/opt"\n`)
  })

  it('install.sh calls it on every install (and update.sh re-runs install.sh)', () => {
    expect(fs.readFileSync(path.join(REPO, 'install.sh'), 'utf8')).toMatch(/^loop_deploy_watch_ensure "\$CONFIG"$/m)
    expect(fs.readFileSync(path.join(REPO, 'install/update.sh'), 'utf8')).toMatch(/bash "\$OK_REPO_DIR\/install\.sh"/)
  })
})
