/**
 * OSS sync watcher — the IO (obj 902568). Rules live in decide.ts.
 *
 * Every few minutes (tick.ts, host only) it finds the open public sync PR
 * (`sync/from-upstream`) and, when a look is due (15 min after each refresh,
 * then every 45 min while it stays blocked):
 *   1. resolves the code-scanning bot threads whose alert GitHub already marks
 *      fixed (decideThread) — logged in `oss_sync_thread_resolutions`;
 *   2. works out what still blocks the PR (blockersOf);
 *   3. files ONE Operation Kit card per distinct blocker key (blockerKey),
 *      deduped through `oss_sync_blocker_cards`.
 *
 * It never dismisses an alert, never resolves a thread for an open alert,
 * never merges / admin-merges, never changes a setting, ruleset or check. The
 * GitHub credential is the server's existing one (resolveMergeGithubAuth: the
 * server login, else the workspace's GitHub integration) — nothing new is
 * created or widened.
 *
 * Config (read at point of use, all optional):
 *   settings.oss_sync_watch_enabled  '0' = off (no row = on)
 *   CC_OSS_SYNC_PUBLIC_REPO / settings.oss_sync_public_repo / dev_ops_public_repo,
 *     else `scripts/oss-public-repo.txt` in the private checkout. None = idle.
 *   settings.oss_sync_watch_workspace (default `operationkit`; must exist)
 */
import fs from 'node:fs'
import path from 'node:path'
import type Database from 'better-sqlite3'
import type { ExecFn } from '../ci-green-gate-decide.js'
import { defaultModelIdIn } from '../model-registry.js'
import {
  blockerKey, blockersOf, buildBlockerCard, checkDue, decideThread, isCodeScanningBotThread, parseAlertNumber,
  type AlertFacts, type Blockers, type CheckFacts, type InstanceFacts, type PrFacts, type ThreadFacts, type WatchTiming, DEFAULT_TIMING,
} from './decide.js'

export const SYNC_BRANCH = 'sync/from-upstream'
export const DEFAULT_WORKSPACE = 'operationkit'
export const CARD_OWNER_BOT = 'Operation Kit'
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/

// ── config ───────────────────────────────────────────────────────────────────

function setting(db: Database.Database, key: string): string {
  try {
    const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value?: string } | undefined
    return typeof row?.value === 'string' ? row.value.trim() : ''
  } catch {
    return ''
  }
}

const repoOk = (v: string) => (REPO_RE.test(v) && !v.includes('..') ? v : '')

/** `repo: owner/name` in the private checkout's scripts/oss-public-repo.txt (stripped from the public tree). */
export function publicRepoFromFile(file: string): string {
  try {
    const m = fs.readFileSync(file, 'utf8').match(/^\s*repo:\s*(\S+)\s*$/m)
    return m ? repoOk(m[1]) : ''
  } catch {
    return ''
  }
}

export interface WatchConfig {
  publicRepo: string
  privateRepo: string
  workspace: string
}

export function watchConfig(db: Database.Database, opts: { env?: NodeJS.ProcessEnv; repoDir?: string; privateRepo?: string } = {}): { ok: true; config: WatchConfig } | { ok: false; reason: string } {
  const env = opts.env ?? process.env
  if (setting(db, 'oss_sync_watch_enabled') === '0') return { ok: false, reason: 'switched off (settings.oss_sync_watch_enabled = 0)' }
  const repoDir = opts.repoDir ?? env.CC_REPO_DIR ?? ''
  const publicRepo = repoOk((env.CC_OSS_SYNC_PUBLIC_REPO || '').trim()) || repoOk(setting(db, 'oss_sync_public_repo'))
    || repoOk((env.CC_DEV_OPS_PUBLIC_REPO || '').trim()) || repoOk(setting(db, 'dev_ops_public_repo'))
    || (repoDir ? publicRepoFromFile(path.join(repoDir, 'scripts', 'oss-public-repo.txt')) : '')
  if (!publicRepo) return { ok: false, reason: 'no public repo configured (this install has no private upstream)' }
  const workspace = setting(db, 'oss_sync_watch_workspace') || DEFAULT_WORKSPACE
  try {
    const row = db.prepare('SELECT slug FROM workspaces WHERE slug = ?').get(workspace) as { slug?: string } | undefined
    if (!row?.slug) return { ok: false, reason: `workspace ${workspace} does not exist` }
  } catch {
    return { ok: false, reason: 'workspaces table unreadable' }
  }
  const privateRepo = repoOk(opts.privateRepo ?? '') || 'the private upstream repo'
  return { ok: true, config: { publicRepo, privateRepo, workspace } }
}

// ── GitHub reads ─────────────────────────────────────────────────────────────

const lines = (s: string) => s.split('\n').map(l => l.trim()).filter(Boolean)

export async function findOpenSyncPr(exec: ExecFn, repo: string): Promise<number | null> {
  const raw = await exec('gh', ['pr', 'list', '--repo', repo, '--head', SYNC_BRANCH, '--state', 'open', '--limit', '5', '--json', 'number'])
  const rows = JSON.parse(raw || '[]') as { number?: number }[]
  const nums = rows.map(r => Number(r.number)).filter(n => Number.isInteger(n) && n > 0).sort((a, b) => b - a)
  return nums[0] ?? null
}

export async function readPr(exec: ExecFn, repo: string, n: number): Promise<PrFacts> {
  const j = JSON.parse(await exec('gh', ['api', `repos/${repo}/pulls/${n}`])) as {
    number?: number; html_url?: string; head?: { sha?: string }; mergeable?: boolean | null; mergeable_state?: string | null; merge_commit_sha?: string | null; body?: string | null
  }
  if (!j.head?.sha) throw new Error(`PR #${n} has no head sha`)
  return {
    number: Number(j.number ?? n), url: String(j.html_url ?? `https://github.com/${repo}/pull/${n}`), headSha: j.head.sha,
    mergeable: typeof j.mergeable === 'boolean' ? j.mergeable : null, mergeableState: j.mergeable_state ?? null,
    mergeCommitSha: j.merge_commit_sha ?? null, body: String(j.body ?? ''),
  }
}

const THREADS_QUERY = 'query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){reviewThreads(first:100){nodes{id isResolved isOutdated path comments(first:1){nodes{body author{login __typename}}}}}}}}'
const RESOLVE_MUTATION = 'mutation($id:ID!){resolveReviewThread(input:{threadId:$id}){thread{isResolved}}}'

export async function readThreads(exec: ExecFn, repo: string, n: number): Promise<ThreadFacts[]> {
  const [owner, name] = repo.split('/')
  const raw = await exec('gh', ['api', 'graphql', '-f', `query=${THREADS_QUERY}`, '-f', `owner=${owner}`, '-f', `name=${name}`, '-F', `number=${n}`])
  const nodes = ((JSON.parse(raw) as { data?: { repository?: { pullRequest?: { reviewThreads?: { nodes?: unknown[] } } } } }).data?.repository?.pullRequest?.reviewThreads?.nodes ?? []) as {
    id: string; isResolved: boolean; isOutdated?: boolean; path?: string | null; comments?: { nodes?: { body?: string; author?: { login?: string; __typename?: string } | null }[] }
  }[]
  return nodes.map(t => {
    const c = t.comments?.nodes?.[0]
    return { id: t.id, isResolved: !!t.isResolved, isOutdated: !!t.isOutdated, path: t.path ?? null, authorLogin: c?.author?.login ?? null, authorType: c?.author?.__typename ?? null, body: String(c?.body ?? '') }
  })
}

export function isCodeqlCheck(name: string, appSlug: string | null): boolean {
  return appSlug === 'github-advanced-security' || /^Analyze \(/.test(name) || name === 'CodeQL'
}

export async function readChecks(exec: ExecFn, repo: string, sha: string, required: string[]): Promise<CheckFacts[]> {
  const raw = await exec('gh', ['api', '--paginate', `repos/${repo}/commits/${sha}/check-runs?per_page=100`,
    '--jq', '.check_runs[]|{id,name,status,conclusion,app:(.app.slug//null)}'])
  const runs = lines(raw).map(l => JSON.parse(l) as { id: number; name: string; status: string; conclusion: string | null; app: string | null })
  const newest = new Map<string, (typeof runs)[number]>()
  for (const r of runs) { const prev = newest.get(r.name); if (!prev || r.id > prev.id) newest.set(r.name, r) }
  const req = new Set(required)
  const out: CheckFacts[] = [...newest.values()].map(r => ({ name: r.name, status: r.status, conclusion: r.conclusion, required: req.has(r.name), codeql: isCodeqlCheck(r.name, r.app) }))
  // Required status contexts (the commit-status API, not check runs).
  try {
    const st = JSON.parse(await exec('gh', ['api', `repos/${repo}/commits/${sha}/status`])) as { statuses?: { context: string; state: string }[] }
    for (const s of st.statuses ?? []) {
      if (!req.has(s.context) || newest.has(s.context)) continue
      out.push({ name: s.context, status: s.state === 'pending' ? 'pending' : 'completed', conclusion: s.state === 'success' ? 'success' : s.state === 'pending' ? null : 'failure', required: true, codeql: false })
    }
  } catch { /* statuses are an extra; check runs carry the real CI */ }
  // A required check that has not reported at all is still pending.
  for (const name of req) if (!out.some(c => c.name === name)) out.push({ name, status: 'queued', conclusion: null, required: true, codeql: false })
  return out
}

/** CodeQL finished on this head: at least one CodeQL check, every one completed. */
export function analysisComplete(checks: CheckFacts[]): boolean {
  const cq = checks.filter(c => c.codeql)
  return cq.length > 0 && cq.every(c => c.status === 'completed')
}

type RawAlert = { number?: number; state?: string; html_url?: string; rule?: { id?: string; security_severity_level?: string | null; severity?: string | null }; most_recent_instance?: { location?: { path?: string; start_line?: number } } }

export function toAlert(a: RawAlert): AlertFacts {
  return {
    number: Number(a.number), rule: String(a.rule?.id ?? 'unknown-rule'), severity: String(a.rule?.security_severity_level || a.rule?.severity || 'unknown'),
    state: String(a.state ?? ''), path: a.most_recent_instance?.location?.path ?? null, line: Number(a.most_recent_instance?.location?.start_line) || null, url: String(a.html_url ?? ''),
  }
}

export async function readPrAlerts(exec: ExecFn, repo: string, n: number): Promise<AlertFacts[]> {
  const raw = await exec('gh', ['api', '--paginate', `repos/${repo}/code-scanning/alerts?pr=${n}&state=open&per_page=100`, '--jq', '.[]'])
  return lines(raw).map(l => toAlert(JSON.parse(l) as RawAlert))
}

export async function readAlert(exec: ExecFn, repo: string, num: number): Promise<AlertFacts | null> {
  try { return toAlert(JSON.parse(await exec('gh', ['api', `repos/${repo}/code-scanning/alerts/${num}`])) as RawAlert) } catch { return null }
}

export async function readInstances(exec: ExecFn, repo: string, num: number, prNumber: number): Promise<InstanceFacts[] | null> {
  try {
    const raw = await exec('gh', ['api', '--paginate', `repos/${repo}/code-scanning/alerts/${num}/instances?ref=${encodeURIComponent(`refs/pull/${prNumber}/merge`)}&per_page=100`, '--jq', '.[]|{state,commit_sha}'])
    return lines(raw).map(l => { const j = JSON.parse(l) as { state?: string; commit_sha?: string }; return { state: String(j.state ?? ''), commitSha: j.commit_sha ?? null } })
  } catch {
    return null
  }
}

// ── one look at the PR ───────────────────────────────────────────────────────

export interface ResolvedThread { threadId: string; alertNumber: number; alertState: string; instanceStates: string[]; reason: string; headSha: string }

export interface CheckResult {
  pr: PrFacts
  blockers: Blockers
  resolved: ResolvedThread[]
  kept: { threadId: string; reason: string; alertNumber: number | null }[]
  key: string | null
  card: { filed: boolean; objectiveId: number | null; reason: string } | null
}

export interface WatchDeps {
  db: Database.Database
  exec: ExecFn
  config: WatchConfig
  requiredChecks?: (repo: string) => Promise<string[]>
  fileCard?: (db: Database.Database, input: FileCardInput) => { filed: boolean; objectiveId: number | null; reason: string }
  log?: (msg: string) => void
}

export async function checkSyncPr(deps: WatchDeps, prNumber: number, opts: { waitedMs?: number } = {}): Promise<CheckResult> {
  const { exec, db, config } = deps
  const repo = config.publicRepo
  const log = deps.log ?? ((m: string) => console.log(`[oss-sync-watch] ${m}`))
  const pr = await readPr(exec, repo, prNumber)
  const required = deps.requiredChecks ? await deps.requiredChecks(repo).catch(() => [] as string[]) : []
  const checks = await readChecks(exec, repo, pr.headSha, required)
  const complete = analysisComplete(checks)
  const threads = await readThreads(exec, repo, prNumber)

  const resolved: ResolvedThread[] = []
  const kept: CheckResult['kept'] = []
  let unresolved = 0
  for (const t of threads) {
    if (t.isResolved) continue
    if (!isCodeScanningBotThread(t)) { unresolved += 1; kept.push({ threadId: t.id, reason: 'not_code_scanning_bot', alertNumber: null }); continue }
    const num = parseAlertNumber(t.body, repo)
    const alert = num != null ? await readAlert(exec, repo, num) : null
    const instances = num != null && alert && alert.state !== 'dismissed' && complete ? await readInstances(exec, repo, num, prNumber) : null
    const v = decideThread({ thread: t, alertNumber: num, alert, instances, analysisComplete: complete, mergeCommitSha: pr.mergeCommitSha })
    if (v.action === 'resolve' && num != null && alert) {
      try {
        await exec('gh', ['api', 'graphql', '-f', `query=${RESOLVE_MUTATION}`, '-f', `id=${t.id}`])
        const rec = { threadId: t.id, alertNumber: num, alertState: alert.state, instanceStates: (instances ?? []).map(i => i.state), reason: v.reason, headSha: pr.headSha }
        resolved.push(rec)
        db.prepare('INSERT INTO oss_sync_thread_resolutions (repo, pr_number, thread_id, alert_number, alert_state, instance_states, reason, head_sha) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
          .run(repo, prNumber, t.id, num, alert.state, JSON.stringify(rec.instanceStates), v.reason, pr.headSha)
        log(`resolved thread ${t.id} on ${repo}#${prNumber}: alert #${num} state=${alert.state} instances=[${rec.instanceStates.join(',')}] (${v.reason}) head=${pr.headSha}`)
        continue
      } catch (err) {
        log(`could not resolve thread ${t.id} (alert #${num}): ${(err as Error).message.split('\n')[0]}`)
      }
    }
    unresolved += 1
    kept.push({ threadId: t.id, reason: v.action === 'keep' ? v.reason : 'resolve_failed', alertNumber: num })
  }

  const openAlerts = await readPrAlerts(exec, repo, prNumber).catch(() => [] as AlertFacts[])
  const blockers = blockersOf({ pr, unresolvedThreads: unresolved, openAlerts, checks, waitedMs: opts.waitedMs })
  if (blockers.outcome !== 'blocked') return { pr, blockers, resolved, kept, key: null, card: null }
  const key = blockerKey(blockers)
  const card = (deps.fileCard ?? fileBlockerCard)(db, { config, pr, blockers, key })
  log(`${repo}#${prNumber} blocked (key ${key.slice(0, 12)}): ${card.filed ? `filed card #${card.objectiveId}` : card.reason}`)
  return { pr, blockers, resolved, kept, key, card }
}

// ── card filing (once per key) ───────────────────────────────────────────────

export interface FileCardInput { config: WatchConfig; pr: PrFacts; blockers: Blockers; key: string; modelId?: string }

/**
 * File the card for this blocker key, once. The ledger row and the card are one
 * transaction: a key that already has a row files nothing (never re-filed while
 * that card is open, nor after it closes — a new blocker set is a new key).
 */
export function fileBlockerCard(db: Database.Database, input: FileCardInput): { filed: boolean; objectiveId: number | null; reason: string } {
  const { config, pr, blockers, key } = input
  const existing = db.prepare('SELECT objective_id FROM oss_sync_blocker_cards WHERE blocker_key = ?').get(key) as { objective_id: number | null } | undefined
  if (existing) return { filed: false, objectiveId: existing.objective_id, reason: `already filed for this blocker key (card #${existing.objective_id ?? '?'})` }
  const brief = buildBlockerCard({ publicRepo: config.publicRepo, privateRepo: config.privateRepo, pr, blockers, key })
  const project = config.privateRepo.includes('/') ? config.privateRepo.split('/')[1] : null
  const summary = JSON.stringify({ alerts: blockers.alerts.map(a => a.number), checks: blockers.failingChecks, state: blockers.mergeableState })
  const tx = db.transaction(() => {
    const ins = db.prepare('INSERT OR IGNORE INTO oss_sync_blocker_cards (blocker_key, repo, pr_number, head_sha, summary) VALUES (?, ?, ?, ?, ?)')
      .run(key, config.publicRepo, pr.number, pr.headSha, summary)
    if (ins.changes === 0) return null
    const cols = ['title', 'description', 'workspace', 'project', 'category', 'status', 'origin', 'create_pr', 'owner_bot', 'dedupe_key']
    const vals: unknown[] = [brief.title, brief.description, config.workspace, project, 'general', 'queue', 'oss-sync-watch', 1, CARD_OWNER_BOT, `oss-sync-blocker:${key}`]
    cols.push('model'); vals.push(input.modelId ?? defaultModelIdIn(db))
    const id = Number(db.prepare(`INSERT INTO objectives (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(...vals).lastInsertRowid)
    db.prepare('UPDATE oss_sync_blocker_cards SET objective_id = ? WHERE blocker_key = ?').run(id, key)
    return id
  })
  const id = tx()
  if (id == null) return { filed: false, objectiveId: null, reason: 'already filed for this blocker key' }
  return { filed: true, objectiveId: id, reason: 'filed' }
}

// ── one tick ─────────────────────────────────────────────────────────────────

export interface TickDeps {
  db: Database.Database
  now?: number
  timing?: WatchTiming
  config: WatchConfig
  exec: ExecFn
  requiredChecks?: WatchDeps['requiredChecks']
  fileCard?: WatchDeps['fileCard']
  log?: (msg: string) => void
}

export type TickResult =
  | { ran: false; reason: string; dueAt?: number }
  | { ran: true; result: CheckResult }

/** Find the open sync PR, start the clock on a new head, run a full look when due. */
export async function watchTick(d: TickDeps): Promise<TickResult> {
  const now = d.now ?? Date.now()
  const repo = d.config.publicRepo
  const n = await findOpenSyncPr(d.exec, repo)
  if (n == null) return { ran: false, reason: 'no open sync PR' }
  const pr = await readPr(d.exec, repo, n)
  const row = d.db.prepare('SELECT * FROM oss_sync_watch_state WHERE repo = ?').get(repo) as
    { pr_number: number | null; head_sha: string | null; head_seen_at: number | null; last_check_at: number | null; last_outcome: string | null } | undefined
  const samePr = row?.pr_number === n
  const state = {
    headSha: samePr ? row?.head_sha ?? null : null,
    headSeenAt: samePr ? row?.head_seen_at ?? null : null,
    lastCheckAt: samePr ? row?.last_check_at ?? null : null,
    lastOutcome: (samePr ? row?.last_outcome ?? null : null) as Blockers['outcome'] | null,
  }
  const due = checkDue(state, pr.headSha, pr.body, now, d.timing ?? DEFAULT_TIMING)
  const headSeenAt = due.headChanged || state.headSeenAt == null ? now : state.headSeenAt
  d.db.prepare(`INSERT INTO oss_sync_watch_state (repo, pr_number, head_sha, head_seen_at, last_check_at, last_outcome, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, datetime('now'))
                ON CONFLICT(repo) DO UPDATE SET pr_number = excluded.pr_number, head_sha = excluded.head_sha, head_seen_at = excluded.head_seen_at,
                  last_check_at = excluded.last_check_at, last_outcome = excluded.last_outcome, updated_at = excluded.updated_at`)
    .run(repo, n, pr.headSha, headSeenAt, due.headChanged ? null : state.lastCheckAt, due.headChanged ? null : state.lastOutcome)
  if (!due.due) return { ran: false, reason: 'not due', dueAt: due.dueAt }
  const result = await checkSyncPr({ db: d.db, exec: d.exec, config: d.config, requiredChecks: d.requiredChecks, fileCard: d.fileCard, log: d.log }, n, { waitedMs: now - headSeenAt })
  const detail = JSON.stringify({ outcome: result.blockers.outcome, waiting: result.blockers.waitingOn, resolved: result.resolved.length, key: result.key, card: result.card?.objectiveId ?? null })
  d.db.prepare('UPDATE oss_sync_watch_state SET last_check_at = ?, last_outcome = ?, last_detail = ?, updated_at = datetime(\'now\') WHERE repo = ?')
    .run(now, result.blockers.outcome, detail, repo)
  return { ran: true, result }
}
