/**
 * obj 902598 — host-runner.sh `loop-deploy` (the delivery loop), run under bash
 * with sudo / git / docker / curl stubbed and the repo's real install/lib.sh:
 *
 *  - success: main in the bare store fast-forwarded with an old-value check, then
 *    exactly `update.sh --config <conf> --remote <bare> --ref main`, every
 *    post-check passes → deployed;
 *  - client.conf changed by the update → rollback (and the bare main put back);
 *  - /api/health reports another commit → rollback;
 *  - an unsigned webhook POST that is not 401 → rollback;
 *  - a new foreign-key miss → refused BEFORE the update (update.sh never runs,
 *    main never moves);
 *  - an unreviewed commit riding along → refused before the update;
 *  - no secret in any argv or in the outcome file;
 *  - the bare store's origin unreachable (no credential on the host): the target
 *    arrives from the app checkout's host path, else refused target_missing;
 *  - an update.sh already running on the host (a manual deploy) → refused at the
 *    lock step before anything, update.sh never runs.
 *
 * Needs bash + jq + flock and an exec-able temp dir; skipped where missing.
 */
import { describe, it, expect, afterEach } from 'vitest'
import { spawn, spawnSync, type ChildProcess } from 'child_process'
import fs from 'fs'
import os from 'os'
import path from 'path'

const RUNNER = path.join(__dirname, 'host-runner.sh')
const REPO_LIB = path.resolve(__dirname, '../../../../../install/lib.sh')
const has = (bin: string) => spawnSync('bash', ['-c', `command -v ${bin}`], { env: { ...process.env, PATH: `${process.env.HOME}/bin:${process.env.PATH}` } }).status === 0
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
const READY = has('jq') && has('flock') && has('sha256sum') && fs.existsSync(REPO_LIB) && tmpExecOk()

const OLD = '0'.repeat(39) + '1'
const PRE_MAIN = OLD
const MID = 'b'.repeat(40)
const TARGET = 'c'.repeat(40)
const SECRET = 'INTSEC_' + 'loop_runner_test_0123456789abcdef'
const HEALTH = 'https://ai.example.test/api/health'

let T = ''
let SRC = ''
let CONF = ''
let OPT = ''
let BIN = ''
let LOGS = ''
let HOSTDATA = ''
let BARE = ''
let CHECKOUT = ''

function w(file: string, body: string, mode = 0o644) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, body, { mode })
}
const read = (f: string) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : '')

interface Opts {
  allowed?: string[]
  revList?: string[]
  fkBefore?: Record<string, number>
  fkAfter?: Record<string, number>
  healthCommit?: string
  publicWebhook?: string
  confChange?: boolean
  bootCommit?: string
  /** `git fetch origin main` into the bare store fails (private repo, no credential on the host). */
  originUnreachable?: boolean
  /** The target is NOT in the bare store until something fetches it. */
  bareLacksTarget?: boolean
  /** The app checkout has the target (default true). */
  checkoutHasTarget?: boolean
  /** The target is NOT an ancestor of (or equal to) the private repo's main tip (obj 902638). */
  notOnMain?: boolean
}

function setup(o: Opts = {}) {
  T = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-loop-runner-'))
  SRC = path.join(T, 'src'); OPT = path.join(T, 'opt'); BIN = path.join(T, 'bin'); LOGS = path.join(T, 'logs')
  HOSTDATA = path.join(T, 'hostdata'); BARE = path.join(T, 'private.git'); CONF = path.join(SRC, 'client.conf')
  CHECKOUT = path.join(T, 'state/home/projects/operationkit')
  if (!o.bareLacksTarget) w(path.join(T, 'bare-has-target'), '')
  if (o.checkoutHasTarget !== false) w(path.join(T, 'checkout-has-target'), '')
  fs.mkdirSync(LOGS, { recursive: true }); fs.mkdirSync(BARE, { recursive: true })
  w(path.join(SRC, 'install/lib.sh'), fs.readFileSync(REPO_LIB, 'utf8'))
  w(CONF, `CLIENT_NAME="Test"\nCLIENT_SLUG="test-co"\nDOMAIN="ai.example.test"\nZONE="example.test"\nINSTALL_DIR="${OPT}"\n`)
  w(path.join(OPT, 'secrets/stack.env'), 'OK_CF_ACCESS_AUD=aud-123\n')
  w(path.join(T, 'head'), `${OLD}\n`)
  w(path.join(T, 'bare-main'), `${PRE_MAIN}\n`)
  w(path.join(T, 'revlist'), `${(o.revList ?? [TARGET, MID]).join('\n')}\n`)
  const hs = (fk: Record<string, number>) => JSON.stringify({ ok: true, commit: 'x', service_token: true, integrity: 'ok', fk })
  w(path.join(T, 'hs-before.json'), hs(o.fkBefore ?? { secret_versions: 57 }))
  w(path.join(T, 'hs-after.json'), hs(o.fkAfter ?? { secret_versions: 57 }))
  w(path.join(HOSTDATA, 'dev-ops/loop-deploy-7.request.json'), JSON.stringify({ allowed: o.allowed ?? [TARGET, MID], fk_known: 'secret_versions:57', target: TARGET }))

  w(path.join(SRC, 'install/update.sh'), `#!/usr/bin/env bash
echo "$@" >> "${LOGS}/update.args"
b="${OPT}/backups/pre-update-$(date -u +%Y%m%dT%H%M%SZ)"; mkdir -p "$b"; touch "$b/command-center.db" "$b/data.tar.gz"
echo "pre-update-$(date -u +%Y%m%dT%H%M%SZ)" > "${LOGS}/image-tag"
echo ${TARGET} > "${T}/head"; touch "${T}/updated"
${o.confChange ? `echo 'EXTRA="1"' >> "${CONF}"` : ''}
exit 0
`, 0o755)
  w(path.join(SRC, 'install/verify.sh'), '#!/usr/bin/env bash\nexit 0\n', 0o755)
  w(path.join(SRC, 'install/backup.sh'), `#!/usr/bin/env bash\necho "$@" >> "${LOGS}/backup.args"\ntouch "${LOGS}/restored"\nexit 0\n`, 0o755)
  w(path.join(SRC, 'install/docker-compose.yml'), 'name: test\n')
  w(path.join(BIN, 'sudo'), `#!/usr/bin/env bash
while [ $# -gt 0 ]; do case "$1" in -u) shift 2 ;; -H) shift ;; *) break ;; esac; done
exec "$@"
`, 0o755)
  w(path.join(BIN, 'git'), `#!/usr/bin/env bash
CHECKOUT_PATH='${CHECKOUT}'
printf '%s\\n' "$*" >> "${LOGS}/git.args"
bare=0; for a in "$@"; do case "$a" in --git-dir=*) bare=1 ;; esac; done
args=" $* "
if [ $bare = 1 ]; then
  case "$args" in
    *" rev-parse --is-bare-repository "*) echo true ;;
    *" rev-parse refs/heads/main "*) cat "${T}/bare-main" ;;
    *" fetch --quiet origin main "*) ${o.originUnreachable ? 'exit 128' : ':'} ;;
    *" fetch --quiet --no-tags ${'$'}{CHECKOUT_PATH} +refs/remotes/origin/main:refs/ok-incoming/main "*)
      [ -f "${T}/checkout-has-target" ] || exit 1
      touch "${T}/bare-has-target" ;;
    *" fetch "*) exit 1 ;;
    *" cat-file -e "*) [ -f "${T}/bare-has-target" ] || exit 1 ;;
    *" merge-base --is-ancestor ${TARGET} FETCH_HEAD "*|*" merge-base --is-ancestor ${TARGET} refs/ok-incoming/main "*) ${o.notOnMain ? 'exit 1' : ':'} ;;
    *" merge-base --is-ancestor "*) : ;;
    *" rev-list --first-parent "*) cat "${T}/revlist" ;;
    *" update-ref refs/heads/main "*)
      new="\${@: -2:1}"; old="\${@: -1}"
      [ "$(cat "${T}/bare-main")" = "$old" ] || exit 1
      echo "$new" > "${T}/bare-main" ;;
    *) exit 1 ;;
  esac
  exit 0
fi
case "$args" in
  *" rev-parse HEAD "*) cat "${T}/head" ;;
  *" remote get-url origin "*) echo https://github.com/acme/private.git ;;
  *" checkout "*) echo "\${@: -1}" > "${T}/head" ;;
esac
exit 0
`, 0o755)
  w(path.join(BIN, 'docker'), `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "${LOGS}/docker.args"
case "$1" in
  exec) if [ -f "${T}/updated" ]; then cat "${T}/hs-after.json"; else cat "${T}/hs-before.json"; fi ;;
  logs) echo "[startup] Running commit: ${o.bootCommit ?? TARGET.slice(0, 12)}" ;;
  inspect) echo "0 true" ;;
  image) [ "$2" = ls ] && cat "${LOGS}/image-tag" 2>/dev/null ;;
esac
exit 0
`, 0o755)
  w(path.join(BIN, 'curl'), `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "${LOGS}/curl.argv"
url="\${@: -1}"
case "$url" in
  http://127.0.0.1:3002/api/health) printf '{"ok":true,"commit":"%s"}' "${o.healthCommit ?? TARGET.slice(0, 7)}" ;;
  ${HEALTH}) printf 200 ;;
  http://127.0.0.1:3002/api/webhooks/github) printf 401 ;;
  https://ai.example.test/api/webhooks/github) printf '${o.publicWebhook ?? '401'}' ;;
  *) exit 7 ;;
esac
exit 0
`, 0o755)
}

function loopDeploy() {
  const r = spawnSync('bash', [RUNNER, 'loop-deploy', SRC, CONF, '7', HEALTH, HOSTDATA, BARE, TARGET, CHECKOUT], {
    encoding: 'utf8', timeout: 60_000,
    env: { PATH: `${BIN}:${process.env.HOME}/bin:/usr/local/bin:/usr/bin:/bin`, HOME: T, OK_DEVOPS_PAUSE: '0', INTERNAL_API_SECRET: SECRET, OK_DEVOPS_UPDATE_RE: onlyMine() },
  })
  const status = JSON.parse(read(path.join(HOSTDATA, 'dev-ops', 'deploy-7.json')) || '{}') as Record<string, string>
  return { code: r.status, stdout: r.stdout, stderr: r.stderr, status }
}

/** Only this test's own temp folder counts as "an update.sh is running" (vitest runs files in parallel). */
const onlyMine = () => `bash ${T.replace(/[.[\]()*+?^$|\\]/g, '\\$&')}/[^ ]*install/update\\.sh( |$)`

/** The runner's own default pattern, read from the script. */
function defaultUpdateRe(): string {
  const m = /UPDATE_RE=\$\{OK_DEVOPS_UPDATE_RE:-'([^']+)'\}/.exec(fs.readFileSync(RUNNER, 'utf8'))
  if (!m) throw new Error('UPDATE_RE not found in host-runner.sh')
  return m[1]
}

const bareMain = () => read(path.join(T, 'bare-main')).trim()

let other: ChildProcess | null = null
afterEach(() => {
  if (other) { try { process.kill(-other.pid!, 'SIGKILL') } catch { /* gone */ } other = null }
  if (T) fs.rmSync(T, { recursive: true, force: true })
})

describe.skipIf(!READY)('host-runner.sh loop-deploy', () => {
  it('fast-forwards main with an old-value check, runs update.sh exactly, every post-check passes → deployed', () => {
    setup()
    const r = loopDeploy()
    expect(r.status.state).toBe('deployed')
    expect(r.status.message).toContain('every post-check passed')
    expect(read(path.join(LOGS, 'update.args')).trim()).toBe(`--config ${CONF} --remote ${BARE} --ref main`)
    expect(read(path.join(LOGS, 'git.args'))).toContain(`update-ref refs/heads/main ${TARGET} ${PRE_MAIN}`)
    expect(bareMain()).toBe(TARGET)
    expect(read(path.join(LOGS, 'backup.args'))).toBe('')
    expect(r.status.source).toBe(BARE)
    // the unsigned webhook was posted locally and publicly
    const curl = read(path.join(LOGS, 'curl.argv'))
    expect(curl).toContain('http://127.0.0.1:3002/api/webhooks/github')
    expect(curl).toContain('https://ai.example.test/api/webhooks/github')
  })

  it('client.conf changed by the update → rolled back, the bare main put back', () => {
    setup({ confChange: true })
    const r = loopDeploy()
    expect(r.status.state).toBe('rolled_back')
    expect(r.status.step).toBe('post-checks')
    expect(r.status.message).toContain('client-conf')
    expect(read(path.join(LOGS, 'backup.args'))).toContain('restore')
    expect(bareMain()).toBe(PRE_MAIN)
  })

  it('/api/health reports another commit → rolled back', () => {
    setup({ healthCommit: 'deadbee' })
    const r = loopDeploy()
    expect(r.status.state).toBe('rolled_back')
    expect(r.status.message).toContain('health-commit')
    expect(read(path.join(T, 'head')).trim()).toBe(OLD)
  })

  it('an unsigned webhook POST that is not 401 → rolled back', () => {
    setup({ publicWebhook: '200' })
    const r = loopDeploy()
    expect(r.status.state).toBe('rolled_back')
    expect(r.status.message).toContain('webhook-public')
  })

  it('a new foreign-key miss after the update → rolled back', () => {
    setup({ fkAfter: { secret_versions: 57, objectives: 2 } })
    const r = loopDeploy()
    expect(r.status.state).toBe('rolled_back')
    expect(r.status.message).toContain('foreign-keys')
  })

  it('the boot log naming another commit → rolled back', () => {
    setup({ bootCommit: 'deadbeefdead' })
    const r = loopDeploy()
    expect(r.status.state).toBe('rolled_back')
    expect(r.status.message).toContain('boot-log')
  })

  it('a new foreign-key miss BEFORE the update → refused; update.sh never runs, main never moves', () => {
    setup({ fkBefore: { secret_versions: 57, decisions: 1 } })
    const r = loopDeploy()
    expect(r.status).toMatchObject({ state: 'failed', step: 'preflight' })
    expect(r.status.message).toMatch(/refused before any change \(fk_preflight\).*decisions:1/)
    expect(read(path.join(LOGS, 'update.args'))).toBe('')
    expect(bareMain()).toBe(PRE_MAIN)
  })

  it('a known miss at or under its count is not new', () => {
    setup({ fkBefore: { secret_versions: 40 } })
    expect(loopDeploy().status.state).toBe('deployed')
  })

  it('an unreviewed commit riding along → refused before the update', () => {
    setup({ revList: [TARGET, MID, 'e'.repeat(40)] })
    const r = loopDeploy()
    expect(r.status).toMatchObject({ state: 'failed', step: 'preflight' })
    expect(r.status.message).toMatch(/ride_along.*eeeeeeeeeeee/)
    expect(read(path.join(LOGS, 'update.args'))).toBe('')
    expect(bareMain()).toBe(PRE_MAIN)
  })

  it('a request file for another target → refused', () => {
    setup()
    w(path.join(HOSTDATA, 'dev-ops/loop-deploy-7.request.json'), JSON.stringify({ allowed: [TARGET], fk_known: '', target: MID }))
    const r = loopDeploy()
    expect(r.status.message).toContain('bad_request')
    expect(read(path.join(LOGS, 'update.args'))).toBe('')
  })

  it('no secret in any argv, the outcome file or stdout', () => {
    setup({ confChange: true })
    const r = loopDeploy()
    const everything = ['git.args', 'docker.args', 'curl.argv', 'update.args', 'backup.args'].map(f => read(path.join(LOGS, f))).join('\n')
      + JSON.stringify(r.status) + r.stdout + r.stderr
    expect(everything).not.toContain(SECRET)
    // the internal-API call carries only the method and path; the secret is read inside the container
    expect(read(path.join(LOGS, 'docker.args'))).toMatch(/exec command-center bash -c .* _ GET \/api\/internal\/delivery-loop\/host-status/s)
  })

  it('bad arguments refuse before anything (target not a full sha, bare not .git)', () => {
    setup()
    for (const args of [[BARE, 'abc', CHECKOUT], [path.join(T, 'notbare'), TARGET, CHECKOUT], [BARE, TARGET], [BARE, TARGET, 'relative/checkout'], [BARE, TARGET, `${T}/../etc`]]) {
      const r = spawnSync('bash', [RUNNER, 'loop-deploy', SRC, CONF, '7', HEALTH, HOSTDATA, ...args], { encoding: 'utf8', env: { PATH: `${BIN}:${process.env.HOME}/bin:/usr/bin:/bin`, HOME: T } })
      expect(r.status).toBe(2)
      expect(r.stdout).toContain('bad_args')
    }
    expect(read(path.join(LOGS, 'update.args'))).toBe('')
  })

  it('origin unreachable from the host: the target arrives only through the app checkout\'s host path → deployed', () => {
    setup({ originUnreachable: true, bareLacksTarget: true })
    const r = loopDeploy()
    expect(r.status.state).toBe('deployed')
    const git = read(path.join(LOGS, 'git.args'))
    expect(git).toContain('fetch --quiet origin main')
    expect(git).toContain(`fetch --quiet --no-tags ${CHECKOUT} +refs/remotes/origin/main:refs/ok-incoming/main`)
    expect(bareMain()).toBe(TARGET)
    expect(git).not.toMatch(/token|ghp_|github_pat_|x-access/i)
  })

  it('the target not on the private repo\'s main (not an ancestor-or-equal of its tip) → refused not_on_main; nothing changed', () => {
    setup({ notOnMain: true })
    const r = loopDeploy()
    expect(r.status).toMatchObject({ state: 'failed', step: 'preflight' })
    expect(r.status.message).toContain('not_on_main')
    expect(read(path.join(LOGS, 'git.args'))).toContain(`merge-base --is-ancestor ${TARGET} FETCH_HEAD`)
    expect(read(path.join(LOGS, 'git.args'))).toContain(`merge-base --is-ancestor ${TARGET} refs/ok-incoming/main`)
    expect(read(path.join(LOGS, 'update.args'))).toBe('')
    expect(bareMain()).toBe(PRE_MAIN)
  })

  it('the deploy lock held (a person\'s update.sh takes the same file) → refused at the lock step before anything', () => {
    setup()
    fs.mkdirSync(path.join(OPT, 'dev-ops'), { recursive: true })
    other = spawn('flock', [path.join(OPT, 'dev-ops/deploy.lock'), 'sleep', '30'], { detached: true, stdio: 'ignore' })
    for (let i = 0; i < 50 && spawnSync('flock', ['-n', path.join(OPT, 'dev-ops/deploy.lock'), 'true']).status === 0; i++) spawnSync('sleep', ['0.05'])
    const r = loopDeploy()
    expect(r.status).toMatchObject({ state: 'failed', step: 'lock' })
    expect(r.status.message).toContain('another deploy is already running')
    expect(read(path.join(LOGS, 'update.args'))).toBe('')
    expect(bareMain()).toBe(PRE_MAIN)
  })

  it('update.sh is run with OK_DEPLOY_LOCK_HELD (the runner holds the lock); the watcher\'s runs carry no log tail', () => {
    setup()
    w(path.join(SRC, 'install/update.sh'), read(path.join(SRC, 'install/update.sh')).replace('echo "$@" >>', 'echo "held=${OK_DEPLOY_LOCK_HELD:-} $@" >>'), 0o755)
    const r = spawnSync('bash', [RUNNER, 'loop-deploy', SRC, CONF, '7', HEALTH, HOSTDATA, BARE, TARGET, CHECKOUT], {
      encoding: 'utf8', timeout: 60_000,
      env: { PATH: `${BIN}:${process.env.HOME}/bin:/usr/local/bin:/usr/bin:/bin`, HOME: T, OK_DEVOPS_PAUSE: '0', INTERNAL_API_SECRET: SECRET, OK_DEVOPS_UPDATE_RE: onlyMine(), OK_DEVOPS_NO_LOG_TAIL: '1' },
    })
    expect(r.status).toBe(0)
    expect(read(path.join(LOGS, 'update.args')).trim()).toBe(`held=1 --config ${CONF} --remote ${BARE} --ref main`)
    const status = JSON.parse(read(path.join(HOSTDATA, 'dev-ops', 'deploy-7.json'))) as Record<string, string>
    expect(status.state).toBe('deployed')
    expect(status.log_tail).toBe('')
  })

  it('origin unreachable and the app checkout lacks the target → refused target_missing; nothing changed', () => {
    setup({ originUnreachable: true, bareLacksTarget: true, checkoutHasTarget: false })
    const r = loopDeploy()
    expect(r.status).toMatchObject({ state: 'failed', step: 'preflight' })
    expect(r.status.message).toContain('target_missing')
    expect(read(path.join(LOGS, 'update.args'))).toBe('')
    expect(bareMain()).toBe(PRE_MAIN)
  })

  it('the target already in the bare store: no fetch from the checkout', () => {
    setup()
    expect(loopDeploy().status.state).toBe('deployed')
    expect(read(path.join(LOGS, 'git.args'))).not.toContain('refs/ok-incoming/main')
  })

  it.skipIf(!has('pgrep'))('an update.sh already running on the server (a manual deploy) → refused at the lock step; update.sh never runs', async () => {
    setup()
    w(path.join(T, 'manual/install/update.sh'), '#!/usr/bin/env bash\nsleep 30\n', 0o755)
    other = spawn('bash', [path.join(T, 'manual/install/update.sh'), '--config', CONF], { detached: true, stdio: 'ignore' })
    await new Promise(res => setTimeout(res, 300))
    const r = loopDeploy()
    expect(r.status).toMatchObject({ state: 'failed', step: 'lock' })
    expect(r.status.message).toMatch(/update\.sh is already running/)
    expect(read(path.join(LOGS, 'update.args'))).toBe('')
    expect(read(path.join(LOGS, 'git.args'))).not.toContain('update-ref')
    // once it is gone the same deploy goes ahead
    process.kill(-other.pid!, 'SIGKILL'); other = null
    await new Promise(res => setTimeout(res, 200))
    expect(loopDeploy().status.state).toBe('deployed')
  })

  it('a finished oneshot ok-update-* unit left "active exited" is not a running update → deploy goes ahead', () => {
    setup()
    w(path.join(BIN, 'systemctl'), `#!/usr/bin/env bash
[ "$1" = list-units ] || exit 0
echo 'ok-update-864.service loaded active exited /usr/bin/bash -c "bash /opt/operationkit-src/install/update.sh --config /opt/operationkit-src/client.conf"'
echo 'ok-update-700.service loaded inactive dead old run'
`, 0o755)
    expect(loopDeploy().status.state).toBe('deployed')
    expect(read(path.join(LOGS, 'update.args'))).not.toBe('')
  })

  it('an ok-update-* unit "active running" (or activating) is a running update → refused at the lock step', () => {
    for (const line of ['ok-update-901.service loaded active running update', 'ok-update-902.service loaded activating start update']) {
      setup()
      w(path.join(BIN, 'systemctl'), `#!/usr/bin/env bash\n[ "$1" = list-units ] || exit 0\necho 'ok-update-864.service loaded active exited old'\necho '${line}'\n`, 0o755)
      const r = loopDeploy()
      expect(r.status, line).toMatchObject({ state: 'failed', step: 'lock' })
      expect(r.status.message).toMatch(/update\.sh is already running/)
      expect(read(path.join(LOGS, 'update.args'))).toBe('')
      fs.rmSync(T, { recursive: true, force: true })
    }
  })

  it('the default "update.sh running" pattern: a real update.sh run matches, the runner\'s own text never does', () => {
    const re = defaultUpdateRe()
    const grep = (text: string) => spawnSync('grep', ['-cE', re], { input: text, encoding: 'utf8' }).stdout.trim()
    for (const cmd of ['sudo bash /opt/operationkit-src/install/update.sh --config /opt/operationkit-src/client.conf', 'bash /opt/operationkit-src/install/update.sh', '/bin/bash install/update.sh --remote x']) {
      expect(grep(cmd), cmd).toBe('1')
    }
    // the runner is passed to the host as `bash -c <its text>`: no line of it may look like an update run
    expect(grep(fs.readFileSync(RUNNER, 'utf8'))).toBe('0')
    expect(grep('bash /opt/x/install/update.sh.bak')).toBe('0')
  })
})
