/**
 * The delivery loop's host deploy watcher, app side (obj 902638).
 *
 * On an install whose host runner is OFF (HOST_RUNNER, install/docker-proxy) the
 * loop cannot start the privileged helper. Instead install.sh / update.sh put a
 * root systemd unit on the host (`ok-loop-deploy.{path,timer,service}`,
 * install/loop-deploy-watch.sh). This app never gets a host shell from it: the
 * ONLY thing the app does is write one fixed-schema request file into its own
 * data folder and read two files back:
 *
 *   <data>/delivery-loop/deploy-request.json   app → host  {v, deploy_id, target_sha, requested_at} (loop)
 *                                                           or {v, kind: 'dev_deploy', deploy_id, requested_at} (obj 902740)
 *   <data>/delivery-loop/host.json             host → app  heartbeat (every minute)
 *   <data>/delivery-loop/results/<id>.json     host → app  {v, deploy_id, status, step, code, live_sha, backup_dir, at}
 *
 * The host re-checks everything itself (schema, rate limit, the loop or Dev switch
 * and the deploy row through the read-only host-status route, and for loop deploys
 * the target on the private repo's main) and then runs host-runner.sh `loop-deploy`
 * or `deploy`, which writes <data>/dev-ops/deploy-<id>.json for `settleDeploys`.
 * The result file is what settles a deploy the watcher refused BEFORE the runner ran.
 */
import fs from 'fs'
import path from 'path'
import type Database from 'better-sqlite3'
import { scrub, writeDevOpsAudit } from '../dev-ops/audit.js'

export const WATCHER_DIR = 'delivery-loop'
export const WATCHER_REQUEST_FILE = 'deploy-request.json'
export const WATCHER_HEARTBEAT_FILE = 'host.json'
export const WATCHER_RESULTS_DIR = 'results'
/** The host timer beats every minute; older than this = not running. */
export const WATCHER_FRESH_MS = 5 * 60_000
/** A request the host did not take within this long is settled as not picked up (retryable). */
export const WATCHER_PICKUP_MS = 10 * 60_000

const SHA40 = /^[0-9a-f]{40}$/
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/
const PLAIN_ABS = /^\/[A-Za-z0-9._/-]+$/
const REPO_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}\/[A-Za-z0-9_.-]{1,100}$/
const CODE = /^[a-z_]{1,40}$/
const STEP = /^[a-z_-]{1,30}$/
const STATUSES = new Set(['deployed', 'unchanged', 'rolled_back', 'rollback_failed', 'failed'])

export interface WatcherRequest {
  v: 1
  deploy_id: number
  target_sha: string
  requested_at: string
}

/** Operation Kit Dev chat deploy request (obj 902740). Exact keys: v, kind, deploy_id, requested_at. */
export interface DevDeployWatcherRequest {
  v: 1
  kind: 'dev_deploy'
  deploy_id: number
  requested_at: string
}

export type AnyWatcherRequest = WatcherRequest | DevDeployWatcherRequest

/** The request, exactly. Same rules as the host's jq check in install/loop-deploy-watch.sh. */
export function buildWatcherRequest(deployId: number, target: string, now: number): WatcherRequest {
  const req: WatcherRequest = { v: 1, deploy_id: deployId, target_sha: target.toLowerCase(), requested_at: new Date(now).toISOString() }
  const bad = watcherRequestError(req)
  if (bad) throw new Error(`deploy request not valid: ${bad}`)
  return req
}

/** Operation Kit Dev chat deploy request, matching install/loop-deploy-watch.sh's jq schema check. */
export function buildDevDeployWatcherRequest(deployId: number, now: number): DevDeployWatcherRequest {
  const req: DevDeployWatcherRequest = { v: 1, kind: 'dev_deploy', deploy_id: deployId, requested_at: new Date(now).toISOString() }
  const bad = watcherRequestError(req)
  if (bad) throw new Error(`deploy request not valid: ${bad}`)
  return req
}

/** Null = valid. Mirrors the host's schema check (tests pin the two together). */
export function watcherRequestError(v: unknown): string | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return 'not an object'
  const o = v as Record<string, unknown>
  const keys = Object.keys(o).sort().join(',')
  const isLoop = keys === 'deploy_id,requested_at,target_sha,v'
  const isDev = keys === 'deploy_id,kind,requested_at,v'
  if (!isLoop && !isDev) return 'keys must be exactly v, deploy_id, target_sha, requested_at (loop) or v, kind, deploy_id, requested_at (dev_deploy)'
  if (o.v !== 1) return 'v must be 1'
  if (typeof o.deploy_id !== 'number' || !Number.isInteger(o.deploy_id) || o.deploy_id <= 0 || o.deploy_id >= 1e12) return 'deploy_id must be a positive integer'
  if (typeof o.requested_at !== 'string' || !ISO.test(o.requested_at)) return 'requested_at must be a UTC ISO time'
  if (isLoop) {
    if (typeof o.target_sha !== 'string' || !SHA40.test(o.target_sha)) return 'target_sha must be 40 lower-case hex characters'
  } else if (o.kind !== 'dev_deploy') {
    return 'kind must be dev_deploy'
  }
  return null
}

const dir = (dataDir: string) => path.join(dataDir, WATCHER_DIR)
export const watcherRequestPath = (dataDir: string) => path.join(dir(dataDir), WATCHER_REQUEST_FILE)
export const watcherResultPath = (dataDir: string, id: number) => path.join(dir(dataDir), WATCHER_RESULTS_DIR, `${id}.json`)

/** Write the request atomically (tmp + rename): the host never sees half a file. */
export function writeWatcherRequest(dataDir: string, req: AnyWatcherRequest): void {
  fs.mkdirSync(dir(dataDir), { recursive: true })
  const f = watcherRequestPath(dataDir)
  const tmp = `${f}.${process.pid}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(req), { mode: 0o644 })
  fs.renameSync(tmp, f)
}

// ── heartbeat ─────────────────────────────────────────────────────────────────

export interface WatcherHeartbeat {
  present: boolean
  fresh: boolean
  at: string | null
  /** LOOP_DEPLOY_WATCHER is not "off" in client.conf. */
  enabled: boolean
  /** The host source folder's HEAD (the live code), when readable. */
  head: string | null
  /** owner/repo of the host source folder's origin, when reported (obj 902740). */
  origin_repo?: string | null
  update_running: boolean | null
  next_allowed_at: string | null
  last: { deploy_id: number; status: string; code: string; at: string } | null
  /** Used % of the host disk holding the state folder (obj 902830), when reported. */
  disk_used_pct?: number | null
  /** The last host disk cleanup (install/disk-cleanup.sh), numbers only (obj 902830). */
  disk_cleanup?: DiskCleanupSummary | null
}

export interface DiskCleanupSummary {
  at: string
  reason: 'timer' | 'preflight' | 'post-deploy' | 'manual' | null
  before_pct: number | null
  after_pct: number | null
  removed: number
}

const PCT = (v: unknown): number | null => (typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 100 ? v : null)
const CLEANUP_REASONS = new Set(['timer', 'preflight', 'post-deploy', 'manual'])

/** Strict parse of the heartbeat's disk_cleanup block. Null for anything off-shape. */
export function parseDiskCleanup(v: unknown): DiskCleanupSummary | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null
  const o = v as Record<string, unknown>
  if (typeof o.at !== 'string' || !ISO.test(o.at)) return null
  const removed = typeof o.removed === 'number' && Number.isInteger(o.removed) && o.removed >= 0 && o.removed < 1e6 ? o.removed : 0
  return {
    at: o.at,
    reason: typeof o.reason === 'string' && CLEANUP_REASONS.has(o.reason) ? o.reason as DiskCleanupSummary['reason'] : null,
    before_pct: PCT(o.before_pct),
    after_pct: PCT(o.after_pct),
    removed,
  }
}

const ABSENT: WatcherHeartbeat = { present: false, fresh: false, at: null, enabled: false, head: null, origin_repo: null, update_running: null, next_allowed_at: null, last: null, disk_used_pct: null, disk_cleanup: null }

/** Parse the heartbeat strictly: anything off-shape is dropped, never echoed. */
export function parseWatcherHeartbeat(text: string, now: number): WatcherHeartbeat {
  let j: Record<string, unknown>
  try {
    j = JSON.parse(text) as Record<string, unknown>
  } catch {
    return ABSENT
  }
  if (!j || typeof j !== 'object' || j.v !== 1 || typeof j.at !== 'string' || !ISO.test(j.at)) return ABSENT
  const atMs = Date.parse(j.at)
  const head = typeof j.head === 'string' && SHA40.test(j.head) ? j.head : null
  const origin_repo = typeof j.origin_repo === 'string' && REPO_RE.test(j.origin_repo) && !j.origin_repo.includes('..') ? j.origin_repo : null
  const next = typeof j.next_allowed_at === 'string' && ISO.test(j.next_allowed_at) ? j.next_allowed_at : null
  let last: WatcherHeartbeat['last'] = null
  const l = j.last as Record<string, unknown> | null
  if (l && typeof l === 'object' && Number.isInteger(l.deploy_id) && typeof l.status === 'string' && STATUSES.has(l.status)
    && typeof l.code === 'string' && CODE.test(l.code) && typeof l.at === 'string' && ISO.test(l.at)) {
    last = { deploy_id: Number(l.deploy_id), status: l.status, code: l.code, at: l.at }
  }
  return {
    present: true,
    fresh: Number.isFinite(atMs) && now - atMs < WATCHER_FRESH_MS && atMs - now < WATCHER_FRESH_MS,
    at: j.at,
    enabled: j.enabled === true,
    head,
    origin_repo,
    update_running: typeof j.update_running === 'boolean' ? j.update_running : null,
    next_allowed_at: next,
    last,
    disk_used_pct: PCT(j.disk_used_pct),
    disk_cleanup: parseDiskCleanup(j.disk_cleanup),
  }
}

export function readWatcherHeartbeat(dataDir: string, now: number = Date.now()): WatcherHeartbeat {
  try {
    const f = path.join(dir(dataDir), WATCHER_HEARTBEAT_FILE)
    if (fs.lstatSync(f).isSymbolicLink()) return ABSENT
    return parseWatcherHeartbeat(fs.readFileSync(f, 'utf8').slice(0, 8192), now)
  } catch {
    return ABSENT
  }
}

/** Why the watcher cannot take a deploy now (null = it can). Plain words, no host output. */
export function watcherUnavailable(hb: WatcherHeartbeat): { code: string; why: string } | null {
  if (!hb.present) return { code: 'watcher_missing', why: 'the host deploy watcher has never checked in (install.sh / update.sh installs it; run update.sh once on the server)' }
  if (!hb.enabled) return { code: 'watcher_off', why: 'the host deploy watcher is switched off on the server (LOOP_DEPLOY_WATCHER="off" in client.conf)' }
  if (!hb.fresh) return { code: 'watcher_stale', why: `the host deploy watcher last checked in at ${hb.at} (sudo systemctl status ok-loop-deploy.timer on the server)` }
  return null
}

// ── results ───────────────────────────────────────────────────────────────────

export interface WatcherResult {
  deploy_id: number
  status: 'deployed' | 'unchanged' | 'rolled_back' | 'rollback_failed' | 'failed'
  step: string
  code: string
  live_sha: string | null
  backup_dir: string | null
  at: string
}

/** Strict parse of a result file. Null for anything off-shape. */
export function parseWatcherResult(text: string): WatcherResult | null {
  let j: Record<string, unknown>
  try {
    j = JSON.parse(text) as Record<string, unknown>
  } catch {
    return null
  }
  if (!j || typeof j !== 'object' || j.v !== 1) return null
  const id = j.deploy_id
  if (typeof id !== 'number' || !Number.isInteger(id) || id <= 0) return null
  if (typeof j.status !== 'string' || !STATUSES.has(j.status)) return null
  if (typeof j.step !== 'string' || !STEP.test(j.step) || typeof j.code !== 'string' || !CODE.test(j.code)) return null
  if (typeof j.at !== 'string' || !ISO.test(j.at)) return null
  const live = typeof j.live_sha === 'string' && SHA40.test(j.live_sha) ? j.live_sha : null
  const backup = typeof j.backup_dir === 'string' && PLAIN_ABS.test(j.backup_dir) && !j.backup_dir.includes('..') ? j.backup_dir : null
  return { deploy_id: id, status: j.status as WatcherResult['status'], step: j.step, code: j.code, live_sha: live, backup_dir: backup, at: j.at }
}

export function readWatcherResult(dataDir: string, id: number): WatcherResult | null {
  try {
    const f = watcherResultPath(dataDir, id)
    if (fs.lstatSync(f).isSymbolicLink()) return null
    const r = parseWatcherResult(fs.readFileSync(f, 'utf8').slice(0, 4096))
    return r && r.deploy_id === id ? r : null
  } catch {
    return null
  }
}

/** Plain words for a watcher code (the app never shows host output). */
export function watcherCodeWhy(code: string): string {
  const why: Record<string, string> = {
    bad_request: 'the host deploy watcher refused the request file (not the fixed schema)',
    stale_request: 'the request was more than an hour old when the host deploy watcher read it',
    watcher_off: 'the host deploy watcher is switched off on the server',
    rate_limited: 'the host deploy watcher allows one deploy start per 10 minutes and 12 a day',
    no_public_url: 'the server has no public https address to health-check after a deploy',
    no_bare_store: 'the private code store (LOOP_DEPLOY_BARE_STORE) is missing on the server',
    app_unreachable: 'the host deploy watcher could not read the app\'s host status',
    loop_off: 'the delivery loop is switched off',
    not_loop_deploy: 'the app did not confirm this deploy as a started loop deploy of that commit',
    dev_ops_off: 'Operation Kit Dev operator tools are switched off',
    not_dev_deploy: 'the app did not confirm this deploy as a started admin Dev deploy',
    no_request: 'the loop\'s deploy request file was missing on the server',
    bad_checkout: 'the app checkout path in the deploy request is not a git checkout on the server',
    runner_failed: 'the deploy runner on the server did not report an outcome',
    update_running: 'an update.sh was already running on the server (a manual or other deploy)',
    lock_busy: 'another deploy held the server\'s deploy lock',
    low_disk: 'the server did not have enough free disk space for the backup and the new images; nothing was changed',
    not_picked_up: 'the host deploy watcher did not pick up the request',
    disk_full: 'the server disk was still nearly full after the automatic cleanup (DISK_DEPLOY_BLOCK_PCT); the deploy waits for space',
  }
  return why[code] ?? `the host deploy watcher answered ${code}`
}

/**
 * Watcher refusals that will not clear by themselves (a setup or a guard problem).
 * They settle with step `preflight`, so the sweep treats them like a host preflight
 * refusal: one card line + one owner-chat line per target, and the refusal backoff
 * instead of a new attempt every couple of minutes. Everything else (rate limit, a
 * busy host, the loop switched off, the app not answering) stays a quiet retry.
 */
export const WATCHER_GUARD_CODES: ReadonlySet<string> = new Set([
  'bad_request', 'no_public_url', 'no_bare_store', 'not_loop_deploy',
  'dev_ops_off', 'not_dev_deploy', 'no_request', 'bad_checkout', 'watcher_off',
])

/**
 * Settle started watcher deploys (delivery-loop and operation-kit-dev) the watcher
 * answered WITHOUT running the deploy (no <data>/dev-ops/deploy-<id>.json, a result
 * file instead), and requests it never took. Runs before `settleDeploys`. Returns
 * the ids it settled.
 */
export function settleWatcherDeploys(db: Database.Database, dataDir: string, now: number = Date.now()): number[] {
  const rows = db.prepare(
    "SELECT id, bot_slug, user_id, username, created_at FROM dev_ops_deploys WHERE status = 'started' AND lower(bot_slug) IN ('delivery-loop', 'operation-kit-dev') ORDER BY id",
  ).all() as Array<{ id: number; bot_slug: string; user_id: number | null; username: string | null; created_at: string }>
  const out: number[] = []
  for (const row of rows) {
    if (fs.existsSync(path.join(dataDir, 'dev-ops', `deploy-${row.id}.json`))) continue // the runner ran: settleDeploys has it
    const r = readWatcherResult(dataDir, row.id)
    if (r) {
      const detail = scrub(`host deploy watcher: ${r.code}: ${watcherCodeWhy(r.code)}`, 400)
      db.prepare(`UPDATE dev_ops_deploys SET status = ?, step = ?, to_sha = ?, backup_dir = ?, detail = ?, finished_at = datetime('now') WHERE id = ? AND status = 'started'`)
        .run(r.status, r.status === 'failed' && WATCHER_GUARD_CODES.has(r.code) ? 'preflight' : r.step, r.live_sha, r.backup_dir, detail, row.id)
      if (row.bot_slug.toLowerCase() === 'operation-kit-dev') {
        writeDevOpsAudit({
          bot_slug: row.bot_slug, user_id: row.user_id, username: row.username,
          action: 'deploy_settled', target: `deploy #${row.id}`,
          outcome: r.status === 'deployed' ? 'done' : r.status === 'unchanged' ? 'no_change' : r.status === 'rolled_back' ? 'rolled_back' : 'failed',
          code: r.code, detail,
        })
      }
      out.push(row.id)
      continue
    }
    const created = Date.parse(row.created_at.replace(' ', 'T') + (row.created_at.endsWith('Z') ? '' : 'Z'))
    if (now - created < WATCHER_PICKUP_MS) continue
    let pending: AnyWatcherRequest | null = null
    try { pending = JSON.parse(fs.readFileSync(watcherRequestPath(dataDir), 'utf8')) as AnyWatcherRequest } catch { pending = null }
    if (pending?.deploy_id !== row.id) continue // taken (or another path); the runner's file or the timeout settles it
    try { fs.rmSync(watcherRequestPath(dataDir), { force: true }) } catch { /* gone */ }
    const detail = `host deploy watcher: not_picked_up: ${watcherCodeWhy('not_picked_up')} within ${WATCHER_PICKUP_MS / 60_000} minutes; nothing was changed`
    db.prepare(`UPDATE dev_ops_deploys SET status = 'failed', step = 'request', detail = ?, finished_at = datetime('now') WHERE id = ? AND status = 'started'`)
      .run(detail, row.id)
    if (row.bot_slug.toLowerCase() === 'operation-kit-dev') {
      writeDevOpsAudit({
        bot_slug: row.bot_slug, user_id: row.user_id, username: row.username,
        action: 'deploy_settled', target: `deploy #${row.id}`,
        outcome: 'failed', code: 'not_picked_up', detail,
      })
    }
    out.push(row.id)
  }
  return out
}
