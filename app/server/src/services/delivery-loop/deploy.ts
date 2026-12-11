/**
 * Delivery loop: the serial host deploy (obj 902598).
 *
 * Reuses the Operation Kit Dev host path (services/dev-ops/deploy.ts +
 * host-exec.ts + host-runner.sh): a detached privileged helper on the host
 * runs host-runner.sh `loop-deploy`, which writes its outcome to
 * <data>/dev-ops/deploy-<id>.json; `settleDeploys` (unchanged) turns that into
 * the `dev_ops_deploys` row. Loop deploys are rows with bot_slug
 * `delivery-loop`, so the existing "one deploy at a time" rule covers Dev's
 * chat deploys and the loop together, and the host runner takes the same
 * deploy.lock as `deploy`.
 *
 * One deploy at a time; merges made while one runs coalesce: the next deploy
 * targets the NEWEST merge the loop made that is not deployed yet.
 *
 * Before the host is asked (refusals change nothing):
 *  - no deploy running, the two-minute cooldown, and the shared deploy-lock
 *    window (auto-deploy / chat deploy) are respected;
 *  - the target is on main;
 *  - ride-along: every commit on main's first-parent line between the live
 *    commit and the target is a merge this loop made, or the merge of a PR with
 *    a recorded independent PASS for its final head. Anything else refuses.
 *  - no update.sh is running on the host right now (a person's manual update):
 *    wait;
 *  - read-only foreign-key preflight (`PRAGMA foreign_key_check`): no miss
 *    beyond `delivery_loop_fk_known`.
 *  - the target is fetched into the app's OWN project checkout
 *    (`workspace_repos.repo_path` of the loop repo, else CC_REPO_DIR), server
 *    side with the card's fetch credential (`bestEffortFetch`: token through a
 *    credential helper, never in argv), and must be there; else wait. The host
 *    has no GitHub credential for the private repo, so it fetches the target
 *    from that checkout's HOST path (`toHostPath`) into the bare store.
 * The host repeats the ride-along and FK checks, then fast-forwards the bare
 * store, runs update.sh against it, post-checks, and rolls back on any failure.
 * A host refusal before anything changed (lock / update.sh running, every
 * preflight) puts the merges back for a later try.
 *
 * Two ways to reach the host (obj 902638). When the host deploy watcher
 * (install/loop-deploy-watch.sh, a root systemd unit install.sh / update.sh put
 * there) has a fresh heartbeat, the app only writes the fixed-schema request file
 * `<data>/delivery-loop/deploy-request.json` and the watcher runs the same
 * host-runner `loop-deploy` steps on the host (host-watcher.ts). That works with
 * HOST_RUNNER off. Otherwise the privileged helper runs them, as before; with the
 * runner off AND no watcher the deploy refuses `host_runner_off` and says why.
 */
import fs from 'fs'
import path from 'path'
import { execFileSync } from 'child_process'
import type Database from 'better-sqlite3'
import type { ExecFn } from '../ci-green-gate-decide.js'
import { settleDeploys, DEPLOY_TIMEOUT_MS } from '../dev-ops/deploy.js'
import { devOpsHostConfig, HOST_RUNNER_OFF_CODE, HOST_RUNNER_OFF_WHY, isHostRunnerOffRefusal, runOnHost, type HostConfig } from '../dev-ops/host-exec.js'
import { scrub } from '../dev-ops/audit.js'
import { DEPLOY_DEBOUNCE_MS, deployLockAgeMs, writeDeployLock } from '../auto-deploy.js'
import { fkNewMisses, isPublicRepo, parseFkKnown, type DeliveryLoopSettings } from './settings.js'
import { getReview, readPrFiles, reviewHead, reviewIsCurrent, reviewReason, storeReviewError } from './review.js'
import { loadReservedPrs, reservedPrMatch } from '../grant-merge.js'
import { SELF_DEPLOY_REPO_DIR } from '../auto-deploy.js'
import { bestEffortFetch, resolveGitFetchToken } from '../repo-git-auth.js'
import { resolveHostPathMap, toHostPath } from '../session-jail.js'
import { buildWatcherRequest, readWatcherHeartbeat, settleWatcherDeploys, watcherUnavailable, writeWatcherRequest, type WatcherHeartbeat } from './host-watcher.js'
import { countChecks } from '../dev-ops/end-state.js'
import { raiseRideAlongDecision, rideAlongHoldState } from './ride-along-hold.js'

export const LOOP_DEPLOY_BOT = 'delivery-loop'
export const DEFAULT_BARE_STORE = '/opt/operationkit-private.git'
const COOLDOWN_MS = 2 * 60_000
/** Failed before anything on the host changed (main in the bare store never moved, update.sh never ran): worth another try. */
export const RETRYABLE_STEPS = new Set(['spawn', 'request', 'lock', 'preflight'])
const SHA40 = /^[0-9a-f]{40}$/
const PLAIN_ABS = /^\/[A-Za-z0-9._/-]+$/
const plainAbs = (p: string) => PLAIN_ABS.test(p) && !p.split('/').includes('..')
/** GitHub's compare API lists at most this many commits. */
const COMPARE_CAP = 250

const ms = (sqlTime: string) => Date.parse(sqlTime.replace(' ', 'T') + (sqlTime.endsWith('Z') ? '' : 'Z'))

/** Host path of the bare code store the loop fast-forwards (env `CC_DELIVERY_LOOP_BARE_STORE`). */
export function bareStorePath(env: NodeJS.ProcessEnv = process.env): string | null {
  const p = (env.CC_DELIVERY_LOOP_BARE_STORE || DEFAULT_BARE_STORE).trim()
  return /^\/[A-Za-z0-9._/-]+\.git$/.test(p) && !p.includes('..') ? p : null
}

// ── ride-along (pure + GitHub reads) ──────────────────────────────────────────

interface CompareCommit {
  sha?: string
  parents?: Array<{ sha?: string }>
}

/**
 * The first-parent line from `target` back to (not including) `live`, from a
 * compare listing. Pure. Null when the line does not reach `live` inside the
 * listing (live is not an ancestor, or the listing was cut off).
 */
export function firstParentLine(commits: readonly CompareCommit[], live: string, target: string): string[] | null {
  const bySha = new Map<string, CompareCommit>()
  for (const c of commits) if (c.sha) bySha.set(c.sha.toLowerCase(), c)
  const out: string[] = []
  let cur = target.toLowerCase()
  const stop = live.toLowerCase()
  for (let i = 0; i <= commits.length; i++) {
    if (cur === stop || stop.startsWith(cur) || cur.startsWith(stop)) return out
    const c = bySha.get(cur)
    if (!c) return null
    out.push(cur)
    const p = c.parents?.[0]?.sha
    if (!p) return null
    cur = p.toLowerCase()
  }
  return null
}

/** Commits on the line no reviewed PR accounts for. Pure. */
export function rideAlongUnknown(line: readonly string[], allowed: (sha: string) => boolean): string[] {
  return line.filter(sha => !allowed(sha))
}

export async function compareLine(exec: ExecFn, repo: string, live: string, target: string): Promise<{ ok: true; line: string[] } | { ok: false; why: string }> {
  if (live.toLowerCase() === target.toLowerCase()) return { ok: true, line: [] }
  const raw = await exec('gh', ['api', `repos/${repo}/compare/${live}...${target}`])
  const j = JSON.parse(raw) as { status?: string; ahead_by?: number; commits?: CompareCommit[] }
  if (j.status === 'identical') return { ok: true, line: [] }
  if (j.status !== 'ahead') return { ok: false, why: `the live commit ${live.slice(0, 12)} is not an ancestor of ${target.slice(0, 12)} (GitHub says ${j.status ?? 'unknown'})` }
  const commits = Array.isArray(j.commits) ? j.commits : []
  if ((j.ahead_by ?? 0) > COMPARE_CAP || commits.length >= COMPARE_CAP) return { ok: false, why: `more than ${COMPARE_CAP} commits between the live commit and the target; a person deploys this` }
  const line = firstParentLine(commits, live, target)
  return line ? { ok: true, line } : { ok: false, why: 'the first-parent line from the target does not reach the live commit' }
}

/** dev_ops_audit actions that are an Operation Kit Dev squash-merge (chat merge, merge-on-green, granted repo merge). */
export const DEV_MERGE_ACTIONS: readonly string[] = ['merge', 'merge_on_green', 'repo_merge']

/**
 * obj 902739: was PR `repo#number` squash-merged by Operation Kit Dev acting for an
 * install admin (dev_ops_audit: a merge action, outcome done, code merged, the
 * person still an admin), with every check green on the PR's final head? Those
 * merges already passed the Dev merge walls (strict CI, CLEAN, pinned head), so
 * the loop counts them as qualified. GitHub's checks are read now (any failed,
 * pending or zero checks = not qualified). Never throws.
 */
export async function devAdminMergeQualifies(db: Database.Database, exec: ExecFn, repo: string, number: number): Promise<boolean> {
  let row: unknown
  try {
    row = db.prepare(
      `SELECT 1 FROM dev_ops_audit a JOIN users u ON u.id = a.user_id
        WHERE a.action IN (${DEV_MERGE_ACTIONS.map(() => '?').join(',')}) AND a.outcome = 'done' AND a.code = 'merged'
          AND lower(a.target) = lower(?) AND u.role = 'admin' LIMIT 1`,
    ).get(...DEV_MERGE_ACTIONS, `${repo}#${number}`)
  } catch {
    return false
  }
  if (!row) return false
  try {
    const j = JSON.parse(await exec('gh', ['pr', 'view', String(number), '--repo', repo, '--json', 'state,statusCheckRollup'])) as { state?: string; statusCheckRollup?: Parameters<typeof countChecks>[0] }
    if (String(j.state ?? '').toUpperCase() !== 'MERGED') return false
    const c = countChecks(j.statusCheckRollup)
    return c.total > 0 && c.failed.length === 0 && c.pending.length === 0
  } catch {
    return false
  }
}

/** A loop merge, the merge of a PR whose final head has a recorded independent PASS, or (obj 902739) an admin Dev merge with green checks. */
export async function commitIsReviewed(db: Database.Database, exec: ExecFn, repo: string, sha: string): Promise<boolean> {
  const mine = db.prepare('SELECT 1 FROM delivery_loop_merges WHERE repo = ? AND lower(merge_sha) = ? LIMIT 1').get(repo, sha.toLowerCase())
  if (mine) return true
  try {
    const raw = await exec('gh', ['api', `repos/${repo}/commits/${sha}/pulls`])
    const prs = JSON.parse(raw) as Array<{ number?: number; merged_at?: string | null; merge_commit_sha?: string | null; head?: { sha?: string }; base?: { ref?: string } }>
    for (const pr of Array.isArray(prs) ? prs : []) {
      if (!pr.merged_at || String(pr.merge_commit_sha ?? '').toLowerCase() !== sha.toLowerCase() || pr.base?.ref !== 'main') continue
      const head = String(pr.head?.sha ?? '').toLowerCase()
      const pass = db.prepare("SELECT 1 FROM delivery_loop_reviews WHERE repo = ? AND pr_number = ? AND lower(head_sha) = ? AND verdict = 'pass'").get(repo, Number(pr.number), head)
      if (pass) return true
      if (await devAdminMergeQualifies(db, exec, repo, Number(pr.number))) return true
    }
  } catch {
    return false
  }
  return false
}

/**
 * A commit a PERSON merged (no loop merge, no stored PASS): run the loop's own
 * independent review (diff guard + model, review.ts) on that PR's final head,
 * exactly as for a PR the loop merges. True only for a stored `pass` for that
 * head. Never for an excluded / reserved PR, another base, or the public repo.
 * A `fail` or `error` keeps the commit out (the deploy refuses, as before).
 */
export async function reviewMergedPrCommit(db: Database.Database, exec: ExecFn, settings: DeliveryLoopSettings, sha: string): Promise<boolean> {
  const repo = settings.repo
  if (!repo || isPublicRepo(repo, settings.publicRepos)) return false
  let prs: Array<{ number?: number; title?: string; merged_at?: string | null; merge_commit_sha?: string | null; head?: { sha?: string }; base?: { ref?: string } }>
  try {
    prs = JSON.parse(await exec('gh', ['api', `repos/${repo}/commits/${sha}/pulls`]))
  } catch {
    return false
  }
  const pr = (Array.isArray(prs) ? prs : []).find(p => p.merged_at && String(p.merge_commit_sha ?? '').toLowerCase() === sha.toLowerCase() && p.base?.ref === 'main')
  const number = Number(pr?.number)
  const head = String(pr?.head?.sha ?? '').toLowerCase()
  if (!pr || !(number > 0) || !SHA40.test(head)) return false
  const asCard = { pr_url: `https://github.com/${repo}/pull/${number}`, pr_number: number }
  if (reservedPrMatch(asCard, settings.excluded) ?? reservedPrMatch(asCard, loadReservedPrs())) return false
  const existing = getReview(db, repo, number, head)
  if (existing && reviewIsCurrent(existing, Date.now())) return existing.verdict === 'pass'
  let row
  try {
    const files = await readPrFiles(exec, repo, number)
    row = await reviewHead(db, { repo, prNumber: number, headSha: head, title: String(pr.title ?? ''), objectiveId: null, workspace: settings.workspaces[0] ?? null, files, model: settings.reviewModel })
  } catch (err) {
    storeReviewError(db, { repo, prNumber: number, headSha: head, objectiveId: null, model: settings.reviewModel }, `the diff could not be read: ${(err as Error).message}`)
    return false
  }
  try {
    db.prepare(`INSERT INTO delivery_loop_audit (action, outcome, code, actor, repo, pr_number, head_sha, key, detail) VALUES ('review', ?, 'ride_along', 'delivery-loop', ?, ?, ?, ?, ?)`)
      .run(row.verdict, repo, number, head, `ride-along:${repo}#${number}@${head}`, scrub(`merged by a person; independent review for the deploy: ${reviewReason(row)}`, 2000))
  } catch { /* audit is best-effort */ }
  return row.verdict === 'pass'
}

// ── foreign keys (read-only) ──────────────────────────────────────────────────

/** `PRAGMA foreign_key_check`, grouped per table. Read-only. */
export function foreignKeyCounts(db: Database.Database): Record<string, number> {
  const rows = db.prepare('PRAGMA foreign_key_check').all() as Array<{ table: string }>
  const out: Record<string, number> = {}
  for (const r of rows) out[r.table] = (out[r.table] ?? 0) + 1
  return out
}

// ── the deploy start ──────────────────────────────────────────────────────────

export interface PendingMerge {
  id: number
  repo: string
  pr_number: number
  objective_id: number | null
  head_sha: string
  merge_sha: string | null
}

export type LoopDeployStart =
  | { action: 'nothing'; code: string; why: string }
  | { action: 'wait'; code: string; why: string }
  | { action: 'refused'; code: string; why: string; target: string; merges: PendingMerge[] }
  | { action: 'started'; code: 'started'; deployId: number; target: string; merges: PendingMerge[]; via?: 'host_watcher' | 'host_runner' }
  | { action: 'already_live'; code: 'already_live'; target: string; merges: PendingMerge[] }
  /** obj 902739: unaccounted commits wait on ONE Needs-you decision (asked now, still open, or answered hold). Quiet: no refusal line. */
  | { action: 'held'; code: 'ride_along_asked' | 'ride_along_open' | 'ride_along_held'; why: string; target: string; merges: PendingMerge[]; decisionId: number | null }

export interface LoopDeployDeps {
  db: Database.Database
  exec: ExecFn
  settings: DeliveryLoopSettings
  now?: () => number
  /** The host's live source commit (host-runner src-info, else the app's own GIT_SHA; see resolveLiveCommit). */
  liveSha: () => Promise<string | null>
  /**
   * obj 902635: true when the Docker policy sidecar refused the host-runner
   * helper because HOST_RUNNER is off. The loop then hands the deploy to the host
   * deploy watcher when its heartbeat is fresh (obj 902638), else refuses
   * `host_runner_off` (saying why the watcher can't) instead of the vague `live_unknown`.
   */
  hostRunnerOff?: () => Promise<boolean>
  hostConfig?: () => ReturnType<typeof devOpsHostConfig>
  /** The host deploy watcher's heartbeat (obj 902638); default: read <data>/delivery-loop/host.json. */
  watcher?: () => WatcherHeartbeat
  /** Is an update.sh (or an ok-update-* unit) running on the host now? (host-runner src-info). Null = unknown. */
  updateRunning?: () => Promise<boolean | null>
  /** Fetch the target into the app's own checkout and give its host path (tests stub it). */
  prepareCheckout?: (target: string, merges: PendingMerge[]) => Promise<CheckoutReady>
  lockAgeMs?: () => number | null
  /**
   * obj 902616: a commit on the line that is no loop merge and has no stored
   * independent PASS (a PR a person merged) is given the SAME independent review
   * on its PR's final head (`reviewMergedPrCommit`). True = it passed and may
   * ride along. Absent = such a commit refuses, as before.
   */
  reviewMergedCommit?: (sha: string) => Promise<boolean>
  /**
   * obj 902739: unaccounted commits raise ONE Needs-you decision (deploy anyway /
   * hold) instead of refusing `ride_along` every pass. Absent = refuse, as before.
   */
  rideAlongDecisions?: boolean
}

/** At most this many hand-merged PRs are independently reviewed per deploy attempt. */
export const MAX_RIDE_ALONG_REVIEWS = 3

export type CheckoutReady =
  | { ok: true; dir: string; hostDir: string }
  | { ok: false; retry: boolean; code: string; why: string }

// ── the app's own checkout (where the host gets the target from) ──────────────

/** The app's checkout of the loop repo: its `workspace_repos.repo_path`, else CC_REPO_DIR. */
export function appCheckoutDir(db: Database.Database, repo: string, fallback: string = SELF_DEPLOY_REPO_DIR): string {
  try {
    const rows = db.prepare("SELECT repo_path FROM workspace_repos WHERE lower(github) = lower(?) AND repo_path IS NOT NULL AND repo_path <> '' ORDER BY id").all(repo) as Array<{ repo_path: string }>
    for (const r of rows) {
      const p = r.repo_path.trim().replace(/\/+$/, '')
      if (plainAbs(p) && fs.existsSync(p)) return p
    }
  } catch { /* fall through */ }
  return fallback
}

export interface CheckoutDeps {
  dir?: string
  env?: NodeJS.ProcessEnv
  /** Server-side fetch; returns whether it worked (bestEffortFetch). */
  fetch?: (dir: string, token: string | null) => boolean
  /** Is `sha` a commit in `dir`? */
  hasCommit?: (dir: string, sha: string) => boolean
  token?: () => string | null
}

const gitHasCommit = (dir: string, sha: string): boolean => {
  try {
    execFileSync('git', ['-c', `safe.directory=${dir}`, '-C', dir, 'cat-file', '-e', `${sha}^{commit}`], { stdio: 'ignore', timeout: 15_000 })
    return true
  } catch {
    return false
  }
}

/**
 * Get the target into the app's own checkout (server-side fetch, the card's
 * credential through a helper, never in argv) and work out the HOST path of
 * that checkout for the runner. Missing after the fetch = wait, not refuse.
 */
export function prepareAppCheckout(db: Database.Database, repo: string, target: string, merges: PendingMerge[], d: CheckoutDeps = {}): CheckoutReady {
  const dir = d.dir ?? appCheckoutDir(db, repo)
  if (!plainAbs(dir)) return { ok: false, retry: false, code: 'checkout_path', why: 'the app checkout of the repo is not a plain absolute path' }
  let hostDir: string
  try {
    hostDir = toHostPath(dir, resolveHostPathMap(d.env ?? process.env))
  } catch (err) {
    return { ok: false, retry: false, code: 'host_path_map', why: scrub((err as Error).message, 200) ?? '' }
  }
  if (!plainAbs(hostDir)) return { ok: false, retry: false, code: 'checkout_path', why: 'the host path of the app checkout is not a plain absolute path' }
  const has = d.hasCommit ?? gitHasCommit
  if (!has(dir, target)) {
    const tokenFor = d.token ?? (() => {
      const card = [...merges].reverse().find(m => m.objective_id != null)
      const row = card ? (db.prepare('SELECT workspace, assigned_user_id, created_by FROM objectives WHERE id = ?').get(card.objective_id) as { workspace: string; assigned_user_id: number | null; created_by: number | null } | undefined) : undefined
      return row ? resolveGitFetchToken(row) : resolveGitFetchToken({ workspace: '' })
    })
    let token: string | null = null
    try { token = tokenFor() } catch { token = null }
    ;(d.fetch ?? ((p, t) => bestEffortFetch(p, t)))(dir, token)
    if (!has(dir, target)) return { ok: false, retry: true, code: 'target_not_fetched', why: `${target.slice(0, 12)} is not in the app checkout ${dir} yet (the fetch did not bring it)` }
  }
  return { ok: true, dir, hostDir }
}

/** Merges this loop made that no deploy has shipped yet, oldest first. */
export function pendingMerges(db: Database.Database): PendingMerge[] {
  return db.prepare('SELECT id, repo, pr_number, objective_id, head_sha, merge_sha FROM delivery_loop_merges WHERE deploy_id IS NULL ORDER BY id').all() as PendingMerge[]
}

/** Is a deploy running, or too soon after the last one? Reads dev_ops_deploys (Dev + loop). */
export function deployBusy(db: Database.Database, now: number, lockAgeMs: number | null): { code: string; why: string } | null {
  // The newest deploy of ANY kind: a person's later deploy clears this stop.
  const lastLoop = db.prepare('SELECT status, id, bot_slug FROM dev_ops_deploys ORDER BY id DESC LIMIT 1').get() as { status: string; id: number; bot_slug: string } | undefined
  if (lastLoop?.bot_slug === LOOP_DEPLOY_BOT && lastLoop.status === 'rollback_failed') return { code: 'needs_person', why: `loop deploy #${lastLoop.id} failed and its rollback did not bring the site back; no further loop deploy until a person deploys` }
  const running = db.prepare("SELECT id FROM dev_ops_deploys WHERE status = 'started' ORDER BY id DESC LIMIT 1").get() as { id: number } | undefined
  if (running) return { code: 'deploy_running', why: `deploy #${running.id} is still running` }
  const last = db.prepare('SELECT created_at FROM dev_ops_deploys ORDER BY id DESC LIMIT 1').get() as { created_at: string } | undefined
  if (last && now - ms(last.created_at) < COOLDOWN_MS) return { code: 'cooldown', why: 'a deploy finished moments ago' }
  if (lockAgeMs != null && lockAgeMs < DEPLOY_DEBOUNCE_MS) return { code: 'deploy_lock', why: 'another deploy path wrote the shared deploy lock moments ago' }
  return null
}

/** The request file the host runner reads (no secret in it): what may ride along, the FK allowlist. */
export function requestFilePath(dataDir: string, id: number): string {
  return path.join(dataDir, 'dev-ops', `loop-deploy-${id}.request.json`)
}

/** The result of the host-runner src-info read that matters for the live commit. */
export type SourceCheckoutRead = { ok: true; head: string | null } | { ok: false; host_runner_off?: boolean }

export interface LiveCommit {
  sha: string | null
  /** Where the sha came from: the host checkout (src-info) or the app's own build (GIT_SHA). */
  source: 'src_info' | 'host_watcher' | 'git_sha' | null
  hostRunnerOff: boolean
}

/**
 * obj 902635: the live commit. The host checkout (src-info) wins; when it could
 * not be read (e.g. the host runner is off), fall back to the app's own full
 * 40-char GIT_SHA baked in at image build. Anything else = unknown. A mismatch
 * between the two is logged as a code only.
 */
export function resolveLiveCommit(src: SourceCheckoutRead, env: NodeJS.ProcessEnv = process.env, log: (line: string) => void = console.warn, watcherHead: string | null = null): LiveCommit {
  const own = String(env.GIT_SHA ?? '').trim().toLowerCase()
  const ownOk = SHA40.test(own)
  const head = src.ok ? String(src.head ?? '').trim().toLowerCase() : ''
  if (src.ok && SHA40.test(head)) {
    if (ownOk && own !== head) log('[delivery-loop] live commit: live_sha_mismatch (host checkout and GIT_SHA differ; using the host checkout)')
    return { sha: head, source: 'src_info', hostRunnerOff: false }
  }
  const off = !src.ok && src.host_runner_off === true
  // obj 902638: the host deploy watcher's heartbeat reads the same source folder HEAD.
  const w = String(watcherHead ?? '').trim().toLowerCase()
  if (SHA40.test(w)) {
    if (ownOk && own !== w) log('[delivery-loop] live commit: live_sha_mismatch (host watcher and GIT_SHA differ; using the host watcher)')
    return { sha: w, source: 'host_watcher', hostRunnerOff: off }
  }
  return { sha: ownOk ? own : null, source: ownOk ? 'git_sha' : null, hostRunnerOff: off }
}

export async function startLoopDeploy(deps: LoopDeployDeps): Promise<LoopDeployStart> {
  const { db, exec, settings } = deps
  const now = (deps.now ?? Date.now)()
  const hcEarly = (deps.hostConfig ?? devOpsHostConfig)()
  settleWatcherDeploys(db, hcEarly.ok ? hcEarly.config.dataDir : (process.env.CC_DEV_OPS_DATA_DIR || '/app/data'), now)
  settleDeploys(() => now)
  const busy = deployBusy(db, now, (deps.lockAgeMs ?? (() => deployLockAgeMs(now)))())
  if (busy) return { action: 'wait', ...busy }
  const merges = pendingMerges(db).filter(m => m.repo === settings.repo)
  if (!merges.length) return { action: 'nothing', code: 'nothing_to_deploy', why: 'no merge waiting for a deploy' }
  const withSha = merges.filter(m => m.merge_sha && SHA40.test(m.merge_sha.toLowerCase()))
  if (!withSha.length) return { action: 'wait', code: 'merge_sha_unknown', why: 'the merge commit is not known yet' }
  const target = withSha[withSha.length - 1].merge_sha!.toLowerCase()
  const refuse = (code: string, why: string): LoopDeployStart => ({ action: 'refused', code, why, target, merges })

  const hc = hcEarly
  if (!hc.ok) return refuse('host_config', hc.error)
  const bare = bareStorePath()
  if (!bare) return refuse('bare_store', 'CC_DELIVERY_LOOP_BARE_STORE is not a plain absolute path ending in .git')

  // The target must be on main (a squash merge always is; a force-push would not be).
  try {
    const raw = await exec('gh', ['api', `repos/${settings.repo}/compare/main...${target}`])
    const st = (JSON.parse(raw) as { status?: string }).status
    if (st !== 'identical' && st !== 'behind') return refuse('target_not_on_main', `${target.slice(0, 12)} is not on main (GitHub says ${st ?? 'unknown'})`)
  } catch (err) {
    return { action: 'wait', code: 'github_unreadable', why: scrub((err as Error).message, 200) ?? '' }
  }

  if ((await deps.updateRunning?.()) === true) return { action: 'wait', code: 'host_update_running', why: 'an update.sh is running on the server right now (a manual or other deploy)' }
  const runnerOff = (await deps.hostRunnerOff?.()) === true
  const live = (await deps.liveSha())?.toLowerCase() ?? ''
  if (!SHA40.test(live)) return runnerOff ? refuse(HOST_RUNNER_OFF_CODE, HOST_RUNNER_OFF_WHY) : refuse('live_unknown', 'the live commit on the host could not be read')
  let line: string[]
  try {
    const c = await compareLine(exec, settings.repo, live, target)
    if (!c.ok) {
      // The target is already in what runs: nothing to deploy for these merges.
      const back = JSON.parse(await exec('gh', ['api', `repos/${settings.repo}/compare/${target}...${live}`])) as { status?: string }
      if (back.status === 'ahead' || back.status === 'identical') return { action: 'already_live', code: 'already_live', target, merges }
      return refuse('ride_along', c.why)
    }
    line = c.line
  } catch (err) {
    return { action: 'wait', code: 'github_unreadable', why: scrub((err as Error).message, 200) ?? '' }
  }
  if (!line.length) return { action: 'already_live', code: 'already_live', target, merges }
  const unknown: string[] = []
  let reviewsLeft = MAX_RIDE_ALONG_REVIEWS
  let notReviewedYet = 0
  for (const sha of line) {
    if (await commitIsReviewed(db, exec, settings.repo, sha)) continue
    if (deps.reviewMergedCommit && reviewsLeft === 0) notReviewedYet++
    if (deps.reviewMergedCommit && reviewsLeft > 0) {
      reviewsLeft--
      let passed = false
      try { passed = await deps.reviewMergedCommit(sha) } catch { passed = false }
      if (passed) continue
    }
    unknown.push(sha)
  }
  if (unknown.length) {
    const base = `${unknown.length} commit(s) between the live ${live.slice(0, 12)} and ${target.slice(0, 12)} came from no PR this loop merged or independently passed: ${unknown.slice(0, 5).map(s => s.slice(0, 12)).join(', ')}`
    if (!deps.rideAlongDecisions) return refuse('ride_along', base)
    // Each hand-merged PR gets its independent review first (a few per pass; stored).
    if (notReviewedYet) return { action: 'wait', code: 'ride_along_reviewing', why: `${notReviewedYet} hand-merged commit(s) still waiting for their independent review (${MAX_RIDE_ALONG_REVIEWS} per pass)` }
    // obj 902739: ONE Needs-you decision for the set instead of a refusal every 30 minutes.
    const hold = rideAlongHoldState(db, settings.repo, unknown)
    if (hold.state === 'open') return { action: 'held', code: 'ride_along_open', why: `${base}; waiting on decision #${hold.decisionId} (deploy anyway / hold)`, target, merges, decisionId: hold.decisionId }
    if (hold.state === 'held') return { action: 'held', code: 'ride_along_held', why: `${base}; ${hold.answeredBy ?? 'a person'} chose Hold on decision #${hold.decisionId}`, target, merges, decisionId: hold.decisionId }
    if (hold.state === 'none') {
      const raised = raiseRideAlongDecision(db, settings, live, target, hold.remaining)
      if (!raised.ok) return refuse('ride_along', `${base}; ${raised.why}`)
      return { action: 'held', code: 'ride_along_asked', why: `${base}; asked the admin once (decision #${raised.decisionId}: deploy anyway / hold)`, target, merges, decisionId: raised.decisionId }
    }
    // state allowed: a person answered "Deploy anyway" for exactly these commits.
  }

  let fk: Record<string, number>
  try {
    fk = foreignKeyCounts(db)
  } catch (err) {
    return refuse('fk_unreadable', `the foreign-key check could not run: ${scrub((err as Error).message, 200)}`)
  }
  const fkMiss = fkNewMisses(fk, parseFkKnown(settings.fkKnown))
  if (fkMiss.length) return refuse('fk_preflight', `new foreign-key misses before the update: ${fkMiss.join(', ')}`)

  // obj 902638: the host deploy watcher, when it is there and on, takes the deploy
  // with no privileged helper. Else the helper; with the runner off and no watcher,
  // refuse with the real reason, before any fetch or deploy row (already_live above
  // still settles merges that are live).
  const hb = (deps.watcher ?? (() => readWatcherHeartbeat(hc.config.dataDir, now)))()
  const viaWatcher = watcherUnavailable(hb) === null
  if (!viaWatcher && runnerOff) return refuse(HOST_RUNNER_OFF_CODE, `${HOST_RUNNER_OFF_WHY}, and ${watcherUnavailable(hb)!.why}`)
  if (viaWatcher) {
    if (hb.update_running === true) return { action: 'wait', code: 'host_update_running', why: 'an update.sh is running on the server right now (a manual or other deploy)' }
    if (hb.next_allowed_at && Date.parse(hb.next_allowed_at) > now) return { action: 'wait', code: 'host_rate_limited', why: `the host deploy watcher allows the next deploy start at ${hb.next_allowed_at}` }
  }

  const co = await (deps.prepareCheckout ?? (async (t: string, m: PendingMerge[]) => prepareAppCheckout(db, settings.repo, t, m)))(target, merges)
  if (!co.ok) return co.retry ? { action: 'wait', code: co.code, why: co.why } : refuse(co.code, co.why)

  return launch(db, hc.config, bare, co.hostDir, target, line, settings, merges, viaWatcher ? now : null)
}

/** `watcherAt` set = hand the deploy to the host deploy watcher (request file) instead of the privileged helper. */
async function launch(db: Database.Database, hc: HostConfig, bare: string, checkoutHost: string, target: string, line: string[], settings: DeliveryLoopSettings, merges: PendingMerge[], watcherAt: number | null = null): Promise<LoopDeployStart> {
  const prs = merges.map(m => `${m.repo}#${m.pr_number}`)
  const id = Number(db.prepare("INSERT INTO dev_ops_deploys (bot_slug, status, step, detail) VALUES (?, 'started', 'starting', ?)")
    .run(LOOP_DEPLOY_BOT, scrub(`delivery loop: ${prs.join(', ')} → ${target}`, 500)).lastInsertRowid)
  db.prepare('INSERT INTO delivery_loop_deploys (deploy_id, target_sha, prs_json) VALUES (?, ?, ?)').run(id, target, JSON.stringify(prs))
  db.prepare(`UPDATE delivery_loop_merges SET deploy_id = ? WHERE deploy_id IS NULL AND id IN (${merges.map(() => '?').join(',')})`).run(id, ...merges.map(m => m.id))
  try {
    fs.mkdirSync(path.join(hc.dataDir, 'dev-ops'), { recursive: true })
    // `checkout`: the HOST path of the app's checkout, for the watcher (the helper gets it in argv).
    fs.writeFileSync(requestFilePath(hc.dataDir, id), JSON.stringify({ allowed: line, fk_known: settings.fkKnown, target, checkout: checkoutHost }), { mode: 0o644 })
    if (watcherAt != null) writeWatcherRequest(hc.dataDir, buildWatcherRequest(id, target, watcherAt))
  } catch (err) {
    db.prepare("UPDATE dev_ops_deploys SET status = 'failed', step = 'request', detail = ?, finished_at = datetime('now') WHERE id = ?").run(scrub(`could not write the deploy request: ${(err as Error).message}`, 400), id)
    return { action: 'refused', code: 'request_write', why: 'the deploy request file could not be written', target, merges }
  }
  writeDeployLock(`delivery-loop deploy #${id}`)
  if (watcherAt != null) {
    db.prepare("UPDATE dev_ops_deploys SET step = 'requested' WHERE id = ? AND status = 'started'").run(id)
    return { action: 'started', code: 'started', deployId: id, target, merges, via: 'host_watcher' }
  }
  const r = await runOnHost(hc.helperImage, ['loop-deploy', hc.srcDir, hc.configPath, String(id), hc.healthUrl, hc.hostDataDir, bare, target, checkoutHost], {
    detached: true, name: `ok-dev-ops-loopdeploy-${id}`, timeoutMs: 120_000,
  })
  if (r.code !== 0) {
    const off = isHostRunnerOffRefusal(`${r.stderr}\n${r.stdout}`)
    const why = off ? HOST_RUNNER_OFF_WHY : scrub((r.stderr || r.stdout || `exit ${r.code}`).trim(), 400) ?? ''
    db.prepare("UPDATE dev_ops_deploys SET status = 'failed', step = 'spawn', detail = ?, finished_at = datetime('now') WHERE id = ?").run(why, id)
    if (off) return { action: 'refused', code: HOST_RUNNER_OFF_CODE, why, target, merges }
    return { action: 'refused', code: 'spawn_failed', why: `the deploy could not start on the host: ${why}`, target, merges }
  }
  return { action: 'started', code: 'started', deployId: id, target, merges, via: 'host_runner' }
}

// ── settling ──────────────────────────────────────────────────────────────────

export interface SettledLoopDeploy {
  deployId: number
  status: string
  step: string
  /** Failed before anything on the host changed: its merges were put back for another try. */
  retry: boolean
  target: string
  detail: string | null
  cards: number[]
}

/** Loop deploys that finished and were not reported yet. Marks them reported. */
export function takeSettledLoopDeploys(db: Database.Database, now: () => number = Date.now): SettledLoopDeploy[] {
  const hc = devOpsHostConfig()
  settleWatcherDeploys(db, hc.ok ? hc.config.dataDir : (process.env.CC_DEV_OPS_DATA_DIR || '/app/data'), now())
  settleDeploys(now)
  const rows = db.prepare(
    `SELECT d.deploy_id, d.target_sha, x.status, x.detail FROM delivery_loop_deploys d JOIN dev_ops_deploys x ON x.id = d.deploy_id
      WHERE d.reported_at IS NULL AND x.status <> 'started' ORDER BY d.deploy_id`,
  ).all() as Array<{ deploy_id: number; target_sha: string; status: string; detail: string | null }>
  const out: SettledLoopDeploy[] = []
  for (const r of rows) {
    const claimed = db.prepare("UPDATE delivery_loop_deploys SET reported_at = datetime('now') WHERE deploy_id = ? AND reported_at IS NULL").run(r.deploy_id).changes
    if (!claimed) continue
    const cards = (db.prepare('SELECT objective_id FROM delivery_loop_merges WHERE deploy_id = ? AND objective_id IS NOT NULL').all(r.deploy_id) as Array<{ objective_id: number }>).map(c => c.objective_id)
    // A deploy that changed nothing on the host (could not start, lock held or an
    // update.sh already running, any preflight refusal before the bare store's main
    // moved) puts its merges back for a later attempt. One that ran update.sh and
    // failed or rolled back does NOT: the same target is never retried on its own;
    // the next merge carries it.
    const step = (db.prepare('SELECT step FROM dev_ops_deploys WHERE id = ?').get(r.deploy_id) as { step: string | null } | undefined)?.step ?? ''
    const retry = r.status === 'failed' && RETRYABLE_STEPS.has(step)
    if (retry) db.prepare('UPDATE delivery_loop_merges SET deploy_id = NULL WHERE deploy_id = ?').run(r.deploy_id)
    out.push({ deployId: r.deploy_id, status: r.status, step, retry, target: r.target_sha, detail: r.detail, cards })
  }
  return out
}

export { DEPLOY_TIMEOUT_MS }
