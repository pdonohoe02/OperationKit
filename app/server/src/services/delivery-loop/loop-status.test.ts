/**
 * obj 902616 — the delivery loop was switched on and did nothing for 50+ minutes
 * with nothing in the logs. These tests pin the fixes:
 *  - the GitHub credential is asked for AS the admin who switched the loop on
 *    (grantor), like the dev-ops / grant merges; no credential is a visible
 *    `github_credential_missing` status, never a silent wait;
 *  - every tick logs one line per card and keeps a `delivery_loop_status` row;
 *    the card gets ONE line when the reason changes, none while it stays the same,
 *    and a refusal / merge is not said twice;
 *  - a branch that is only behind main is updated by the loop and then merged
 *    once its new head is green and independently reviewed;
 *  - a board AI pass for an older head re-requests the review at once and says
 *    on the card whether that review started.
 */
import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest'
import os from 'os'
import path from 'path'

process.env.DB_PATH = path.join(os.tmpdir(), `cc-delivery-loop-status-${process.pid}-${Date.now()}.db`)

const authCalls: Array<Record<string, unknown>> = []
vi.mock('./github-auth.js', async importOriginal => ({
  ...(await importOriginal<typeof import('./github-auth.js')>()),
  resolveLoopGithubAuth: async (q: Record<string, unknown>) => {
    authCalls.push(q)
    return { ok: false, code: 'github_credential_missing', why: 'no usable GitHub credential: test' }
  },
}))

const { initDb, getDb } = await import('../../db/index.js')
const { runDeliveryLoopSweep, recordLoopStatus, statusLine, readLoopStatus } = await import('./sweep.js')
const { processLoopCard } = await import('./merge.js')
const { readDeliveryLoopSettings } = await import('./settings.js')
const { loopNotes } = await import('./sweep.js')
const rv = await import('./review.js')
import type { BackendResult } from '../llm-gateway/claude-cli-backend.js'
import type { LoopCard } from './merge.js'

const REPO = 'your-org/operationkit'
const HEAD = 'c'.repeat(40)
const NEW_HEAD = 'd'.repeat(40)
const OLD = 'a'.repeat(40)

beforeAll(() => {
  initDb()
  const db = getDb()
  db.prepare("INSERT INTO users (id, username, password_hash, role) VALUES (1, 'first', 'x', 'admin'), (7, 'switcher', 'x', 'admin')").run()
  db.prepare("UPDATE settings SET value = '1' WHERE key = 'delivery_loop_enabled'").run()
  db.prepare("UPDATE settings SET value = 'ops' WHERE key = 'delivery_loop_workspaces'").run()
  db.prepare("INSERT INTO setting_changes (key, old_value, new_value, actor, actor_user_id, via) VALUES ('delivery_loop_enabled', '0', '1', 'switcher', 7, 'admin-delivery-loop')").run()
})
afterEach(() => {
  rv.setDeliveryLoopReviewBackendForTests(null)
  authCalls.length = 0
  for (const t of ['delivery_loop_reviews', 'delivery_loop_merges', 'delivery_loop_audit', 'delivery_loop_status', 'activity_log']) getDb().prepare(`DELETE FROM ${t}`).run()
  getDb().prepare("UPDATE objectives SET status = 'done' WHERE status = 'review'").run()
  vi.restoreAllMocks()
})

let nextId = 700
function card(over: { pr?: number; ai_review_head_sha?: string | null } = {}): LoopCard {
  const id = nextId++
  const pr = over.pr ?? 9
  getDb().prepare(`INSERT INTO objectives (id, title, description, status, type, workspace, project, pr_url, pr_number, ai_review_verdict, ai_review_head_sha)
    VALUES (?, 'Fix x', 'small fix', 'review', 'task', 'ops', 'operationkit', ?, ?, 'pass', ?)`).run(id, `https://github.com/${REPO}/pull/${pr}`, pr, over.ai_review_head_sha ?? null)
  return getDb().prepare('SELECT * FROM objectives WHERE id = ?').get(id) as LoopCard
}
const lines = (id: number) => (getDb().prepare('SELECT title FROM activity_log WHERE objective_id = ? ORDER BY id').all(id) as Array<{ title: string }>).map(r => r.title)

/** A fake gh whose PR state can change between sweeps. */
function fakeGh(state: { mergeState: string; head: string }) {
  const calls: string[][] = []
  const exec = async (_file: string, args: string[]) => {
    calls.push(args)
    const a = args.join(' ')
    if (a.includes('--json number,url,headRefOid')) {
      return JSON.stringify({ number: 9, url: `https://github.com/${REPO}/pull/9`, headRefOid: state.head, baseRefName: 'main', state: 'OPEN', statusCheckRollup: [{ name: 'gate', status: 'COMPLETED', conclusion: 'SUCCESS' }] })
    }
    if (a.includes('--json state,mergeStateStatus,labels')) return JSON.stringify({ state: 'OPEN', mergeStateStatus: state.mergeState, labels: [], isDraft: false, baseRefName: 'main', headRefOid: state.head })
    if (a.includes('/rules/branches/')) return JSON.stringify([{ type: 'required_status_checks', parameters: { required_status_checks: [{ context: 'gate' }] } }])
    if (a.includes('update-branch')) return '{}'
    if (a.includes('/files?')) return JSON.stringify([{ filename: 'app/server/src/x.ts', status: 'modified', patch: '@@ -1 +1 @@\n-a\n+b' }])
    if (a.startsWith('pr merge')) return ''
    if (a.includes('--json state,mergeCommit')) return JSON.stringify({ state: 'MERGED', mergeCommit: { oid: 'e'.repeat(40) } })
    throw new Error(`unexpected gh ${a}`)
  }
  return { exec, calls }
}
function passBackend() {
  rv.setDeliveryLoopReviewBackendForTests(async () => ({ text: '{"verdict":"PASS","reasons":["fine"]}' }) as unknown as BackendResult)
}

describe('no silent waits (obj 902616)', () => {
  it('asks for the GitHub credential as the admin who switched the loop on; none = a visible status + one card line', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    const c = card()
    const r1 = await runDeliveryLoopSweep({ skipDeploy: true, skipCleanup: true })
    expect(authCalls[0]).toMatchObject({ workspace: 'ops', grantorUserId: 7, repo: REPO })
    expect((authCalls[0].card as { id: number }).id).toBe(c.id)
    expect(r1.cards).toEqual([expect.objectContaining({ objective_id: c.id, outcome: 'waiting', code: 'github_credential_missing', pr_number: 9 })])
    expect(log.mock.calls.map(a => String(a[0]))).toContainEqual(expect.stringMatching(new RegExp(`^\\[delivery-loop\\] card #${c.id} PR #9: waiting github_credential_missing — no usable GitHub credential`)))
    expect(lines(c.id)).toEqual([expect.stringMatching(/^Delivery loop is waiting on PR #9 \(github_credential_missing\): no usable GitHub credential/)])

    // Same reason next tick: logged again, no second card line, `since` kept.
    log.mockClear()
    const since = (readLoopStatus(getDb())[0] as { since: string }).since
    await runDeliveryLoopSweep({ skipDeploy: true, skipCleanup: true })
    expect(log.mock.calls.some(a => String(a[0]).includes(`card #${c.id} PR #9: waiting github_credential_missing`))).toBe(true)
    expect(lines(c.id)).toHaveLength(1)
    expect(readLoopStatus(getDb())[0]).toMatchObject({ objective_id: c.id, outcome: 'waiting', code: 'github_credential_missing', pr_number: 9, since })
  })

  it('a refusal or a merge is not said twice; a change of reason is one new line', () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined)
    const c = card()
    expect(recordLoopStatus(getDb(), c, { objective_id: c.id, outcome: 'waiting', code: 'ci_pending', detail: 'gate running', pr_number: 9 })).toBe(true)
    expect(recordLoopStatus(getDb(), c, { objective_id: c.id, outcome: 'waiting', code: 'ci_pending', detail: 'gate running', pr_number: 9 })).toBe(false)
    expect(recordLoopStatus(getDb(), c, { objective_id: c.id, outcome: 'refused', code: 'ci_not_green', detail: 'red', pr_number: 9 })).toBe(false)
    expect(recordLoopStatus(getDb(), c, { objective_id: c.id, outcome: 'merged', code: 'merged', pr_number: 9 })).toBe(false)
    expect(lines(c.id)).toEqual(['Delivery loop is waiting on PR #9 (ci_pending): gate running'])
    expect(readLoopStatus(getDb())[0]).toMatchObject({ outcome: 'merged', code: 'merged' })
  })

  it('statusLine names the PR, the code and the reason', () => {
    expect(statusLine({ outcome: 'skipped', code: 'excluded_pr', detail: 'PR #645 is excluded', pr_number: 645 })).toBe('Delivery loop is not handling PR #645 (excluded_pr): PR #645 is excluded')
    expect(statusLine({ outcome: 'waiting', code: 'merge_state_unknown', pr_number: 3 })).toBe('Delivery loop is waiting on PR #3 (merge_state_unknown)')
  })
})

describe('behind main: the loop updates the branch itself, then merges the new head (obj 902616)', () => {
  it('BEHIND → update-branch + a card line; next tick CLEAN at the new head → independent review → squash-merge pinned to it', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined)
    passBackend()
    const c = card()
    const st = { mergeState: 'BEHIND', head: HEAD }
    const gh = fakeGh(st)
    const r1 = await runDeliveryLoopSweep({ exec: gh.exec, skipDeploy: true, skipCleanup: true })
    expect(r1.cards[0]).toMatchObject({ outcome: 'updated', code: 'behind' })
    const upd = gh.calls.find(a => a.join(' ').includes('update-branch'))!
    expect(upd).toContain(`expected_head_sha=${HEAD}`)
    expect(lines(c.id)).toEqual([expect.stringMatching(/^Delivery loop updated PR #9 from main: the branch was behind main with no conflicts/)])

    st.mergeState = 'CLEAN'
    st.head = NEW_HEAD
    const r2 = await runDeliveryLoopSweep({ exec: gh.exec, skipDeploy: true, skipCleanup: true })
    expect(r2.cards[0]).toMatchObject({ outcome: 'merged' })
    expect(gh.calls.find(a => a[0] === 'pr' && a[1] === 'merge')).toEqual(['pr', 'merge', '9', '--squash', '--delete-branch', '--repo', REPO, '--match-head-commit', NEW_HEAD])
    expect(gh.calls.flat()).not.toContain('--admin')
    expect(getDb().prepare('SELECT verdict FROM delivery_loop_reviews WHERE head_sha = ?').get(NEW_HEAD)).toEqual({ verdict: 'pass' })
    // the merge line is the merge step's own; the status did not add a second one
    expect(lines(c.id).filter(l => /squash-merged/.test(l))).toHaveLength(1)
    expect(lines(c.id)).toHaveLength(2)
  })
})

describe('board AI pass on an older head (obj 902616)', () => {
  const s = () => readDeliveryLoopSettings(getDb())
  it('re-requests the AI review at once and says it started; nothing merged', async () => {
    passBackend()
    const c = card({ ai_review_head_sha: OLD })
    const gh = fakeGh({ mergeState: 'CLEAN', head: HEAD })
    const seen: unknown[] = []
    const r = await processLoopCard(c, s(), {
      db: getDb(), exec: gh.exec, notes: loopNotes(getDb()), reserved: [],
      requestReReview: async (_db, cc, info) => { seen.push([cc.id, info]); return { cleared: true, reviewerSessionId: 'rev-1' } },
    })
    expect(seen).toEqual([[c.id, { reviewedSha: OLD, headSha: HEAD }]])
    expect(r).toMatchObject({ outcome: 'refused', code: 'board_review_stale', head_sha: HEAD })
    expect(lines(c.id)[0]).toMatch(/a fresh AI review of the new head has started$/)
    expect(gh.calls.some(a => a[1] === 'merge')).toBe(false)
  })

  it('a review that could not start is said on the card (never a silent park)', async () => {
    const c = card({ ai_review_head_sha: OLD })
    const r = await processLoopCard(c, s(), {
      db: getDb(), exec: fakeGh({ mergeState: 'CLEAN', head: HEAD }).exec, notes: loopNotes(getDb()), reserved: [],
      requestReReview: async () => ({ cleared: true, reviewerSessionId: null, detail: 'iteration_cap' }),
    })
    expect(r.code).toBe('board_review_stale')
    expect(lines(c.id)[0]).toMatch(/requested but did not start \(iteration_cap\); the card waits in review without a verdict/)
  })
})
