/**
 * OSS sync watcher — the pure rules (obj 902568). No IO here; watch.ts gathers
 * the facts from GitHub and the DB and calls these.
 *
 * The public repo gets ONE rolling "Sync from upstream" pull request, refreshed
 * by every applicable private merge (oss-sync.yml). GitHub code scanning then
 * leaves review threads on it, and the public ruleset ("all conversations must
 * be resolved") blocks the merge until each is resolved. Before this watcher the
 * PR sat blocked for days until somebody noticed and filed a card by hand.
 *
 * Four decisions live here, each with its own test (decide.test.ts):
 *   1. blockersOf     — is the sync PR blocked, waiting, or clean?
 *   2. blockerKey     — one stable key per distinct set of blockers, so the
 *                       watcher files at most ONE card per key.
 *   3. decideThread   — may a code-scanning bot thread be resolved? ONLY when
 *                       GitHub itself says the alert is fixed. Everything else
 *                       stays for a person or a card.
 *   4. checkDue       — when to look again (15 min after a refresh, then every
 *                       30-60 min while blocked).
 * It never dismisses an alert, never merges, never changes a setting.
 */
import { createHash } from 'node:crypto'

export const CODE_SCANNING_BOT_LOGIN = 'github-advanced-security'

// ── facts (what watch.ts reads from GitHub) ──────────────────────────────────

export interface PrFacts {
  number: number
  url: string
  headSha: string
  /** GitHub's `mergeable`: null while it is still computing. */
  mergeable: boolean | null
  /** GitHub's `mergeable_state` (clean, blocked, unstable, dirty, behind, has_hooks, unknown, draft). */
  mergeableState: string | null
  /** The test-merge commit GitHub analyses for `refs/pull/<n>/merge`. */
  mergeCommitSha: string | null
  body: string
}

export interface ThreadFacts {
  id: string
  isResolved: boolean
  isOutdated: boolean
  path: string | null
  /** First comment's author login and GraphQL type (`Bot` / `User`). */
  authorLogin: string | null
  authorType: string | null
  /** First comment's body (the bot puts the alert link in it). */
  body: string
}

export interface AlertFacts {
  number: number
  rule: string
  severity: string
  /** open | fixed | dismissed (GitHub code-scanning alert state). */
  state: string
  path: string | null
  line: number | null
  url: string
}

export interface InstanceFacts {
  /** open | fixed | dismissed for this instance on the PR ref. */
  state: string
  commitSha: string | null
}

export interface CheckFacts {
  name: string
  /** queued | in_progress | completed (check runs), pending for a status context. */
  status: string
  conclusion: string | null
  required: boolean
  /** A CodeQL analysis job or GitHub's code-scanning result check. */
  codeql: boolean
}

// ── 1. blockers ──────────────────────────────────────────────────────────────

export interface Blockers {
  outcome: 'clean' | 'waiting' | 'blocked'
  /** Why `waiting` (checks still running, GitHub still computing mergeability). */
  waitingOn: string[]
  alerts: AlertFacts[]
  failingChecks: string[]
  unresolvedThreads: number
  mergeable: boolean | null
  mergeableState: string | null
}

const FAILED = new Set(['failure', 'cancelled', 'timed_out', 'action_required', 'startup_failure', 'stale'])
const MERGE_OK = new Set(['clean', 'has_hooks'])

export function checkFailed(c: CheckFacts): boolean {
  return c.status === 'completed' && FAILED.has(String(c.conclusion ?? '').toLowerCase())
}

export function checkPending(c: CheckFacts): boolean {
  return c.status !== 'completed'
}

/**
 * Blocked = any unresolved review thread, any failing / cancelled required or
 * CodeQL check, an open code-scanning alert on the PR, `mergeable` false, or a
 * `mergeable_state` that is not clean. While a required or CodeQL check is still
 * running, or GitHub has not computed mergeability yet, the answer is `waiting`:
 * the watcher looks again soon instead of filing a card on a half-finished head.
 */
/** A head still "waiting" this long is stuck, not slow: it becomes a blocker (never silently stuck). */
export const MAX_WAIT_MS = 2 * 60 * 60_000

export function blockersOf(input: { pr: PrFacts; unresolvedThreads: number; openAlerts: AlertFacts[]; checks: CheckFacts[]; waitedMs?: number }): Blockers {
  const { pr, unresolvedThreads, openAlerts, checks } = input
  const relevant = checks.filter(c => c.required || c.codeql)
  const failingChecks = [...new Set(relevant.filter(checkFailed).map(c => c.name))].sort()
  const running = [...new Set(relevant.filter(checkPending).map(c => c.name))].sort()
  const state = pr.mergeableState ? pr.mergeableState.toLowerCase() : null
  const base = { alerts: openAlerts, failingChecks, unresolvedThreads, mergeable: pr.mergeable, mergeableState: state }
  const waitingOn: string[] = running.map(n => `check ${n} still running`)
  if (pr.mergeable === null || state === null || state === 'unknown') waitingOn.push('GitHub is still computing mergeability')
  if (waitingOn.length && (input.waitedMs ?? 0) < MAX_WAIT_MS) return { outcome: 'waiting', waitingOn, ...base }
  if (waitingOn.length) {
    // Waited past MAX_WAIT_MS: a check that never finishes is a blocker too.
    const stuck = running.map(n => `${n} (not finished after ${Math.round(MAX_WAIT_MS / 3_600_000)}h)`)
    return { outcome: 'blocked', waitingOn: [], ...base, failingChecks: [...failingChecks, ...stuck].sort() }
  }
  const blocked = unresolvedThreads > 0 || openAlerts.length > 0 || failingChecks.length > 0 || pr.mergeable === false || !MERGE_OK.has(state ?? '')
  return { outcome: blocked ? 'blocked' : 'clean', waitingOn: [], ...base }
}

// ── 2. dedupe key ────────────────────────────────────────────────────────────

/**
 * sha256 over (sorted open alert numbers + sorted rule ids + sorted failing
 * check names + mergeable state). Order-independent: the same blockers in any
 * order give the same key; a new alert or a new failing check gives a new key.
 */
export function blockerKey(b: Pick<Blockers, 'alerts' | 'failingChecks' | 'mergeable' | 'mergeableState'>): string {
  const canon = {
    alerts: [...new Set(b.alerts.map(a => a.number))].sort((x, y) => x - y),
    rules: [...new Set(b.alerts.map(a => a.rule))].sort(),
    checks: [...new Set(b.failingChecks)].sort(),
    mergeable: `${b.mergeableState ?? 'null'}/${b.mergeable === null ? 'null' : String(b.mergeable)}`,
  }
  return createHash('sha256').update(JSON.stringify(canon)).digest('hex')
}

// ── 3. thread resolution ─────────────────────────────────────────────────────

/** The alert number from the bot comment's code-scanning link, only for THIS repo. */
export function parseAlertNumber(body: string, repo: string): number | null {
  const re = /https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/security\/code-scanning\/(\d+)\b/g
  let m: RegExpExecArray | null
  const found = new Set<number>()
  while ((m = re.exec(String(body ?? ''))) !== null) {
    if (m[1].toLowerCase() !== repo.toLowerCase()) continue
    found.add(Number(m[2]))
  }
  // Exactly one alert per thread; zero or several = cannot tell which, so keep it.
  return found.size === 1 ? [...found][0] : null
}

export function isCodeScanningBotThread(t: Pick<ThreadFacts, 'authorLogin' | 'authorType'>): boolean {
  const login = String(t.authorLogin ?? '').toLowerCase().replace(/\[bot\]$/, '')
  return login === CODE_SCANNING_BOT_LOGIN && (t.authorType == null || t.authorType === 'Bot')
}

export type ThreadVerdict =
  | { action: 'resolve'; reason: 'alert_fixed' | 'fixed_on_pr' }
  | { action: 'keep'; reason: 'already_resolved' | 'not_code_scanning_bot' | 'alert_unparseable' | 'alert_unreadable' | 'alert_dismissed' | 'analysis_missing' | 'open_on_pr' | 'alert_open' }

/**
 * Resolve ONLY IF GitHub says the alert is fixed: the alert's state is `fixed`,
 * or every instance on `refs/pull/<n>/merge` from the latest analysis of the
 * current head is `fixed`; AND the alert is not dismissed; AND the CodeQL
 * analysis for the current head has completed. Keep when the alert or any
 * instance on the PR ref is open, when the alert is dismissed, when its number
 * cannot be parsed, or when the analysis for the current head is missing.
 */
export function decideThread(input: {
  thread: ThreadFacts
  alertNumber: number | null
  alert: AlertFacts | null
  instances: InstanceFacts[] | null
  analysisComplete: boolean
  mergeCommitSha: string | null
}): ThreadVerdict {
  const { thread, alertNumber, alert, instances, analysisComplete, mergeCommitSha } = input
  if (thread.isResolved) return { action: 'keep', reason: 'already_resolved' }
  if (!isCodeScanningBotThread(thread)) return { action: 'keep', reason: 'not_code_scanning_bot' }
  if (alertNumber == null) return { action: 'keep', reason: 'alert_unparseable' }
  if (!alert || alert.number !== alertNumber) return { action: 'keep', reason: 'alert_unreadable' }
  if (alert.state === 'dismissed') return { action: 'keep', reason: 'alert_dismissed' }
  if (!analysisComplete) return { action: 'keep', reason: 'analysis_missing' }
  const inst = instances ?? []
  if (inst.some(i => i.state === 'open' || i.state === 'dismissed')) return { action: 'keep', reason: 'open_on_pr' }
  if (alert.state === 'fixed') return { action: 'resolve', reason: 'alert_fixed' }
  // Instances must come from the analysis of the CURRENT head's test merge.
  const current = !!mergeCommitSha && inst.length > 0 && inst.every(i => i.commitSha === mergeCommitSha)
  if (current && inst.every(i => i.state === 'fixed')) return { action: 'resolve', reason: 'fixed_on_pr' }
  if (inst.length > 0 && !current) return { action: 'keep', reason: 'analysis_missing' }
  return { action: 'keep', reason: 'alert_open' }
}

// ── 4. when to look ──────────────────────────────────────────────────────────

export interface WatchTiming {
  /** Wait after a refresh (head SHA changed) before the first look. */
  afterRefreshMs: number
  /** While blocked (a card filed or not), look again this often. 30-60 min. */
  blockedEveryMs: number
  /** While checks are still running. */
  waitingEveryMs: number
  /** A clean PR is looked at again this often (a re-run check may still fail). */
  cleanEveryMs: number
}

export const DEFAULT_TIMING: WatchTiming = {
  afterRefreshMs: 15 * 60_000,
  blockedEveryMs: 45 * 60_000,
  waitingEveryMs: 5 * 60_000,
  cleanEveryMs: 120 * 60_000,
}

/** The private public-tree CodeQL check already reported findings for this refresh (PR body). */
export function bodyReportsFindings(body: string): boolean {
  return /Public-tree CodeQL: \d+ open findings/.test(String(body ?? ''))
}

export interface WatchState {
  headSha: string | null
  headSeenAt: number | null
  lastCheckAt: number | null
  lastOutcome: Blockers['outcome'] | null
}

/**
 * Is a full check due now? A new head starts the clock: 15 minutes after the
 * refresh (at once when the private check already reported findings, the
 * hand-off from oss-sync.yml), then by the last outcome.
 */
export function checkDue(state: WatchState, curHead: string, prBody: string, now: number, t: WatchTiming = DEFAULT_TIMING): { due: boolean; headChanged: boolean; dueAt: number } {
  const headChanged = state.headSha !== curHead
  const seenAt = headChanged || state.headSeenAt == null ? now : state.headSeenAt
  const first = seenAt + (bodyReportsFindings(prBody) ? 0 : t.afterRefreshMs)
  if (headChanged || state.lastCheckAt == null || state.lastCheckAt < seenAt) return { due: now >= first, headChanged, dueAt: first }
  const every = state.lastOutcome === 'blocked' ? t.blockedEveryMs : state.lastOutcome === 'waiting' ? t.waitingEveryMs : t.cleanEveryMs
  const dueAt = Math.max(first, state.lastCheckAt + every)
  return { due: now >= dueAt, headChanged, dueAt }
}

// ── card brief ───────────────────────────────────────────────────────────────

export interface CardBrief { title: string; description: string }

const md = (s: unknown) => String(s ?? '').replace(/[\r\n]+/g, ' ').replace(/\|/g, '\\|')

/** The one card filed for a blocker key: exact alerts, failing checks, head SHA. */
export function buildBlockerCard(input: { publicRepo: string; privateRepo: string; pr: PrFacts; blockers: Blockers; key: string }): CardBrief {
  const { publicRepo, privateRepo, pr, blockers: b, key } = input
  const parts: string[] = []
  if (b.alerts.length) parts.push(`${b.alerts.length} CodeQL alert${b.alerts.length === 1 ? '' : 's'}`)
  if (b.failingChecks.length) parts.push(`${b.failingChecks.length} failing check${b.failingChecks.length === 1 ? '' : 's'}`)
  if (!parts.length && b.unresolvedThreads) parts.push(`${b.unresolvedThreads} open review thread${b.unresolvedThreads === 1 ? '' : 's'}`)
  if (!parts.length) parts.push(`merge state ${b.mergeableState ?? 'unknown'}`)
  const title = `Unblock public sync PR #${pr.number}: ${parts.join(', ')} (blocker ${key.slice(0, 8)})`
  const lines: string[] = [
    `The public sync pull request ${pr.url} (${publicRepo}, branch sync/from-upstream) is blocked, found by the OSS sync watcher.`,
    '',
    `- Head SHA: \`${pr.headSha}\``,
    `- Mergeable: ${b.mergeable === null ? 'unknown' : String(b.mergeable)} · merge state: \`${b.mergeableState ?? 'unknown'}\``,
    `- Unresolved review threads: ${b.unresolvedThreads}`,
    `- Blocker key: \`${key}\``,
    '',
  ]
  if (b.alerts.length) {
    lines.push('### CodeQL alerts open on the PR', '', '| alert | rule | severity | file | line |', '|---|---|---|---|---|')
    for (const a of [...b.alerts].sort((x, y) => x.number - y.number)) {
      lines.push(`| [#${a.number}](${a.url}) | \`${md(a.rule)}\` | ${md(a.severity)} | \`${md(a.path ?? '')}\` | ${a.line ?? ''} |`)
    }
    lines.push('')
  }
  if (b.failingChecks.length) {
    lines.push('### Failing checks on the head', '', ...b.failingChecks.map(c => `- ${md(c)}`), '')
  }
  lines.push(
    '### What to do',
    '',
    `1. Fix each finding with a real code change and a test, in ${privateRepo} (the public tree is assembled from it; never edit the public repo).`,
    '2. Open ONE pull request in the private repo. PR only: do not merge it, do not deploy, do not push to the public repo.',
    '3. Do NOT dismiss alerts, add suppressions, relax CodeQL queries or config, or resolve review threads by hand. The watcher resolves a thread only after GitHub marks its alert fixed.',
    '4. After your PR merges, the sync refreshes the public PR and the watcher re-checks it. The public merge stays a deliberate normal merge by a person or bot once it is clean.',
    '',
    'Filed once for this blocker key; a new alert or a new failing check gets its own card.',
  )
  return { title, description: lines.join('\n') }
}
