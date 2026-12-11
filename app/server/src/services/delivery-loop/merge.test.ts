/**
 * obj 902598 — the delivery loop's merge rules.
 *  - decideLoopMerge (pure): pending waits; red / neutral / non-CLEAN / hold /
 *    draft / not main / a FAIL for this head refuse; BEHIND updates the branch;
 *    no verdict for this head reviews first; only a PASS for THIS head merges.
 *  - precheckLoopCard: excluded PRs (645, 961, public 176), the reserved list,
 *    the public repo, another repo, a workspace that is off, and the grant-merge
 *    precheck (project, production issue, no pass) refuse before any GitHub call.
 *  - processLoopCard end to end on a fake `gh`: the merge is `--squash
 *    --match-head-commit <reviewed sha>`, never --admin or --auto; a FAIL says
 *    so once on the card and merges nothing.
 */
import { describe, it, expect, beforeAll, afterEach } from 'vitest'
import os from 'os'
import path from 'path'

process.env.DB_PATH = path.join(os.tmpdir(), `cc-delivery-loop-merge-${process.pid}-${Date.now()}.db`)

const { initDb, getDb } = await import('../../db/index.js')
const m = await import('./merge.js')
const rv = await import('./review.js')
const { loopNotes } = await import('./sweep.js')
const { readDeliveryLoopSettings } = await import('./settings.js')
import type { BackendResult } from '../llm-gateway/claude-cli-backend.js'
import type { LoopPrFacts, LoopCard } from './merge.js'
import type { ReviewRow } from './review.js'

const REPO = 'your-org/operationkit'
const HEAD = 'c'.repeat(40)
const OTHER = 'd'.repeat(40)
const green = { green: true, reason: 'all 2 check(s) green' }

function review(verdict: 'pass' | 'fail' | 'error', head = HEAD): ReviewRow {
  return { id: 1, repo: REPO, pr_number: 9, head_sha: head, objective_id: 1, guard_verdict: 'pass', guard_findings: '[]', model_verdict: verdict, model_reasons: '["r"]', model: 'opus', verdict, created_at: '2026-12-07 00:00:00', updated_at: '2026-12-07 00:00:00' }
}
const facts = (over: Partial<LoopPrFacts> = {}): LoopPrFacts => ({
  prState: 'OPEN', baseRef: 'main', isDraft: false, holdLabel: null, mergeState: 'CLEAN', headSha: HEAD,
  ci: green, notSuccess: [], review: review('pass'), reviewCurrent: true, ...over,
})

describe('decideLoopMerge (pure)', () => {
  it('merges only a PASS for this exact head, CI green, CLEAN', () => {
    expect(m.decideLoopMerge(facts())).toMatchObject({ action: 'merge', sha: HEAD })
  })
  it('CI pending waits; red refuses; a neutral / cancelled check refuses', () => {
    expect(m.decideLoopMerge(facts({ ci: { green: false, reason: 'running', pending: true } })).action).toBe('wait')
    expect(m.decideLoopMerge(facts({ ci: { green: false, reason: 'check(s) red: unit' } }))).toMatchObject({ action: 'refuse', code: 'ci_not_green' })
    expect(m.decideLoopMerge(facts({ notSuccess: ['lint (neutral)'] }))).toMatchObject({ action: 'refuse', code: 'ci_not_success' })
  })
  it('non-CLEAN refuses (BLOCKED, UNSTABLE, DIRTY, HAS_HOOKS); UNKNOWN waits; BEHIND updates the branch', () => {
    for (const s of ['BLOCKED', 'UNSTABLE', 'DIRTY', 'HAS_HOOKS']) expect(m.decideLoopMerge(facts({ mergeState: s })), s).toMatchObject({ action: 'refuse', code: 'not_clean' })
    expect(m.decideLoopMerge(facts({ mergeState: 'UNKNOWN' })).action).toBe('wait')
    expect(m.decideLoopMerge(facts({ mergeState: 'BEHIND' })).action).toBe('update_branch')
  })
  it('hold label, draft, not main, not open refuse; merged does nothing', () => {
    expect(m.decideLoopMerge(facts({ holdLabel: 'do-not-merge' }))).toMatchObject({ action: 'refuse', code: 'pr_on_hold' })
    expect(m.decideLoopMerge(facts({ isDraft: true }))).toMatchObject({ action: 'refuse', code: 'draft' })
    expect(m.decideLoopMerge(facts({ baseRef: 'release' }))).toMatchObject({ action: 'refuse', code: 'base_not_main' })
    expect(m.decideLoopMerge(facts({ prState: 'CLOSED' }))).toMatchObject({ action: 'refuse', code: 'pr_not_open' })
    expect(m.decideLoopMerge(facts({ prState: 'MERGED' })).action).toBe('nothing')
  })
  it('a FAIL for this head refuses even with green CI; no verdict reviews first; an error waits', () => {
    expect(m.decideLoopMerge(facts({ review: review('fail') }))).toMatchObject({ action: 'refuse', code: 'review_failed' })
    expect(m.decideLoopMerge(facts({ review: null })).action).toBe('review')
    expect(m.decideLoopMerge(facts({ review: review('error'), reviewCurrent: false })).action).toBe('review')
    expect(m.decideLoopMerge(facts({ review: review('error') })).action).toBe('wait')
  })
  it('a PASS stored for another head never merges this one', () => {
    expect(m.decideLoopMerge(facts({ review: review('pass', OTHER) }))).toMatchObject({ action: 'refuse', code: 'review_not_for_head' })
  })
  it('checksNotSuccess: skipped is fine, neutral is not', () => {
    expect(m.checksNotSuccess([{ name: 'a', status: 'COMPLETED', conclusion: 'SUCCESS' }, { name: 'b', status: 'COMPLETED', conclusion: 'SKIPPED' }])).toEqual([])
    expect(m.checksNotSuccess([{ name: 'c', status: 'COMPLETED', conclusion: 'NEUTRAL' }])).toEqual(['c (neutral)'])
  })
})

// ── with a database + a fake gh ───────────────────────────────────────────────

beforeAll(() => {
  initDb()
  getDb().prepare("UPDATE settings SET value = 'ops' WHERE key = 'delivery_loop_workspaces'").run()
})
afterEach(() => {
  rv.setDeliveryLoopReviewBackendForTests(null)
  for (const t of ['delivery_loop_reviews', 'delivery_loop_merges', 'delivery_loop_audit', 'activity_log']) getDb().prepare(`DELETE FROM ${t}`).run()
})

let nextId = 100
function card(over: Partial<LoopCard> = {}): LoopCard {
  const id = nextId++
  const pr = Number(over.pr_number ?? 9)
  getDb().prepare(`INSERT INTO objectives (id, title, description, status, type, workspace, project, pr_url, pr_number, ai_review_verdict)
    VALUES (?, 'Fix x', 'small fix', 'review', 'task', 'ops', 'operationkit', ?, ?, 'pass')`).run(id, `https://github.com/${REPO}/pull/${pr}`, pr)
  return { ...(getDb().prepare('SELECT * FROM objectives WHERE id = ?').get(id) as LoopCard), ...over }
}

function fakeGh(over: { mergeState?: string; rollup?: unknown[]; head?: string } = {}) {
  const calls: string[][] = []
  const exec = async (_file: string, args: string[]) => {
    calls.push(args)
    const a = args.join(' ')
    if (a.includes('--json number,url,headRefOid')) {
      return JSON.stringify({ number: 9, url: `https://github.com/${REPO}/pull/9`, headRefOid: over.head ?? HEAD, baseRefName: 'main', state: 'OPEN', statusCheckRollup: over.rollup ?? [{ name: 'gate', status: 'COMPLETED', conclusion: 'SUCCESS' }] })
    }
    if (a.includes('--json state,mergeStateStatus,labels')) return JSON.stringify({ state: 'OPEN', mergeStateStatus: over.mergeState ?? 'CLEAN', labels: [], isDraft: false, baseRefName: 'main', headRefOid: over.head ?? HEAD })
    if (a.includes('/rules/branches/')) return JSON.stringify([{ type: 'required_status_checks', parameters: { required_status_checks: [{ context: 'gate' }] } }])
    if (a.includes('/files?')) return JSON.stringify([{ filename: 'app/server/src/x.ts', status: 'modified', patch: '@@ -1 +1 @@\n-a\n+b' }])
    if (a.startsWith('pr merge')) return ''
    if (a.includes('--json state,mergeCommit')) return JSON.stringify({ state: 'MERGED', mergeCommit: { oid: 'e'.repeat(40) } })
    throw new Error(`unexpected gh ${a}`)
  }
  return { exec, calls }
}

function backend(text: string) {
  rv.setDeliveryLoopReviewBackendForTests(async () => ({ text, usage: { inputTokens: 0, outputTokens: 0 }, stopReason: null, slot: 's', costUsd: 0, ttftMs: null, attempts: 1 }) as unknown as BackendResult)
}

describe('public repo check is owner/name, not the bare name (OSS publish renames the private repo)', () => {
  it('the public repo is refused in any case and with .git; a configured public repo too', async () => {
    const st = await import('./settings.js')
    const pub = st.PUBLIC_REPOS[0]
    expect(st.isPublicRepo(pub.toLowerCase() + '.git')).toBe(true)
    expect(st.isPublicRepo(pub.toUpperCase())).toBe(true)
    expect(st.isPublicRepo('acme/public-mirror', ['acme/public-mirror'])).toBe(true)
    expect(st.loopRepo('acme/public-mirror', ['acme/public-mirror'])).toBeNull()
  })
  it('the published copy of the private default (`your-org/operationkit`) is NOT the public repo', async () => {
    const st = await import('./settings.js')
    expect(st.isPublicRepo('your-org/operationkit')).toBe(false)
    expect(st.loopRepo('your-org/operationkit')).toBe('your-org/operationkit')
  })
})

describe('precheckLoopCard (no GitHub call)', () => {
  const s = () => readDeliveryLoopSettings(getDb())
  it('excluded PRs 645 and 961, and the public repo (176) never go further', () => {
    for (const n of [645, 961]) expect(m.precheckLoopCard(card({ pr_number: n }), s(), [])).toMatchObject({ code: 'excluded_pr' })
    const pub = card({ pr_url: 'https://github.com/Axia-Growth/OperationKit/pull/176', pr_number: 176 })
    expect(m.precheckLoopCard(pub, s(), [])?.code).toBe('public_repo')
  })
  it('the reserved list (grant_merge_reserved_prs) is honoured too', () => {
    expect(m.precheckLoopCard(card({ pr_number: 77 }), s(), [{ repo: null, number: 77 }])).toMatchObject({ code: 'excluded_pr' })
  })
  it('another repo, a workspace that is off, a project, a production issue, no pass', () => {
    expect(m.precheckLoopCard(card({ pr_url: 'https://github.com/acme/other/pull/9' }), s(), [])?.code).toBe('other_repo')
    expect(m.precheckLoopCard(card({ workspace: 'growth' }), s(), [])?.code).toBe('workspace_off')
    expect(m.precheckLoopCard(card({ type: 'project' }), s(), [])?.code).toBe('project_card')
    expect(m.precheckLoopCard(card({ origin: 'production-issue' }), s(), [])?.code).toBe('production_issue')
    expect(m.precheckLoopCard(card({ ai_review_verdict: 'fail' }), s(), [])?.code).toBe('review_not_passed')
  })
})

describe('processLoopCard on a fake gh', () => {
  const s = () => readDeliveryLoopSettings(getDb())
  it('reviews, then squash-merges pinned to the reviewed head; never --admin / --auto', async () => {
    backend('{"verdict":"PASS","reasons":["fine"]}')
    const gh = fakeGh()
    const c = card()
    const r = await m.processLoopCard(c, s(), { db: getDb(), exec: gh.exec, notes: loopNotes(getDb()), reserved: [] })
    expect(r).toMatchObject({ outcome: 'merged', code: 'merged' })
    const merge = gh.calls.find(a => a[0] === 'pr' && a[1] === 'merge')!
    expect(merge).toEqual(['pr', 'merge', '9', '--squash', '--delete-branch', '--repo', REPO, '--match-head-commit', HEAD])
    expect(gh.calls.flat()).not.toContain('--admin')
    expect(gh.calls.flat()).not.toContain('--auto')
    expect(getDb().prepare('SELECT head_sha, merge_sha FROM delivery_loop_merges WHERE pr_number = 9').get()).toEqual({ head_sha: HEAD, merge_sha: 'e'.repeat(40) })
  })

  it('CI still running: no review call, no merge, no card line', async () => {
    backend('{"verdict":"PASS","reasons":[]}')
    const gh = fakeGh({ rollup: [{ name: 'gate', status: 'IN_PROGRESS', conclusion: '' }] })
    const r = await m.processLoopCard(card(), s(), { db: getDb(), exec: gh.exec, notes: loopNotes(getDb()), reserved: [] })
    expect(r.outcome).toBe('waiting')
    expect(gh.calls.some(a => a[1] === 'merge')).toBe(false)
    expect((getDb().prepare('SELECT COUNT(*) n FROM activity_log').get() as { n: number }).n).toBe(0)
  })

  it('red CI and a non-CLEAN state refuse with ONE card line each, however many sweeps', async () => {
    const gh = fakeGh({ rollup: [{ name: 'gate', status: 'COMPLETED', conclusion: 'FAILURE' }] })
    const c = card()
    for (let i = 0; i < 3; i++) await m.processLoopCard(c, s(), { db: getDb(), exec: gh.exec, notes: loopNotes(getDb()), reserved: [] })
    expect((getDb().prepare('SELECT COUNT(*) n FROM activity_log WHERE objective_id = ?').get(c.id) as { n: number }).n).toBe(1)
    const gh2 = fakeGh({ mergeState: 'BLOCKED' })
    const r = await m.processLoopCard(card(), s(), { db: getDb(), exec: gh2.exec, notes: loopNotes(getDb()), reserved: [] })
    expect(r).toMatchObject({ outcome: 'refused', code: 'not_clean' })
    expect(gh.calls.concat(gh2.calls).some(a => a[1] === 'merge')).toBe(false)
  })

  it('an independent FAIL: nothing merged, one line, and the same head is not reviewed again', async () => {
    backend('{"verdict":"FAIL","reasons":["removes a permission check"]}')
    const gh = fakeGh()
    const c = card()
    const r1 = await m.processLoopCard(c, s(), { db: getDb(), exec: gh.exec, notes: loopNotes(getDb()), reserved: [] })
    expect(r1).toMatchObject({ outcome: 'refused', code: 'review_failed' })
    let modelCalls = 0
    rv.setDeliveryLoopReviewBackendForTests(async () => { modelCalls++; return { text: '{"verdict":"PASS"}' } as unknown as BackendResult })
    await m.processLoopCard(c, s(), { db: getDb(), exec: gh.exec, notes: loopNotes(getDb()), reserved: [] })
    expect(modelCalls).toBe(0)
    expect(gh.calls.some(a => a[1] === 'merge')).toBe(false)
    const lines = getDb().prepare('SELECT title FROM activity_log WHERE objective_id = ?').all(c.id) as Array<{ title: string }>
    expect(lines).toHaveLength(1)
    expect(lines[0].title).toMatch(/did not merge PR #9: the independent reviewer said FAIL: removes a permission check/)
  })

  it('a new push (new head) is reviewed again and can merge', async () => {
    backend('{"verdict":"FAIL","reasons":["no"]}')
    const c = card()
    await m.processLoopCard(c, s(), { db: getDb(), exec: fakeGh().exec, notes: loopNotes(getDb()), reserved: [] })
    backend('{"verdict":"PASS","reasons":["fixed"]}')
    const gh = fakeGh({ head: OTHER })
    const r = await m.processLoopCard(c, s(), { db: getDb(), exec: gh.exec, notes: loopNotes(getDb()), reserved: [] })
    expect(r.outcome).toBe('merged')
    expect(gh.calls.find(a => a[1] === 'merge')).toContain(OTHER)
  })

  it('BEHIND: GitHub update-branch pinned to the head read, then waits (no merge)', async () => {
    const gh = fakeGh({ mergeState: 'BEHIND' })
    const r = await m.processLoopCard(card(), s(), { db: getDb(), exec: async (f, a) => (a.join(' ').includes('update-branch') ? (gh.calls.push(a), '{}') : gh.exec(f, a)), notes: loopNotes(getDb()), reserved: [] })
    expect(r).toMatchObject({ outcome: 'updated', code: 'behind' })
    const upd = gh.calls.find(a => a.join(' ').includes('update-branch'))!
    expect(upd).toContain(`expected_head_sha=${HEAD}`)
    expect(gh.calls.some(a => a[1] === 'merge')).toBe(false)
  })
})
