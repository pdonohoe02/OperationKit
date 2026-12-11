/**
 * obj 902811 (L-27 A3) — `refreshOpenPrStates` closes a missed-webhook merged
 * PR card through the SAME canonical path the `pull_request` webhook uses
 * (`closeCardsForMergedPr`), even though the card was never held by
 * `pr_merge_hold` (no `pr_merge_hold` activity_log row at all here — the case
 * this card is about is a merge the webhook never told the server about in
 * the first place, so that hold mechanism never engaged).
 *
 * The CI-green completion gate the close goes through needs a GitHub
 * credential to read the PR's checks; `card-github-exec.js` is mocked to say
 * green, the same way `github-webhook-merged-close.test.ts` mocks it for the
 * webhook's own call to the exact same function.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

vi.mock('node-pty', () => ({ spawn: () => { throw new Error('node-pty is not available in this test') } }))
vi.mock('../ws/index.js', () => ({ broadcast: vi.fn(), broadcastToObjective: vi.fn() }))
vi.mock('./card-github-exec.js', async importOriginal => {
  const actual = await importOriginal<Record<string, unknown>>()
  return {
    ...actual,
    cardGithubExec: () => ({
      source: 'server_gh_login',
      exec: async (_f: string, args: string[]) => {
        if (args[0] === 'api') return '[]'
        return JSON.stringify({
          number: Number(args[2]), url: '', headRefOid: 'abc1234', baseRefName: 'main', state: 'MERGED',
          statusCheckRollup: [{ name: 'gate', status: 'COMPLETED', conclusion: 'SUCCESS' }],
        })
      },
    }),
  }
})
vi.mock('./worktree-reaper.js', async importOriginal => {
  const actual = await importOriginal<Record<string, unknown>>()
  return { ...actual, scheduleObjectiveWorktreeReap: () => {} }
})
vi.mock('./session-manager.js', async importOriginal => {
  const actual = await importOriginal<Record<string, unknown>>()
  return { ...actual, sendFollowUp: (s: string) => s }
})

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-pr-state-refresh-close-'))
process.env.DB_PATH = path.join(TMP, 'db.sqlite')
process.env.JWT_SECRET = 'test-secret-902811-close'
process.env.TRANSCRIPT_DIR = TMP

const { getDb, initDb } = await import('../db/index.js')
const { upsertObjectivePR } = await import('./objective-prs.js')
const { refreshOpenPrStates, resetPrStateRefresh } = await import('./pr-state-refresh.js')

const REPO = 'acme/app'
const WS = 'ws-902811-close'
const MERGED_AT = '2026-12-08T15:24:17Z'

let nextPr = 71000
const db = () => getDb()
const setting = (key: string, value: string | null) => {
  if (value == null) db().prepare('DELETE FROM settings WHERE key = ?').run(key)
  else db().prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value)
}

function card(spec: { status?: string; verdict?: string | null } = {}): { id: number; pr: number } {
  const pr = nextPr++
  const id = Number(db().prepare(
    `INSERT INTO objectives (title, type, status, workspace, project, created_by, assigned_user_id, pr_number, pr_url, ai_review_verdict)
     VALUES (?, 'task', ?, ?, 'operationkit', 1, 1, ?, ?, ?)`,
  ).run(`close fixture ${pr}`, spec.status ?? 'review', WS, pr, `https://github.com/${REPO}/pull/${pr}`, spec.verdict ?? null).lastInsertRowid)
  upsertObjectivePR({ objective_id: id, pr_number: pr, pr_url: `https://github.com/${REPO}/pull/${pr}` })
  return { id, pr }
}
const statusOf = (id: number) => (db().prepare('SELECT status FROM objectives WHERE id = ?').get(id) as { status: string }).status
const storedState = (id: number, pr: number) =>
  (db().prepare('SELECT state FROM objective_prs WHERE objective_id = ? AND pr_number = ?').get(id, pr) as { state: string }).state

function github(answers: Record<number, { state: 'OPEN' | 'MERGED' | 'CLOSED'; mergedAt?: string | null } | 'error'>) {
  const calls: number[] = []
  const gh = async (args: string[]) => {
    const n = Number(args[2])
    calls.push(n)
    const a = answers[n] ?? { state: 'OPEN' as const }
    if (a === 'error') throw new Error('HTTP 404: Not Found')
    return JSON.stringify({ state: a.state, mergedAt: a.mergedAt ?? null, closedAt: a.mergedAt ?? null })
  }
  return { gh, calls }
}

beforeAll(() => {
  initDb()
  db().prepare("INSERT OR IGNORE INTO users (id, username, password_hash, role) VALUES (1, 'close-admin', 'x', 'admin')").run()
  db().prepare("INSERT OR IGNORE INTO workspaces (slug, name) VALUES (?, 'close ws')").run(WS)
})
beforeEach(() => {
  db().prepare("UPDATE objective_prs SET state = 'closed' WHERE state = 'open'").run()
  for (const k of ['pr_state_refresh_since', 'pr_state_backlog_repair', 'pr_state_backlog_repair_approved', 'pr_state_refresh_enabled']) setting(k, null)
  resetPrStateRefresh()
})
afterAll(() => {
  try { db().close() } catch { /* ignore */ }
  fs.rmSync(TMP, { recursive: true, force: true })
})

describe('refreshOpenPrStates closes a missed-webhook merged PR (no pr_merge_hold row)', () => {
  it('closes a review card whose PR GitHub now says is merged, through the canonical merge-close path', async () => {
    const c = card({ status: 'review' })
    await refreshOpenPrStates(db(), { gh: github({ [c.pr]: { state: 'MERGED', mergedAt: MERGED_AT } }).gh })
    expect(storedState(c.id, c.pr)).toBe('merged')
    expect(statusOf(c.id)).toBe('done')
  })

  it('closes an ai_review card the same way', async () => {
    const c = card({ status: 'ai_review' })
    await refreshOpenPrStates(db(), { gh: github({ [c.pr]: { state: 'MERGED', mergedAt: MERGED_AT } }).gh })
    expect(statusOf(c.id)).toBe('done')
  })

  it('is idempotent: a second pass neither re-closes nor re-asks GitHub', async () => {
    const c = card({ status: 'review' })
    const first = github({ [c.pr]: { state: 'MERGED', mergedAt: MERGED_AT } })
    await refreshOpenPrStates(db(), { gh: first.gh })
    expect(statusOf(c.id)).toBe('done')
    expect(storedState(c.id, c.pr)).toBe('merged')

    // The PR row left `open` the moment it was recorded `merged`, so a second
    // pass has nothing stored-open left to check for this PR at all.
    const second = github({ [c.pr]: { state: 'MERGED', mergedAt: MERGED_AT } })
    await refreshOpenPrStates(db(), { gh: second.gh })
    expect(second.calls).not.toContain(c.pr)
    expect(statusOf(c.id)).toBe('done')
  })

  it('never closes over a failed AI review: the card stays where it is', async () => {
    const c = card({ status: 'review', verdict: 'fail' })
    await refreshOpenPrStates(db(), { gh: github({ [c.pr]: { state: 'MERGED', mergedAt: MERGED_AT } }).gh })
    expect(storedState(c.id, c.pr)).toBe('merged') // the PR state itself still catches up
    expect(statusOf(c.id)).toBe('review') // but the card is left alone, per webhook policy
  })

  it('never closes a Strategy or a working card: refreshOpenPrStates\' CLOSABLE set is unchanged', async () => {
    const working = card({ status: 'working' })
    await refreshOpenPrStates(db(), { gh: github({ [working.pr]: { state: 'MERGED', mergedAt: MERGED_AT } }).gh })
    expect(statusOf(working.id)).toBe('working')
  })
})
