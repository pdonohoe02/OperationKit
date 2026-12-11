/**
 * obj 902830 — install/disk-cleanup.sh, the host retention rules, run under bash
 * with the repo's real install/lib.sh against a throwaway INSTALL_DIR. The card
 * answer comes from a file (OK_DISK_CARDS_JSON) and the in-use list from a file
 * (OK_DISK_INUSE), so `plan` shows exactly what `run` would remove:
 *
 *  - backups: chosen by lib.sh ok_prune_plan (the rules backup.sh prunes with, obj
 *    902829) with backup.sh's own counts: newest BACKUP_KEEP_PRE_UPDATE (2) pre-update
 *    and BACKUP_KEEP_LOCAL (4) nightly kept, never the newest backup of any kind,
 *    other names never touched, nothing at all while the deploy lock is held;
 *  - real git worktrees (.git present) are the app's worktree reaper's: never chosen;
 *  - scratch / broken worktrees: only for closed cards; open (working) cards,
 *    unknown cards, folders a process or container uses, and every card folder
 *    when the app does not answer are kept;
 *  - *.stale-* worktrees: only older than 7 days and not for an open card;
 *  - names outside the allow-list (and symlinks) are never chosen;
 *  - `run` removes exactly the plan, writes the numbers-only summary, prunes docker
 *    after a deploy, and does nothing with DISK_CLEANUP="off";
 *  - lib.sh disk_cleanup_ensure writes the timer + journald cap and removes the
 *    timer when DISK_CLEANUP="off".
 *
 * Needs bash + jq + flock + GNU find/date/stat; skipped where missing.
 */
import { describe, it, expect, afterEach } from 'vitest'
import { spawnSync } from 'child_process'
import fs from 'fs'
import os from 'os'
import path from 'path'

const REPO = path.resolve(__dirname, '../../../..')
const SCRIPT = path.join(REPO, 'install/disk-cleanup.sh')
const LIB_DIR = path.join(REPO, 'install')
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
const READY = tmpExecOk() && has('jq') && has('flock') && spawnSync('find', ['/', '-maxdepth', '0', '-printf', '%f']).status === 0
  && spawnSync('date', ['-u', '-d', '@0', '+%s']).status === 0

let T = ''
let OPT = ''
let CONF = ''
let BIN = ''
// "now" for the script (OK_DISK_NOW) = the real clock: lib.sh's backup rules read `date`.
const NOW = Math.floor(Date.now() / 1000)

const B = () => path.join(OPT, 'backups')
const TMPD = () => path.join(OPT, 'state/tmp')
const SCR = () => path.join(TMPD(), 'cc-jail-scratch')

function mkdir(p: string, ageDays = 0) {
  fs.mkdirSync(p, { recursive: true })
  fs.writeFileSync(path.join(p, 'f'), 'x')
  const t = NOW - ageDays * 86400
  fs.utimesSync(p, t, t)
}

/** A FINISHED backup folder (what backup.sh writes last: MANIFEST). */
function backup(p: string, ageDays = 0) {
  fs.mkdirSync(p, { recursive: true })
  for (const f of ['MANIFEST', 'command-center.db', 'data.tar.gz', 'secrets.tar.gz']) fs.writeFileSync(path.join(p, f), 'x')
  const t = NOW - ageDays * 86400
  for (const f of fs.readdirSync(p)) fs.utimesSync(path.join(p, f), t, t)
  fs.utimesSync(p, t, t)
}

function setup(conf = '') {
  T = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-disk-cleanup-'))
  OPT = path.join(T, 'opt'); BIN = path.join(T, 'bin')
  CONF = path.join(T, 'client.conf')
  fs.writeFileSync(CONF, `CLIENT_NAME="Test"\nCLIENT_SLUG="test-co"\nINSTALL_DIR="${OPT}"\n${conf}`)
  fs.mkdirSync(BIN, { recursive: true })
  fs.writeFileSync(path.join(BIN, 'docker'), `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >> "${T}/docker.args"\nexit 0\n`, { mode: 0o755 })
  fs.writeFileSync(path.join(BIN, 'journalctl'), `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >> "${T}/journalctl.args"\nexit 0\n`, { mode: 0o755 })
  fs.writeFileSync(path.join(BIN, 'df'), `#!/usr/bin/env bash\nprintf 'Filesystem 1024-blocks Used Available Capacity Mounted\\n/dev/x 100 50 50 %s% /\\n' "$(cat "${T}/pct" 2>/dev/null || echo 50)"\n`, { mode: 0o755 })
  cards({ closed: [], open: [] })
  fs.writeFileSync(path.join(T, 'inuse'), '')
}

function cards(v: unknown) { fs.writeFileSync(path.join(T, 'cards.json'), typeof v === 'string' ? v : JSON.stringify({ ok: true, ...(v as object) })) }
function inuse(...p: string[]) { fs.writeFileSync(path.join(T, 'inuse'), p.join('\n') + '\n') }

function sh(cmd: string, extra: string[] = []) {
  const r = spawnSync('bash', [SCRIPT, cmd, '--config', CONF, ...extra], {
    encoding: 'utf8', timeout: 60_000,
    env: { PATH: `${BIN}:${PATHS}`, HOME: T, OK_DISK_LIB_DIR: LIB_DIR, OK_DISK_CARDS_JSON: path.join(T, 'cards.json'), OK_DISK_INUSE: path.join(T, 'inuse'), OK_DISK_NOW: String(NOW) },
  })
  return { code: r.status, out: r.stdout, err: r.stderr }
}
/** The plan as "kind name" lines, sorted. */
function plan(): string[] {
  const r = sh('plan')
  expect(r.code).toBe(0)
  return r.out.split('\n').filter(Boolean).map(l => { const [k, p] = l.split('\t'); return `${k} ${path.relative(OPT, p)}` }).sort()
}

afterEach(() => { if (T) fs.rmSync(T, { recursive: true, force: true }) })

describe.skipIf(!READY)('install/disk-cleanup.sh — backups', () => {
  it('keeps the newest 2 pre-update and newest 4 nightly; other names are never chosen', () => {
    setup()
    for (let i = 1; i <= 5; i++) backup(path.join(B(), `pre-update-2026120${i}T010000Z`), 20 - i)
    for (let i = 1; i <= 6; i++) backup(path.join(B(), `nightly-2026120${i}T030000Z`), 20 - i)
    mkdir(path.join(B(), 'pre-restore-20261101T000000Z'), 40)
    mkdir(path.join(B(), 'rollout-full-20261108'), 30)
    mkdir(path.join(B(), 'pre-feature-Nov15'), 25)
    expect(plan()).toEqual([
      'backup backups/nightly-20261201T030000Z',
      'backup backups/nightly-20261202T030000Z',
      'backup backups/pre-update-20261201T010000Z',
      'backup backups/pre-update-20261202T010000Z',
      'backup backups/pre-update-20261203T010000Z',
    ])
  })

  it('never selects the newest backup, even when it is the oldest by name', () => {
    setup('BACKUP_KEEP_PRE_UPDATE="1"\n')
    backup(path.join(B(), 'pre-update-20261201T010000Z'), 0) // newest on disk
    backup(path.join(B(), 'pre-update-20261209T010000Z'), 3)
    const p = plan()
    expect(p).not.toContain('backup backups/pre-update-20261201T010000Z')
    expect(p).toEqual([])
  })

  it('a single backup is never chosen', () => {
    setup('BACKUP_KEEP_PRE_UPDATE="1"\nBACKUP_KEEP_LOCAL="1"\n')
    backup(path.join(B(), 'nightly-20261201T030000Z'), 5)
    expect(plan()).toEqual([])
  })

  it('nothing from backups while the deploy lock is held (an update is writing one)', () => {
    setup()
    for (let i = 1; i <= 5; i++) backup(path.join(B(), `pre-update-2026120${i}T010000Z`), 20 - i)
    const lock = path.join(OPT, 'dev-ops/deploy.lock')
    fs.mkdirSync(path.dirname(lock), { recursive: true }); fs.writeFileSync(lock, '')
    const holder = spawnSync('bash', ['-c', `exec 9>"${lock}"; flock -n 9 || exit 1; OK_DISK_LIB_DIR=${LIB_DIR} OK_DISK_CARDS_JSON=${T}/cards.json OK_DISK_INUSE=${T}/inuse OK_DISK_NOW=${NOW} PATH=${BIN}:${PATHS} bash ${SCRIPT} plan --config ${CONF}`], { encoding: 'utf8' })
    expect(holder.status).toBe(0)
    expect(holder.stdout.trim()).toBe('')
    expect(plan()).toHaveLength(3) // lock free again: the 3 older ones
  })

  it('honours the client.conf counts backup.sh uses, and caps old set-aside (pre-restore) folders', () => {
    setup('BACKUP_KEEP_PRE_UPDATE="3"\nBACKUP_KEEP_LOCAL="7"\n')
    for (let i = 1; i <= 5; i++) backup(path.join(B(), `pre-update-2026120${i}T010000Z`), 20 - i)
    for (let i = 1; i <= 8; i++) backup(path.join(B(), `nightly-2026120${i}T030000Z`), 20 - i)
    for (let i = 1; i <= 4; i++) mkdir(path.join(B(), `pre-restore-2026110${i}T000000Z`), 30 - i)
    mkdir(path.join(B(), 'pre-restore-20261209T000000Z'), 1) // younger than 7 days: stays whatever the count
    expect(plan()).toEqual([
      'backup backups/nightly-20261201T030000Z',
      'backup backups/pre-restore-20261101T000000Z',
      'backup backups/pre-restore-20261102T000000Z',
      'backup backups/pre-restore-20261103T000000Z',
      'backup backups/pre-update-20261201T010000Z',
      'backup backups/pre-update-20261202T010000Z',
    ])
  })

  it('an unfinished backup (no MANIFEST) is never counted as a kept one, so the last good backups stay', () => {
    setup()
    backup(path.join(B(), 'pre-update-20261201T010000Z'), 5)
    backup(path.join(B(), 'pre-update-20261202T010000Z'), 4)
    mkdir(path.join(B(), 'pre-update-20261203T010000Z'), 3) // died half way, newest by name
    expect(plan()).toEqual([])
  })

  it('a symlink that looks like a backup is never chosen', () => {
    setup('BACKUP_KEEP_PRE_UPDATE="1"\n')
    mkdir(path.join(T, 'elsewhere'))
    backup(path.join(B(), 'pre-update-20261209T010000Z'), 1)
    fs.symlinkSync(path.join(T, 'elsewhere'), path.join(B(), 'pre-update-20261101T010000Z'))
    expect(plan()).toEqual([])
  })
})

describe.skipIf(!READY)('install/disk-cleanup.sh — card folders', () => {
  it('closed cards go; working, unknown and in-use cards stay', () => {
    setup()
    for (const id of [101, 102, 103, 104, 105]) mkdir(path.join(TMPD(), `cc-worktree-${id}`))
    for (const n of ['101', '101-review', '102', '103-review', '105']) mkdir(path.join(SCR(), n))
    // 101, 104, 105 closed; 102 working; 103 unknown; 105's worktree is a process's cwd (container view)
    cards({ closed: [101, 104, 105], open: [102] })
    inuse('/tmp/cc-worktree-105/app/server', path.join(SCR(), '105'))
    expect(plan()).toEqual([
      'scratch state/tmp/cc-jail-scratch/101',
      'scratch state/tmp/cc-jail-scratch/101-review',
      'worktree state/tmp/cc-worktree-101',
      'worktree state/tmp/cc-worktree-104',
    ])
  })

  it('a real git worktree (.git present) is never chosen: the app worktree reaper owns it', () => {
    setup()
    mkdir(path.join(TMPD(), 'cc-worktree-150'))
    fs.writeFileSync(path.join(TMPD(), 'cc-worktree-150/.git'), 'gitdir: /home/x/repo/.git/worktrees/cc-worktree-150\n')
    mkdir(path.join(TMPD(), 'cc-worktree-151'))
    fs.mkdirSync(path.join(TMPD(), 'cc-worktree-151/.git'))
    mkdir(path.join(TMPD(), 'cc-worktree-152')) // broken: no .git at all
    cards({ closed: [150, 151, 152], open: [] })
    expect(plan()).toEqual(['worktree state/tmp/cc-worktree-152'])
  })

  it('an id the app lists as BOTH closed and open stays (open wins)', () => {
    setup()
    mkdir(path.join(TMPD(), 'cc-worktree-200'))
    cards({ closed: [200], open: [200] })
    expect(plan()).toEqual([])
  })

  it('no answer from the app (or a bad one) = every card folder kept', () => {
    setup()
    mkdir(path.join(TMPD(), 'cc-worktree-300')); mkdir(path.join(SCR(), '300'))
    cards('not json')
    expect(plan()).toEqual([])
    cards({ ok: false, closed: [300], open: [] })
    expect(plan()).toEqual([])
  })

  it('stale copies: older than 7 days and not for an open card', () => {
    setup()
    mkdir(path.join(TMPD(), 'cc-worktree-400.stale-20261101T000000'), 10)
    mkdir(path.join(TMPD(), 'cc-worktree-401.stale-20261208T000000'), 2)
    mkdir(path.join(TMPD(), 'cc-worktree-402.stale-20261101T000000'), 10)
    mkdir(path.join(TMPD(), 'cc-worktree-403.stale-20261101T000000'), 10) // unknown card: still old + not open
    cards({ closed: [400, 401], open: [402] })
    expect(plan()).toEqual([
      'stale state/tmp/cc-worktree-400.stale-20261101T000000',
      'stale state/tmp/cc-worktree-403.stale-20261101T000000',
    ])
  })

  it('names outside the allow-list are never chosen', () => {
    setup()
    for (const n of ['cc-worktree-abc', 'cc-worktree-500-x', 'something-500', 'cc-jail-homes', 'cc-scripts']) mkdir(path.join(TMPD(), n))
    for (const n of ['500.x', 'abc', '500_x']) mkdir(path.join(SCR(), n))
    mkdir(path.join(OPT, 'staging/port-20261102'), 40)
    cards({ closed: [500], open: [] })
    expect(plan()).toEqual([])
  })
})

describe.skipIf(!READY)('install/disk-cleanup.sh — run', () => {
  it('removes exactly the plan, keeps the rest, prunes docker after a deploy, writes the summary', () => {
    setup()
    for (let i = 1; i <= 3; i++) backup(path.join(B(), `pre-update-2026120${i}T010000Z`), 10 - i)
    mkdir(path.join(TMPD(), 'cc-worktree-1')); mkdir(path.join(TMPD(), 'cc-worktree-2'))
    cards({ closed: [1], open: [2] })
    fs.writeFileSync(path.join(T, 'pct'), '90')
    const r = sh('run', ['--reason', 'post-deploy'])
    expect(r.code).toBe(0)
    expect(fs.existsSync(path.join(B(), 'pre-update-20261201T010000Z'))).toBe(false)
    expect(fs.existsSync(path.join(B(), 'pre-update-20261202T010000Z'))).toBe(true)
    expect(fs.existsSync(path.join(B(), 'pre-update-20261203T010000Z'))).toBe(true)
    expect(fs.existsSync(path.join(TMPD(), 'cc-worktree-1'))).toBe(false)
    expect(fs.existsSync(path.join(TMPD(), 'cc-worktree-2'))).toBe(true)
    const docker = fs.readFileSync(path.join(T, 'docker.args'), 'utf8')
    expect(docker).toContain('builder prune -af')
    expect(docker).toContain('image prune -f')
    expect(docker).not.toMatch(/image prune -a/)
    expect(fs.readFileSync(path.join(T, 'journalctl.args'), 'utf8')).toContain('--vacuum-size=500M')
    const summary = JSON.parse(fs.readFileSync(path.join(OPT, 'state/data/delivery-loop/disk-cleanup.json'), 'utf8'))
    expect(summary).toEqual({ v: 1, at: expect.any(String), reason: 'post-deploy', before_pct: 90, after_pct: 90, removed: 2, dry_run: false })
  })

  it('a timer run under the threshold does not prune docker; --dry-run removes nothing', () => {
    setup()
    mkdir(path.join(TMPD(), 'cc-worktree-1'))
    cards({ closed: [1], open: [] })
    expect(sh('run', ['--reason', 'timer', '--dry-run']).code).toBe(0)
    expect(fs.existsSync(path.join(TMPD(), 'cc-worktree-1'))).toBe(true)
    expect(sh('run', ['--reason', 'timer']).code).toBe(0)
    expect(fs.existsSync(path.join(TMPD(), 'cc-worktree-1'))).toBe(false)
    expect(fs.existsSync(path.join(T, 'docker.args'))).toBe(false)
  })

  it('DISK_CLEANUP="off" removes nothing', () => {
    setup('DISK_CLEANUP="off"\n')
    mkdir(path.join(TMPD(), 'cc-worktree-1'))
    cards({ closed: [1], open: [] })
    expect(sh('run', ['--reason', 'preflight']).code).toBe(0)
    expect(fs.existsSync(path.join(TMPD(), 'cc-worktree-1'))).toBe(true)
  })

  it('pct prints the used percent of the state disk', () => {
    setup()
    fs.writeFileSync(path.join(T, 'pct'), '87')
    expect(sh('pct').out.trim()).toBe('87')
  })
})

describe.skipIf(!READY)('install/lib.sh disk_cleanup_ensure', () => {
  function ensure(conf = '') {
    setup(conf)
    const sd = path.join(T, 'systemd'); const jd = path.join(T, 'journald')
    fs.mkdirSync(sd, { recursive: true })
    fs.writeFileSync(path.join(BIN, 'systemctl'), `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >> "${T}/systemctl.args"\nexit 0\n`, { mode: 0o755 })
    const r = spawnSync('bash', ['-c', `DRY_RUN=0; source "${LIB_DIR}/lib.sh"; conf_load "${CONF}"; ok_paths; disk_cleanup_ensure "${CONF}"`], {
      encoding: 'utf8', env: { PATH: `${BIN}:${PATHS}`, HOME: T, OK_SYSTEMD_DIR: sd, OK_SYSTEMCTL: path.join(BIN, 'systemctl'), OK_JOURNALD_DIR: jd },
    })
    return { r, sd, jd }
  }

  it('writes the hourly timer, the service and the 500M journald cap', () => {
    const { r, sd, jd } = ensure()
    expect(r.status).toBe(0)
    expect(fs.readFileSync(path.join(sd, 'ok-disk-cleanup.timer'), 'utf8')).toContain('OnCalendar=hourly')
    expect(fs.readFileSync(path.join(sd, 'ok-disk-cleanup.service'), 'utf8')).toMatch(/disk-cleanup\.sh run --config .* --reason timer/)
    expect(fs.readFileSync(path.join(jd, 'operationkit-disk.conf'), 'utf8')).toContain('SystemMaxUse=500M')
    expect(fs.readFileSync(path.join(T, 'systemctl.args'), 'utf8')).toContain('enable --now ok-disk-cleanup.timer')
  })

  it('DISK_CLEANUP="off" removes the timer units', () => {
    const { sd } = ensure('DISK_CLEANUP="off"\n')
    expect(fs.existsSync(path.join(sd, 'ok-disk-cleanup.timer'))).toBe(false)
    expect(fs.readFileSync(path.join(T, 'systemctl.args'), 'utf8')).toContain('disable --now ok-disk-cleanup.timer')
  })
})
