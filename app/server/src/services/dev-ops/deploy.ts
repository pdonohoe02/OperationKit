/**
 * Operation Kit Dev: the standard live deploy from chat (obj 901424, scope 2;
 * host deploy watcher path since obj 902740).
 *
 * Not a hot self-deploy and never spawns a privileged docker container. Instead
 * it writes one fixed-schema request file into the app's data folder:
 *
 *   <data>/delivery-loop/deploy-request.json
 *   = {"v":1,"kind":"dev_deploy","deploy_id":<id>,"requested_at":"<UTC ISO>"}
 *
 * The host deploy watcher (`ok-loop-deploy.{path,timer,service}`,
 * `install/loop-deploy-watch.sh`, added in PR 1139) picks it up on the host,
 * cross-checks `/api/internal/delivery-loop/host-status?deploy_id=<id>` (Dev
 * operator switch on, started admin Dev deploy), and runs a private copy of
 * `host-runner.sh deploy`:
 *  1. runs `sudo env OK_DEPLOY_LOCK_HELD=1 bash <SRC>/install/update.sh --config <CONF>`
 *     — update.sh takes the pre-update backup (database, seat logins, secrets,
 *     client.conf) and tags the old images; never with --skip-cloudflare,
 *     --skip-backup or any force flag;
 *  2. waits for the app, runs install/verify.sh, then checks the public
 *     `<public url>/api/health`;
 *  3. if verify or health fails: rolls back to that backup — the old commit, the
 *     pre-update images, `install/backup.sh restore <backup> --yes`, stack up —
 *     and checks health again;
 *  4. writes the outcome to <data>/dev-ops/deploy-<id>.json (and the watcher
 *     also writes <data>/delivery-loop/results/<id>.json). When the commit is
 *     the same before and after (the code source had nothing newer) the outcome
 *     is `unchanged`, never `deployed` (obj 901479).
 *
 * `startDevDeploy` then briefly polls for the watcher to pick up the request
 * and either settle immediately (fast refusal / completion) or transition
 * `deploy-<id>.json` to `running` (update.sh in progress). `settleDeploys` (the
 * dev-ops tick, and every `dev_deploy_status` call) settles both watcher results
 * and host-runner outcome files into `dev_ops_deploys` + `dev_ops_audit`.
 */
import fs from 'fs'
import path from 'path'
import { getDb } from '../../db/index.js'
import { writeDeployLock } from '../auto-deploy.js'
import {
  buildDevDeployWatcherRequest,
  readWatcherHeartbeat,
  settleWatcherDeploys,
  watcherRequestPath,
  watcherUnavailable,
  writeWatcherRequest,
  type WatcherHeartbeat,
} from '../delivery-loop/host-watcher.js'
import { scrub, writeDevOpsAudit } from './audit.js'
import { devOpsHostConfig } from './host-exec.js'
import type { DevActor } from './merge.js'
import { notifyDeploySettled } from './deploy-notify.js'

export const DEPLOY_TIMEOUT_MS = 75 * 60_000
const COOLDOWN_MS = 2 * 60_000
const DEFAULT_WATCHER_WAIT_MS = 10_000
const DEFAULT_WATCHER_POLL_MS = 250
const TERMINAL = new Set(['deployed', 'unchanged', 'rolled_back', 'rollback_failed', 'failed'])

export interface DeployRow {
  id: number
  bot_slug: string
  user_id: number | null
  username: string | null
  status: 'started' | 'deployed' | 'unchanged' | 'rolled_back' | 'rollback_failed' | 'failed'
  step: string | null
  from_sha: string | null
  to_sha: string | null
  backup_dir: string | null
  detail: string | null
  created_at: string
  finished_at: string | null
  /** obj 902811: where this deploy was started from, so settleDeploys can report back. */
  workspace: string | null
  loop_id: number | null
  thread_id: number | null
  notified_at: string | null
}

export interface DeployStartResult {
  ok: boolean
  code:
    | 'started'
    | 'deployed'
    | 'unchanged'
    | 'rolled_back'
    | 'rollback_failed'
    | 'failed'
    | 'deploy_running'
    | 'cooldown'
    | 'host_config'
    | 'watcher_missing'
    | 'watcher_off'
    | 'watcher_stale'
    | 'update_running'
    | 'rate_limited'
    | 'request_write'
  message: string
  deploy_id?: number
  via?: 'host_watcher'
  picked_up?: boolean
  step?: string | null
  deploy?: DeployStatusView
}

export interface StartDevDeployOptions {
  /** Override heartbeat reader (defaults to reading <dataDir>/delivery-loop/host.json). */
  watcher?: () => WatcherHeartbeat
  /** How long to poll for watcher pickup / fast outcome before returning (ms). */
  waitMs?: number
  /** Poll interval (ms). */
  pollMs?: number
  /** Sleep hook (injectable for tests). */
  sleep?: (ms: number) => Promise<void>
  /**
   * obj 902811: where this deploy was asked for, so `settleDeploys` can post the
   * outcome back once. Omit any field that is not known (e.g. not asked from a
   * loop, or not asked from a side thread) — the notifier falls back cleanly.
   */
  origin?: { workspace?: string | null; loopId?: number | null; threadId?: number | null }
}

const ms = (sqlTime: string) => Date.parse(sqlTime.replace(' ', 'T') + (sqlTime.endsWith('Z') ? '' : 'Z'))

/** The exact command the host runs. Shown to the person; asserted by tests. */
export function updateCommand(srcDir: string, configPath: string): string {
  return `sudo bash ${srcDir}/install/update.sh --config ${configPath}`
}

function toDeployStatusView(r: DeployRow): DeployStatusView {
  return {
    id: r.id, status: r.status, ...deployOutcome(r), step: r.step, from_sha: r.from_sha, to_sha: r.to_sha, backup_dir: r.backup_dir,
    message: r.detail ? r.detail.slice(0, 1500) : null,
    new_code_live: r.status === 'deployed' && !!r.to_sha && r.from_sha !== r.to_sha, started_at: r.created_at, finished_at: r.finished_at,
  }
}

export async function startDevDeploy(
  actor: DevActor,
  note: string,
  now: () => number = Date.now,
  opts: StartDevDeployOptions = {},
): Promise<DeployStartResult> {
  const db = getDb()
  const audit = (r: DeployStartResult) => {
    writeDevOpsAudit({
      bot_slug: actor.botSlug, user_id: actor.userId, username: actor.username, action: 'deploy',
      target: r.deploy_id ? `deploy #${r.deploy_id}` : null,
      outcome: r.ok
        ? (r.code === 'deployed' ? 'done' : r.code === 'unchanged' ? 'no_change' : 'started')
        : (r.code === 'request_write' || r.code === 'failed' || r.code === 'rolled_back' || r.code === 'rollback_failed' ? 'failed' : 'refused'),
      code: r.code,
      detail: note ? `${r.message} Note: ${note}` : r.message,
    })
    return r
  }
  const hc = devOpsHostConfig()
  if (!hc.ok) return audit({ ok: false, code: 'host_config', message: hc.error })

  settleDeploys(now)
  const running = db.prepare("SELECT id, created_at FROM dev_ops_deploys WHERE status = 'started' ORDER BY id DESC LIMIT 1").get() as { id: number; created_at: string } | undefined
  if (running) return audit({ ok: false, code: 'deploy_running', message: `Deploy #${running.id} is still running. Ask for the deploy status.` })
  const last = db.prepare('SELECT created_at FROM dev_ops_deploys ORDER BY id DESC LIMIT 1').get() as { created_at: string } | undefined
  if (last && now() - ms(last.created_at) < COOLDOWN_MS) {
    return audit({ ok: false, code: 'cooldown', message: 'A deploy finished moments ago; wait two minutes before the next one.' })
  }

  const { srcDir, configPath, dataDir: dir, healthUrl } = hc.config
  const hb = (opts.watcher ?? (() => readWatcherHeartbeat(dir, now())))()
  const unavail = watcherUnavailable(hb)
  if (unavail) {
    return audit({
      ok: false,
      code: unavail.code as 'watcher_missing' | 'watcher_off' | 'watcher_stale',
      message: `Cannot start a deploy: ${unavail.why}.`,
    })
  }
  if (hb.update_running === true) {
    return audit({
      ok: false,
      code: 'update_running',
      message: 'An update.sh is already running on the server right now (a manual or other deploy). Wait for it to finish and check deploy status.',
    })
  }
  if (hb.next_allowed_at && Date.parse(hb.next_allowed_at) > now()) {
    return audit({
      ok: false,
      code: 'rate_limited',
      message: `The host deploy watcher allows the next deploy start at ${hb.next_allowed_at} (one deploy per 10 minutes, up to 12 a day).`,
    })
  }

  const origin = opts.origin ?? {}
  const id = Number(db.prepare("INSERT INTO dev_ops_deploys (bot_slug, user_id, username, status, step, detail, workspace, loop_id, thread_id) VALUES (?, ?, ?, 'started', 'starting', ?, ?, ?, ?)")
    .run(actor.botSlug, actor.userId, actor.username, scrub(note, 500), origin.workspace ?? null, origin.loopId ?? null, origin.threadId ?? null).lastInsertRowid)
  try {
    writeWatcherRequest(dir, buildDevDeployWatcherRequest(id, now()))
    db.prepare("UPDATE dev_ops_deploys SET step = 'requested' WHERE id = ? AND status = 'started'").run(id)
  } catch (err) {
    const why = scrub(`Could not write deploy-request.json for the host deploy watcher: ${(err as Error).message}`, 400) ?? 'Could not write deploy-request.json.'
    db.prepare("UPDATE dev_ops_deploys SET status = 'failed', step = 'request', detail = ?, finished_at = datetime('now') WHERE id = ?").run(why, id)
    return audit({ ok: false, code: 'request_write', deploy_id: id, message: why })
  }
  writeDeployLock(`operation-kit-dev deploy #${id}`)

  // Poll briefly for the host watcher (ok-loop-deploy.path) to pick up deploy-request.json
  // and either settle immediately (fast refusal / fast finish) or begin running update.sh.
  const envWait = process.env.CC_DEV_DEPLOY_WAIT_MS
  const waitMs = opts.waitMs ?? (envWait != null && envWait !== '' ? Math.max(0, Number(envWait) || 0) : DEFAULT_WATCHER_WAIT_MS)
  const pollMs = Math.max(10, opts.pollMs ?? DEFAULT_WATCHER_POLL_MS)
  const sleep = opts.sleep ?? ((t: number) => new Promise<void>(resolve => setTimeout(resolve, t)))
  const deadline = Date.now() + waitMs
  const reqPath = watcherRequestPath(dir)
  let runningStep: string | null = null
  for (;;) {
    settleDeploys(now)
    const row = db.prepare('SELECT * FROM dev_ops_deploys WHERE id = ?').get(id) as DeployRow | undefined
    if (row && row.status !== 'started') {
      const view = toDeployStatusView(row)
      const ok = row.status === 'deployed' || row.status === 'unchanged'
      return audit({
        ok,
        code: row.status,
        deploy_id: id,
        via: 'host_watcher',
        picked_up: true,
        step: row.step,
        deploy: view,
        message: `Deploy #${id} (${row.status}): ${view.outcome}${row.detail ? ` ${row.detail.slice(0, 300)}` : ''}`,
      })
    }
    const f = readStatusFile(dir, id)
    if (f && f.state === 'running') {
      runningStep = f.step ?? 'update'
      if (row && runningStep !== row.step) db.prepare('UPDATE dev_ops_deploys SET step = ? WHERE id = ?').run(runningStep, id)
      break
    }
    if (Date.now() >= deadline) break
    await sleep(Math.min(pollMs, Math.max(10, deadline - Date.now())))
  }

  const pickedUp = runningStep != null || !fs.existsSync(reqPath)
  const message = runningStep != null
    ? `Deploy #${id} picked up by the host deploy watcher (step: ${runningStep}): \`${updateCommand(srcDir, configPath)}\` (backup first), then verify.sh and ${healthUrl}; it rolls back to the backup on its own if either fails. The app restarts during it, so chat drops for a minute or two. Ask me for the deploy status afterwards.`
    : `Deploy #${id} queued for the host deploy watcher (\`${updateCommand(srcDir, configPath)}\` with backup, verify.sh and ${healthUrl}; automatic rollback on failure). The watcher picks up deploy-request.json via ok-loop-deploy.path (or within a minute via ok-loop-deploy.timer), and the app restarts during it so chat drops briefly. Ask me for the deploy status afterwards.`
  return audit({
    ok: true,
    code: 'started',
    deploy_id: id,
    via: 'host_watcher',
    picked_up: pickedUp,
    step: runningStep ?? 'requested',
    message,
  })
}

/** Why a merged PR can be missing: the server pulls from its own code source, not from where the PR merged. */
export const NO_CHANGE_HINT = 'If a merged pull request was expected, it has not reached that source yet: an install that pulls from a synced copy of the repo gets it only after the open "Sync from upstream" pull request there is merged.'

interface StatusFile {
  state?: string
  step?: string
  message?: string
  from_sha?: string
  to_sha?: string
  source?: string
  backup_dir?: string
  log_tail?: string
}

function readStatusFile(dataDir: string, id: number): StatusFile | null {
  try {
    return JSON.parse(fs.readFileSync(path.join(dataDir, 'dev-ops', `deploy-${id}.json`), 'utf8')) as StatusFile
  } catch {
    return null
  }
}

function dataDir(): string {
  const hc = devOpsHostConfig()
  return hc.ok ? hc.config.dataDir : (process.env.CC_DEV_OPS_DATA_DIR || '/app/data')
}

/** Turn finished host runs (and watcher refusals / unpicked requests) into rows + audit. Returns the ids it settled. */
export function settleDeploys(now: () => number = Date.now): number[] {
  const db = getDb()
  const dir = dataDir()
  const watcherSettled = settleWatcherDeploys(db, dir, now())
  const rows = db.prepare("SELECT * FROM dev_ops_deploys WHERE status = 'started' ORDER BY id").all() as DeployRow[]
  const settled: number[] = [...watcherSettled]
  for (const row of rows) {
    const f = readStatusFile(dir, row.id)
    let status: DeployRow['status'] | null = null
    let detail = ''
    if (f && TERMINAL.has(String(f.state))) {
      status = f.state as DeployRow['status']
      // Same commit before and after is never "deployed", whatever the runner called it.
      const sameSha = !!f.from_sha && f.from_sha !== 'unknown' && f.from_sha === f.to_sha
      if (status === 'deployed' && sameSha) {
        status = 'unchanged'
        f.message = `nothing new to deploy: the server was already on ${f.from_sha} and its code source has nothing newer. No new code went live. (${f.message ?? ''})`
      }
      if (status === 'unchanged') f.message = `${f.message ?? ''}. ${NO_CHANGE_HINT}`
      detail = `${f.message ?? ''}${f.log_tail ? `\n--- log tail ---\n${f.log_tail.slice(-2500)}` : ''}`
    } else if (now() - ms(row.created_at) > DEPLOY_TIMEOUT_MS) {
      status = 'failed'
      detail = `No outcome from the host after ${DEPLOY_TIMEOUT_MS / 60_000} minutes${f?.step ? ` (last step: ${f.step})` : ''}.`
    } else {
      if (f?.step && f.step !== row.step) db.prepare('UPDATE dev_ops_deploys SET step = ? WHERE id = ?').run(f.step, row.id)
      continue
    }
    const clean = scrub(detail, 4000)
    db.prepare(`UPDATE dev_ops_deploys SET status = ?, step = ?, from_sha = ?, to_sha = ?, backup_dir = ?, detail = ?, finished_at = datetime('now') WHERE id = ?`)
      .run(status, f?.step ?? row.step, f?.from_sha ?? null, f?.to_sha ?? null, f?.backup_dir ?? null, clean, row.id)
    writeDevOpsAudit({
      bot_slug: row.bot_slug, user_id: row.user_id, username: row.username, action: 'deploy_settled', target: `deploy #${row.id}`,
      outcome: status === 'deployed' ? 'done' : status === 'unchanged' ? 'no_change' : status === 'rolled_back' ? 'rolled_back' : 'failed', code: status,
      detail: f?.message ?? clean,
    })
    settled.push(row.id)
  }
  // obj 902811: post the outcome back once (claim-then-post, so a restart never
  // double-posts). Never lets a notify failure stop a deploy from settling —
  // every row above is already written by the time this runs.
  for (const id of settled) {
    try {
      const fresh = db.prepare('SELECT * FROM dev_ops_deploys WHERE id = ?').get(id) as DeployRow | undefined
      if (fresh) notifyDeploySettled(db, fresh, deployOutcome(fresh).outcome)
    } catch (err) {
      console.warn(`[dev-ops] deploy #${id} settle-notify failed:`, (err as Error).message)
    }
  }
  return settled
}

export interface DeployStatusView {
  id: number
  status: string
  /** Did the code move? false = the deploy ran and nothing changed. null = not known (running, or no shas). */
  changed: boolean | null
  /** The real outcome in plain words (obj 901495). */
  outcome: string
  step: string | null
  from_sha: string | null
  to_sha: string | null
  backup_dir: string | null
  message: string | null
  /** True only when the commit really moved. */
  new_code_live: boolean
  started_at: string
  finished_at: string | null
}

const USABLE_SHA = /^[0-9a-f]{7,64}$/i

/**
 * What a deploy row really means (obj 901495). A deploy that ends `deployed`
 * with the same commit before and after did NOT ship anything: update.sh ran
 * clean, but the repo it pulls from had nothing new. That is said in words, so
 * "the deploy succeeded" is never read as "the change is live".
 */
export function deployOutcome(r: Pick<DeployRow, 'status' | 'from_sha' | 'to_sha'>): { changed: boolean | null; outcome: string } {
  const from = (r.from_sha || '').trim()
  const to = (r.to_sha || '').trim()
  const known = USABLE_SHA.test(from) && USABLE_SHA.test(to)
  const s = (sha: string) => sha.slice(0, 12)
  switch (r.status) {
    case 'started':
      return { changed: null, outcome: 'Deploy still running; nothing is confirmed yet.' }
    case 'deployed':
      if (!known) return { changed: null, outcome: 'Deploy ran and the checks passed, but the commit before and after was not recorded: compare the live commit yourself.' }
      return from === to
        ? { changed: false, outcome: `Deploy ran, nothing changed: commit ${s(to)} before and after. The repo this server updates from had nothing new.` }
        : { changed: true, outcome: `Deployed: the code moved from ${s(from)} to ${s(to)}. Confirm the live commit matches ${s(to)}.` }
    case 'unchanged':
      return { changed: false, outcome: `Nothing new to deploy: commit ${known ? s(to) : to} before and after. The code source had nothing new.` }
    case 'rolled_back':
      return { changed: false, outcome: `Deploy failed and was rolled back${USABLE_SHA.test(from) ? ` to ${s(from)}` : ''}: nothing new is live.` }
    case 'rollback_failed':
      return { changed: null, outcome: 'Deploy failed and the rollback did not bring the site back: it needs a person.' }
    default:
      return { changed: known ? from !== to : null, outcome: 'Deploy failed: nothing new is confirmed live.' }
  }
}

export function deployStatus(limit = 3, now: () => number = Date.now): DeployStatusView[] {
  settleDeploys(now)
  const rows = getDb().prepare('SELECT * FROM dev_ops_deploys ORDER BY id DESC LIMIT ?').all(Math.max(1, Math.min(10, limit))) as DeployRow[]
  return rows.map(toDeployStatusView)
}
