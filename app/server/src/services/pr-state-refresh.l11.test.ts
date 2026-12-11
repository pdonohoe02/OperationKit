/**
 * obj 902673 — a merged pull request always shows as merged on its card and its loop.
 *
 * The L-11 case, on a real initDb() database: two cards in one loop.
 *  - Card A (#902641 / PR 1138): GitHub's `pull_request` closed delivery arrived,
 *    so the merge was recorded and the loop got "pull request merged".
 *  - Card B (#902648 / PR 1143): merged on GitHub by a person while the card was
 *    `working`; the one closed delivery got HTTP 502 (server restarting), so
 *    nothing was recorded. The card then went to review and to done.
 *
 * Everything is driven through `sweepMergedPrHolds`, the poller hook that
 * already existed before the fix, with a stub `gh`. Without the fix that hook
 * only looks at held cards in `review`, so card B's PR stays `open` and the
 * first assertions after the sweep fail.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

vi.mock('node-pty', () => ({ spawn: () => { throw new Error('node-pty is not available in this test') } }))
vi.mock('../ws/index.js', () => ({ broadcast: vi.fn(), broadcastToObjective: vi.fn() }))

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-pr-state-refresh-'))
process.env.DB_PATH = path.join(TMP, 'db.sqlite')
process.env.JWT_SECRET = 'test-secret-902673-xxxx'
process.env.TRANSCRIPT_DIR = TMP

const { getDb, initDb } = await import('../db/index.js')
const { upsertObjectivePR, recordPRTerminalState } = await import('./objective-prs.js')
const { sweepMergedPrHolds, resetPrMergeHoldThrottle } = await import('./pr-merge-hold.js')
const { mirrorCardEvents, CARD_EVENT_CURSOR } = await import('./loops/sweep.js')
const { loopDetailFor } = await import('./loops/feed.js')
const { listLoopEvents } = await import('./loops/index.js')

type Loose = Record<string, unknown>
const REPO = 'your-org/operationkit'
const WS = 'ws-902673'
const ADMIN = { userId: 1, role: 'admin', memberships: [], allow: null, bot: null } as never
const MERGED_AT = '2026-12-08T15:24:17Z' // PR 1143, long before the refresh first runs in a test

let nextPr = 61000
const db = () => getDb()
const setting = (key: string, value: string | null) => {
  if (value == null) db().prepare('DELETE FROM settings WHERE key = ?').run(key)
  else db().prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value)
}
const settingOf = (key: string) => (db().prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value?: string } | undefined)?.value ?? null

function card(title: string, status = 'working'): { id: number; pr: number } {
  const pr = nextPr++
  const id = Number(db().prepare(
    `INSERT INTO objectives (title, type, status, workspace, project, created_by, assigned_user_id, pr_number, pr_url)
     VALUES (?, 'task', ?, ?, 'operationkit', 1, 1, ?, ?)`,
  ).run(title, status, WS, pr, `https://github.com/${REPO}/pull/${pr}`).lastInsertRowid)
  upsertObjectivePR({ objective_id: id, pr_number: pr, pr_url: `https://github.com/${REPO}/pull/${pr}` }) // "pull request opened"
  return { id, pr }
}
const move = (id: number, status: string) => db().prepare("UPDATE objectives SET status = ?, updated_at = datetime('now') WHERE id = ?").run(status, id)
const statusOf = (id: number) => (db().prepare('SELECT status FROM objectives WHERE id = ?').get(id) as { status: string }).status
const storedState = (id: number, pr: number) =>
  (db().prepare('SELECT state FROM objective_prs WHERE objective_id = ? AND pr_number = ?').get(id, pr) as { state: string }).state

function loop(title: string, cardIds: number[]): number {
  const at = new Date(Date.now() - 60_000).toISOString()
  const id = Number(db().prepare(
    `INSERT INTO loops (workspace, title, goal, state, owner_bot, requested_by_user_id, origin_kind, last_activity_at, created_at, updated_at)
     VALUES (?, ?, 'goal', 'review', 'operation-kit-dev', 1, 'manual', ?, ?, ?)`,
  ).run(WS, title, at, at, at).lastInsertRowid)
  for (const c of cardIds) db().prepare("INSERT INTO loop_cards (objective_id, loop_id, linked_at) VALUES (?, ?, datetime('now', '-1 hour'))").run(c, id)
  return id
}
const loopCardPrs = (loopId: number, cardId: number) => {
  const d = loopDetailFor(db(), ADMIN, db().prepare('SELECT * FROM loops WHERE id = ?').get(loopId) as never) as Loose
  return ((d.cards as Loose[]).find(c => c.id === cardId)!.prs as Array<{ pr_number: number; state: string }>)
}
const mergedEvents = (loopId: number, cardId: number) =>
  listLoopEvents(db(), loopId, { limit: 200 }).filter(e => e.objective_id === cardId && /pull request merged/.test(e.body ?? ''))

/** A stub `gh pr view`: one answer per PR number (default OPEN); counts calls. */
function github(answers: Record<number, { state: 'OPEN' | 'MERGED' | 'CLOSED'; mergedAt?: string | null; closedAt?: string | null } | 'error'>) {
  const calls: number[] = []
  const gh = async (args: string[]) => {
    const n = Number(args[2])
    calls.push(n)
    const a = answers[n] ?? { state: 'OPEN' as const }
    if (a === 'error') throw new Error('HTTP 404: Not Found')
    return JSON.stringify({ state: a.state, mergedAt: a.mergedAt ?? null, closedAt: a.closedAt ?? a.mergedAt ?? null })
  }
  return { gh, calls }
}
/** One pass of the poller hook, as if it were the first one after a restart. */
async function sweep(gh: (args: string[]) => Promise<string>) {
  resetPrMergeHoldThrottle()
  return sweepMergedPrHolds(db(), { gh })
}

beforeAll(() => {
  initDb()
  db().prepare("INSERT OR IGNORE INTO users (id, username, password_hash, role) VALUES (1, 'l11-admin', 'x', 'admin')").run()
  db().prepare("INSERT OR IGNORE INTO workspaces (slug, name) VALUES (?, 'L-11')").run(WS)
  setting('loops_enabled', '1')
})
beforeEach(() => {
  // Each test starts with no stored-open PR of an earlier test and no refresh history.
  db().prepare("UPDATE objective_prs SET state = 'closed' WHERE state = 'open'").run()
  for (const k of ['pr_state_refresh_since', 'pr_state_backlog_repair', 'pr_state_backlog_repair_approved', 'pr_state_refresh_enabled']) setting(k, null)
  const top = (db().prepare('SELECT MAX(id) AS m FROM objective_events').get() as { m: number | null }).m ?? 0
  setting(CARD_EVENT_CURSOR, String(top))
  resetPrMergeHoldThrottle()
})
afterAll(() => {
  try { db().close() } catch { /* ignore */ }
  fs.rmSync(TMP, { recursive: true, force: true })
})

describe('the L-11 case: merged on GitHub while the card was working, webhook delivery lost, card closed', () => {
  it('records the merge on the done card, shows it on the loop, and writes one timeline event', async () => {
    // Card A: the webhook delivery arrived (PR 1138).
    const a = card('Bot replies show the redaction marker', 'review')
    // Card B: PR opened, card restarted to working by a decision answer.
    const b = card('Own email address still shows as redacted', 'working')
    const l11 = loop('L-11', [a.id, b.id])

    recordPRTerminalState({ repo: REPO, prNumber: a.pr, state: 'merged', mergedAt: '2026-12-08T15:06:13Z' }) // webhook, HTTP 200
    move(a.id, 'done')
    // PR of card B is merged on GitHub by a person, NOT through the merge tool,
    // and the closed delivery gets HTTP 502: nothing reaches recordPRTerminalState.
    move(b.id, 'review')
    move(b.id, 'done')
    mirrorCardEvents(db())

    // The bug as the loop page showed it.
    expect(loopCardPrs(l11, a.id)[0].state).toBe('merged')
    expect(loopCardPrs(l11, b.id)[0].state).toBe('open')
    expect(mergedEvents(l11, a.id)).toHaveLength(1)
    expect(mergedEvents(l11, b.id)).toHaveLength(0)

    // The next refresh asks GitHub about the done card's PR.
    const gh = github({ [b.pr]: { state: 'MERGED', mergedAt: MERGED_AT } })
    await sweep(gh.gh)
    expect(gh.calls).toContain(b.pr)

    expect(storedState(b.id, b.pr)).toBe('merged')              // <- stays 'open' without the fix
    expect(loopCardPrs(l11, b.id)[0].state).toBe('merged')      // loop data: no "open, not merged" chip
    expect(statusOf(b.id)).toBe('done')                          // the card's status is not touched

    mirrorCardEvents(db())
    expect(mergedEvents(l11, b.id)).toHaveLength(1)
    expect(mergedEvents(l11, b.id)[0].body).toContain(`Card #${b.id}`)

    // More refreshes and sweeps: never a second event, and GitHub is not asked again.
    const again = github({ [b.pr]: { state: 'MERGED', mergedAt: MERGED_AT } })
    await sweep(again.gh)
    await sweep(again.gh)
    mirrorCardEvents(db())
    expect(again.calls).not.toContain(b.pr)
    expect(mergedEvents(l11, b.id)).toHaveLength(1)
    expect(mergedEvents(l11, a.id)).toHaveLength(1)
  })

  it('the existing cards are repaired in one go and the count is stored', async () => {
    const b = card('Stored open, merged on GitHub', 'done')
    const c = card('Stored open, closed on GitHub', 'done')
    const stillOpen = card('Really open', 'review')
    await sweep(github({ [b.pr]: { state: 'MERGED', mergedAt: MERGED_AT }, [c.pr]: { state: 'CLOSED', closedAt: MERGED_AT } }).gh)

    expect(storedState(b.id, b.pr)).toBe('merged')
    expect(storedState(c.id, c.pr)).toBe('closed')
    expect(storedState(stillOpen.id, stillOpen.pr)).toBe('open')
    const report = JSON.parse(settingOf('pr_state_backlog_repair')!)
    expect(report).toMatchObject({ state: 'applied', cards: 2, prs: 2, card_ids: [b.id, c.id], unreadable: 0 })
  })
})

describe('whatever the card status', () => {
  // obj 902811: 'review' and 'ai_review' are CLOSABLE, so refreshOpenPrStates now
  // tries to close them through the same canonical path the webhook uses
  // (closeCardsForMergedPr → the CI-green completion gate). This harness has no
  // GitHub credential wired for that gate (unlike pr-state-refresh-close.test.ts,
  // which mocks card-github-exec.js to prove the real close), so the gate cannot
  // read the PR's checks and HOLDS the card in `review` instead — a no-op for a
  // card already in `review`, and a move for one in `ai_review`. Neither case is
  // "left alone" by status untouched the way `queue`/`working`/`done`/`cancelled`
  // are (those statuses are not in CLOSABLE, so refreshOpenPrStates never calls
  // the canonical close path for them at all).
  it.each(['queue', 'working', 'done', 'cancelled'])('a %s card with a merged PR is corrected, and its status is left alone', async (status) => {
    const c = card(`card in ${status}`, status)
    await sweep(github({ [c.pr]: { state: 'MERGED', mergedAt: MERGED_AT } }).gh)
    expect(storedState(c.id, c.pr)).toBe('merged')
    expect(statusOf(c.id)).toBe(status)
  })

  it.each(['review', 'ai_review'])('a %s card with a merged PR is corrected; the close attempt is held in review (no GitHub credential in this harness)', async (status) => {
    const c = card(`card in ${status}`, status)
    await sweep(github({ [c.pr]: { state: 'MERGED', mergedAt: MERGED_AT } }).gh)
    expect(storedState(c.id, c.pr)).toBe('merged')
    expect(statusOf(c.id)).toBe('review')
  })

  it('a merge that happens after the first run is recorded on the next pass', async () => {
    const c = card('merged later', 'working')
    await sweep(github({}).gh) // first run: still open on GitHub
    expect(storedState(c.id, c.pr)).toBe('open')
    move(c.id, 'done')
    await sweep(github({ [c.pr]: { state: 'MERGED', mergedAt: new Date(Date.now() + 1000).toISOString() } }).gh)
    expect(storedState(c.id, c.pr)).toBe('merged')
  })

  it('a PR closed without merging becomes closed and writes no "merged" event', async () => {
    const c = card('closed unmerged', 'done')
    const l = loop('closed loop case', [c.id])
    await sweep(github({ [c.pr]: { state: 'CLOSED', closedAt: MERGED_AT } }).gh)
    mirrorCardEvents(db())
    expect(storedState(c.id, c.pr)).toBe('closed')
    expect(mergedEvents(l, c.id)).toHaveLength(0)
  })

  it('a PR GitHub will not let the server read stays as it is, and is counted', async () => {
    const c = card('unreadable', 'done')
    await sweep(github({ [c.pr]: 'error' }).gh)
    expect(storedState(c.id, c.pr)).toBe('open')
    expect(JSON.parse(settingOf('pr_state_backlog_repair')!)).toMatchObject({ state: 'applied', cards: 0, unreadable: 1 })
  })

  it('pr_state_refresh_enabled = 0 switches the refresh off', async () => {
    const c = card('switched off', 'done')
    setting('pr_state_refresh_enabled', '0')
    const gh = github({ [c.pr]: { state: 'MERGED', mergedAt: MERGED_AT } })
    await sweep(gh.gh)
    expect(gh.calls).toEqual([])
    expect(storedState(c.id, c.pr)).toBe('open')
  })
})

describe('the backlog guard: more than 50 old cards are counted, not changed', () => {
  it('holds the old rows, raises one alert, still records new merges, and repairs once approved', async () => {
    const { refreshOpenPrStates, resetPrStateRefresh, PR_STATE_BACKLOG_MAX_CARDS, PR_STATE_REFRESH_BATCH } = await import('./pr-state-refresh.js')
    resetPrStateRefresh()
    const old = Array.from({ length: PR_STATE_BACKLOG_MAX_CARDS + 1 }, (_, i) => card(`old ${i}`, 'done'))
    const answers: Record<number, { state: 'MERGED'; mergedAt: string }> = {}
    for (const c of old) answers[c.pr] = { state: 'MERGED', mergedAt: MERGED_AT }
    const alerts: Array<{ title: string }> = []
    const alert = (a: { title: string }) => { alerts.push(a) }
    const t0 = Date.now()

    // The scan takes several passes (a batch of PRs each); nothing old is written meanwhile.
    let r = await refreshOpenPrStates(db(), { gh: github(answers).gh, now: t0, alert })
    expect(r.checked).toBe(PR_STATE_REFRESH_BATCH)
    expect(r.corrected).toEqual([])
    expect(r.backlog).toBeNull()
    for (let i = 1; i * PR_STATE_REFRESH_BATCH < old.length; i++) r = await refreshOpenPrStates(db(), { gh: github(answers).gh, now: t0 + i, alert })
    expect(r.backlog).toMatchObject({ state: 'held', cards: old.length, prs: old.length })
    expect(old.every(c => storedState(c.id, c.pr) === 'open')).toBe(true)
    expect(alerts).toHaveLength(1)
    expect(alerts[0].title).toContain(`${old.length} cards`)

    // A merge made after the first run is never held back.
    const fresh = card('merged today', 'working')
    r = await refreshOpenPrStates(db(), { gh: github({ ...answers, [fresh.pr]: { state: 'MERGED', mergedAt: new Date(t0 + 5000).toISOString() } }).gh, now: t0 + 10_000, alert })
    expect(storedState(fresh.id, fresh.pr)).toBe('merged')
    expect(old.every(c => storedState(c.id, c.pr) === 'open')).toBe(true)
    expect(alerts).toHaveLength(1)

    // The owner approves the repair.
    setting('pr_state_backlog_repair_approved', '1')
    r = await refreshOpenPrStates(db(), { gh: github(answers).gh, now: t0 + 20_000, alert })
    expect(r.backlog).toMatchObject({ state: 'applied', cards: old.length })
    expect(old.every(c => storedState(c.id, c.pr) === 'merged')).toBe(true)
    expect(old.every(c => statusOf(c.id) === 'done')).toBe(true)
  })
})
