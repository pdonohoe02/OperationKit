/**
 * OSS sync watcher rules (obj 902568): blocker detection, the dedupe key, the
 * thread-resolve decision table, the card brief and the look schedule.
 */
import { describe, it, expect } from 'vitest'
import {
  blockerKey, blockersOf, bodyReportsFindings, buildBlockerCard, checkDue, decideThread, isCodeScanningBotThread, parseAlertNumber,
  DEFAULT_TIMING, type AlertFacts, type CheckFacts, type PrFacts, type ThreadFacts,
} from './decide.js'

const REPO = 'acme/public-kit'
const pr = (over: Partial<PrFacts> = {}): PrFacts => ({
  number: 176, url: `https://github.com/${REPO}/pull/176`, headSha: 'a'.repeat(40), mergeable: true, mergeableState: 'clean', mergeCommitSha: 'm'.repeat(40), body: '', ...over,
})
const alert = (number: number, rule = 'js/sql-injection', over: Partial<AlertFacts> = {}): AlertFacts => ({
  number, rule, severity: 'high', state: 'open', path: 'app/server/src/x.ts', line: 3, url: `https://github.com/${REPO}/security/code-scanning/${number}`, ...over,
})
const check = (name: string, over: Partial<CheckFacts> = {}): CheckFacts => ({ name, status: 'completed', conclusion: 'success', required: false, codeql: false, ...over })
const thread = (over: Partial<ThreadFacts> = {}): ThreadFacts => ({
  id: 'T1', isResolved: false, isOutdated: true, path: 'a.ts', authorLogin: 'github-advanced-security', authorType: 'Bot',
  body: `## Database query built from user-controlled sources\n[Show more details](https://github.com/${REPO}/security/code-scanning/42)`, ...over,
})

describe('blockersOf — blocked / waiting / clean', () => {
  it('clean: no threads, no alerts, checks green, mergeable clean (has_hooks counts as clean)', () => {
    expect(blockersOf({ pr: pr(), unresolvedThreads: 0, openAlerts: [], checks: [check('gate', { required: true }), check('CodeQL', { codeql: true })] }).outcome).toBe('clean')
    expect(blockersOf({ pr: pr({ mergeableState: 'has_hooks' }), unresolvedThreads: 0, openAlerts: [], checks: [] }).outcome).toBe('clean')
  })
  it.each([
    ['an unresolved review thread', { unresolvedThreads: 1 }],
    ['an open code-scanning alert', { openAlerts: [alert(1)] }],
    ['a failing required check', { checks: [check('gate', { required: true, conclusion: 'failure' })] }],
    ['a cancelled CodeQL check', { checks: [check('Analyze (python)', { codeql: true, conclusion: 'cancelled' })] }],
    ['mergeable false', { pr: pr({ mergeable: false, mergeableState: 'dirty' }) }],
    ['merge state not clean', { pr: pr({ mergeableState: 'blocked' }) }],
    ['merge state behind', { pr: pr({ mergeableState: 'behind' }) }],
  ])('blocked: %s', (_why, over) => {
    const b = blockersOf({ pr: pr(), unresolvedThreads: 0, openAlerts: [], checks: [], ...over })
    expect(b.outcome).toBe('blocked')
  })
  it('a failing NON-required, non-CodeQL check alone is not a blocker (merge state decides)', () => {
    const b = blockersOf({ pr: pr(), unresolvedThreads: 0, openAlerts: [], checks: [check('optional-lint', { conclusion: 'failure' })] })
    expect(b.failingChecks).toEqual([])
    expect(b.outcome).toBe('clean')
  })
  it('waiting while a required / CodeQL check runs or GitHub is computing mergeability — never a card on a half-finished head', () => {
    expect(blockersOf({ pr: pr({ mergeableState: 'blocked' }), unresolvedThreads: 2, openAlerts: [], checks: [check('Analyze (javascript-typescript)', { codeql: true, status: 'in_progress', conclusion: null })] }).outcome).toBe('waiting')
    expect(blockersOf({ pr: pr({ mergeable: null, mergeableState: 'unknown' }), unresolvedThreads: 0, openAlerts: [], checks: [] }).outcome).toBe('waiting')
  })
  it('a required check that never finishes is a blocker after 2 hours (never silently stuck)', () => {
    const input = { pr: pr({ mergeableState: 'blocked' }), unresolvedThreads: 0, openAlerts: [], checks: [check('gate', { required: true, status: 'queued', conclusion: null })] }
    expect(blockersOf({ ...input, waitedMs: 60 * 60_000 }).outcome).toBe('waiting')
    const b = blockersOf({ ...input, waitedMs: 2 * 60 * 60_000 })
    expect(b.outcome).toBe('blocked')
    expect(b.failingChecks).toEqual(['gate (not finished after 2h)'])
  })
})

describe('blockerKey — one card per distinct blocker set', () => {
  const base = { failingChecks: ['gate', 'CodeQL'], mergeable: false as boolean | null, mergeableState: 'blocked' as string | null }
  it('same blockers → same key, in any order', () => {
    const k1 = blockerKey({ ...base, alerts: [alert(7, 'js/redos'), alert(3)] })
    const k2 = blockerKey({ ...base, failingChecks: ['CodeQL', 'gate'], alerts: [alert(3), alert(7, 'js/redos')] })
    expect(k1).toBe(k2)
    expect(k1).toMatch(/^[0-9a-f]{64}$/)
  })
  it('a new alert, a new failing check or a new merge state → a new key', () => {
    const k = blockerKey({ ...base, alerts: [alert(3)] })
    expect(blockerKey({ ...base, alerts: [alert(3), alert(9)] })).not.toBe(k)
    expect(blockerKey({ ...base, alerts: [alert(3)], failingChecks: ['gate', 'CodeQL', 'unit'] })).not.toBe(k)
    expect(blockerKey({ ...base, alerts: [alert(3)], mergeableState: 'dirty' })).not.toBe(k)
  })
  it('the alert line moving does not change the key (numbers + rules only)', () => {
    expect(blockerKey({ ...base, alerts: [alert(3, 'js/sql-injection', { line: 99 })] })).toBe(blockerKey({ ...base, alerts: [alert(3)] }))
  })
})

describe('parseAlertNumber', () => {
  it('reads the alert number from the bot link for THIS repo only', () => {
    expect(parseAlertNumber(thread().body, REPO)).toBe(42)
    expect(parseAlertNumber(thread().body, 'ACME/Public-Kit')).toBe(42)
    expect(parseAlertNumber(`https://github.com/other/repo/security/code-scanning/42`, REPO)).toBeNull()
    expect(parseAlertNumber('no link here', REPO)).toBeNull()
    expect(parseAlertNumber(`https://github.com/${REPO}/security/code-scanning/1 and https://github.com/${REPO}/security/code-scanning/2`, REPO)).toBeNull()
  })
  it('the code-scanning bot is recognised; a person or another bot is not', () => {
    expect(isCodeScanningBotThread({ authorLogin: 'github-advanced-security', authorType: 'Bot' })).toBe(true)
    expect(isCodeScanningBotThread({ authorLogin: 'github-advanced-security[bot]', authorType: 'Bot' })).toBe(true)
    expect(isCodeScanningBotThread({ authorLogin: 'github-advanced-security', authorType: 'User' })).toBe(false)
    expect(isCodeScanningBotThread({ authorLogin: 'someone', authorType: 'User' })).toBe(false)
  })
})

describe('decideThread — the resolve decision table', () => {
  const M = 'm'.repeat(40)
  const go = (over: Partial<Parameters<typeof decideThread>[0]> = {}) => decideThread({
    thread: thread(), alertNumber: 42, alert: alert(42, 'js/sql-injection', { state: 'fixed' }), instances: [{ state: 'fixed', commitSha: M }], analysisComplete: true, mergeCommitSha: M, ...over,
  })
  it('alert fixed → resolve', () => {
    expect(go()).toEqual({ action: 'resolve', reason: 'alert_fixed' })
  })
  it('alert still open globally but every instance on the PR ref (current head) fixed → resolve', () => {
    expect(go({ alert: alert(42), instances: [{ state: 'fixed', commitSha: M }, { state: 'fixed', commitSha: M }] })).toEqual({ action: 'resolve', reason: 'fixed_on_pr' })
  })
  it.each([
    ['alert open, instance on the PR open', { alert: alert(42), instances: [{ state: 'open', commitSha: M }] }, 'open_on_pr'],
    ['alert fixed but an instance on the PR ref open', { instances: [{ state: 'fixed', commitSha: M }, { state: 'open', commitSha: M }] }, 'open_on_pr'],
    ['alert dismissed', { alert: alert(42, 'js/sql-injection', { state: 'dismissed' }) }, 'alert_dismissed'],
    ['alert number unparseable', { alertNumber: null }, 'alert_unparseable'],
    ['alert unreadable', { alert: null }, 'alert_unreadable'],
    ['analysis for the current head missing / running', { analysisComplete: false }, 'analysis_missing'],
    ['instances from an older head (stale merge commit)', { alert: alert(42), instances: [{ state: 'fixed', commitSha: 'o'.repeat(40) }] }, 'analysis_missing'],
    ['alert open with no instance on the PR ref', { alert: alert(42), instances: [] }, 'alert_open'],
    ['thread already resolved', { thread: thread({ isResolved: true }) }, 'already_resolved'],
    ['thread opened by a person', { thread: thread({ authorLogin: 'reviewer', authorType: 'User' }) }, 'not_code_scanning_bot'],
  ])('%s → keep', (_why, over, reason) => {
    expect(go(over as Partial<Parameters<typeof decideThread>[0]>)).toEqual({ action: 'keep', reason })
  })
})

describe('checkDue — 15 min after a refresh, then every 30-60 min while blocked', () => {
  const H1 = '1'.repeat(40); const H2 = '2'.repeat(40)
  const t0 = 1_000_000_000
  it('a new head waits 15 minutes', () => {
    const fresh = { headSha: null, headSeenAt: null, lastCheckAt: null, lastOutcome: null }
    expect(checkDue(fresh, H1, '', t0)).toMatchObject({ due: false, headChanged: true, dueAt: t0 + 15 * 60_000 })
    const seen = { headSha: H1, headSeenAt: t0, lastCheckAt: null, lastOutcome: null }
    expect(checkDue(seen, H1, '', t0 + 14 * 60_000).due).toBe(false)
    expect(checkDue(seen, H1, '', t0 + 15 * 60_000).due).toBe(true)
  })
  it('the private check already reported findings → look at once (the oss-sync hand-off)', () => {
    const body = 'Public-tree CodeQL: 2 open findings from private PR #1109'
    expect(bodyReportsFindings(body)).toBe(true)
    expect(checkDue({ headSha: H1, headSeenAt: t0, lastCheckAt: t0, lastOutcome: 'blocked' }, H2, body, t0 + 1000).due).toBe(true)
  })
  it('blocked → again after 45 min; waiting → 5 min; clean → 2 h; a refresh restarts the clock', () => {
    expect(DEFAULT_TIMING.blockedEveryMs).toBeGreaterThanOrEqual(30 * 60_000)
    expect(DEFAULT_TIMING.blockedEveryMs).toBeLessThanOrEqual(60 * 60_000)
    const s = (o: 'blocked' | 'waiting' | 'clean') => ({ headSha: H1, headSeenAt: t0, lastCheckAt: t0 + 15 * 60_000, lastOutcome: o })
    expect(checkDue(s('blocked'), H1, '', t0 + 59 * 60_000).due).toBe(false)
    expect(checkDue(s('blocked'), H1, '', t0 + 60 * 60_000).due).toBe(true)
    expect(checkDue(s('waiting'), H1, '', t0 + 20 * 60_000).due).toBe(true)
    expect(checkDue(s('clean'), H1, '', t0 + 100 * 60_000).due).toBe(false)
    expect(checkDue(s('clean'), H1, '', t0 + 140 * 60_000).due).toBe(true)
    expect(checkDue(s('blocked'), H2, '', t0 + 60 * 60_000)).toMatchObject({ due: false, headChanged: true })
  })
})

describe('buildBlockerCard', () => {
  it('lists each alert (number, rule, severity, file, line, link), the failing checks and the head SHA, and asks for real fixes with tests', () => {
    const b = blockersOf({ pr: pr({ mergeableState: 'blocked' }), unresolvedThreads: 2, openAlerts: [alert(9, 'js/redos', { severity: 'medium', path: 'b.ts', line: 7 }), alert(3)], checks: [check('gate', { required: true, conclusion: 'failure' })] })
    const key = blockerKey(b)
    const c = buildBlockerCard({ publicRepo: REPO, privateRepo: 'acme/private-kit', pr: pr({ mergeableState: 'blocked' }), blockers: b, key })
    expect(c.title).toBe(`Unblock public sync PR #176: 2 CodeQL alerts, 1 failing check (blocker ${key.slice(0, 8)})`)
    expect(c.description).toContain(`| [#3](https://github.com/${REPO}/security/code-scanning/3) | \`js/sql-injection\` | high | \`app/server/src/x.ts\` | 3 |`)
    expect(c.description).toContain('| [#9](')
    expect(c.description.indexOf('[#3]')).toBeLessThan(c.description.indexOf('[#9]'))
    expect(c.description).toContain('- gate')
    expect(c.description).toContain('a'.repeat(40))
    expect(c.description).toContain(key)
    expect(c.description).toMatch(/real code change and a test/)
    expect(c.description).toMatch(/PR only: do not merge/)
    expect(c.description).toMatch(/Do NOT dismiss alerts/)
  })
})
