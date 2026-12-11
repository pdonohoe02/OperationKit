/**
 * obj 902598 — what the sweep tells people, and the cleanup rules.
 *  - a deploy that went live: one card line "merged and live at <sha>", NO chat line;
 *  - rolled_back / rollback_failed: a card line AND one line in the owner bot's chat;
 *  - each settled deploy is reported once;
 *  - a host preflight refusal: the merges go back, ONE card line + ONE owner-chat line per target;
 *  - cleanup (pure): same-PR and same-title twins of shipped work are cancelled;
 *    starred, Strategy, project, production-issue, money-path and working cards never are.
 */
import { describe, it, expect, beforeAll, vi } from 'vitest'
import os from 'os'
import path from 'path'

process.env.DB_PATH = path.join(os.tmpdir(), `cc-delivery-loop-sweep-${process.pid}-${Date.now()}.db`)

vi.mock('../agent-chat/engine.js', () => ({ findAgent: (slug: string) => (slug === 'operation-kit-dev' ? { slug } : null) }))
vi.mock('../agent-chat/sidebar-live.js', () => ({ notifyBotMessage: () => undefined }))

const { initDb, getDb } = await import('../../db/index.js')
const { runDeliveryLoopSweep } = await import('./sweep.js')
const { cleanupCandidates } = await import('./cleanup.js')
import type { CleanupCard } from './cleanup.js'

const REPO = 'your-org/operationkit'
const noGh = async () => { throw new Error('no GitHub call expected') }

beforeAll(() => {
  initDb()
  const db = getDb()
  db.prepare("INSERT INTO users (id, username, password_hash, role) VALUES (1, 'owner', 'x', 'admin')").run()
  db.prepare("UPDATE settings SET value = '1' WHERE key = 'delivery_loop_enabled'").run()
  db.prepare("UPDATE settings SET value = 'ops' WHERE key = 'delivery_loop_workspaces'").run()
})

function shipped(id: number, status: string, target: string) {
  const db = getDb()
  db.prepare("INSERT INTO objectives (id, title, status, type, workspace, project) VALUES (?, 'x', 'review', 'task', 'ops', 'operationkit')").run(id)
  db.prepare("INSERT INTO dev_ops_deploys (id, bot_slug, status, step, detail, created_at) VALUES (?, 'delivery-loop', ?, 'done', 'd', datetime('now', '-1 hour'))").run(id, status)
  db.prepare("INSERT INTO delivery_loop_deploys (deploy_id, target_sha, prs_json) VALUES (?, ?, '[]')").run(id, target)
  db.prepare('INSERT INTO delivery_loop_merges (repo, pr_number, objective_id, head_sha, merge_sha, deploy_id) VALUES (?, ?, ?, ?, ?, ?)').run(REPO, id, id, 'f'.repeat(40), target, id)
}
const lines = (id: number) => (getDb().prepare('SELECT title FROM activity_log WHERE objective_id = ?').all(id) as Array<{ title: string }>).map(r => r.title)
const chats = () => getDb().prepare("SELECT agent_slug, user_id, content FROM agent_chat_messages WHERE json_extract(meta, '$.kind') = 'delivery_loop'").all() as Array<{ agent_slug: string; user_id: number; content: string }>

describe('deploy outcomes', () => {
  it('live: a card line only, no chat line; reported once', async () => {
    shipped(501, 'deployed', 'a'.repeat(40))
    await runDeliveryLoopSweep({ exec: noGh, skipDeploy: true, skipCleanup: true })
    expect(lines(501)).toEqual([expect.stringMatching(/^Delivery loop: merged and live at aaaaaaaaaaaa \(deploy #501/)])
    expect(chats()).toEqual([])
    await runDeliveryLoopSweep({ exec: noGh, skipDeploy: true, skipCleanup: true })
    expect(lines(501)).toHaveLength(1)
  })

  it('rolled back and rollback failed: a card line plus ONE owner-chat line each', async () => {
    shipped(502, 'rolled_back', 'b'.repeat(40))
    shipped(503, 'rollback_failed', 'c'.repeat(40))
    await runDeliveryLoopSweep({ exec: noGh, skipDeploy: true, skipCleanup: true })
    expect(lines(502)[0]).toMatch(/rolled back; nothing new is live/)
    expect(lines(503)[0]).toMatch(/needs a person/)
    const c = chats()
    expect(c).toHaveLength(2)
    expect(c.every(m => m.agent_slug === 'operation-kit-dev' && m.user_id === 1)).toBe(true)
    expect(c.map(m => m.content).join('\n')).toMatch(/#502.*rolled back[\s\S]*#503/)
    await runDeliveryLoopSweep({ exec: noGh, skipDeploy: true, skipCleanup: true })
    expect(chats()).toHaveLength(2)
  })
})

describe('a host preflight refusal', () => {
  it('puts the merges back, one card line and one chat line per target, however often it repeats', async () => {
    const db = getDb()
    const t = 'd'.repeat(40)
    db.prepare("INSERT INTO objectives (id, title, status, type, workspace, project) VALUES (520, 'x', 'review', 'task', 'ops', 'operationkit')").run()
    const refusal = (id: number) => {
      db.prepare("INSERT INTO dev_ops_deploys (id, bot_slug, status, step, detail, created_at) VALUES (?, 'delivery-loop', 'failed', 'preflight', 'refused before any change (target_missing): not in the bare store', datetime('now', '-1 hour'))").run(id)
      db.prepare("INSERT INTO delivery_loop_deploys (deploy_id, target_sha, prs_json) VALUES (?, ?, '[]')").run(id, t)
    }
    const before = chats().length
    db.prepare('INSERT INTO delivery_loop_merges (repo, pr_number, objective_id, head_sha, merge_sha, deploy_id) VALUES (?, 520, 520, ?, ?, 521)').run(REPO, 'f'.repeat(40), t)
    refusal(521)
    await runDeliveryLoopSweep({ exec: noGh, skipDeploy: true, skipCleanup: true })
    expect(db.prepare('SELECT deploy_id FROM delivery_loop_merges WHERE pr_number = 520').get()).toEqual({ deploy_id: null })
    expect(lines(520)).toEqual([expect.stringMatching(/did not deploy dddddddddddd yet: .*target_missing.*try again/)])
    expect(chats().length).toBe(before + 1)
    // the same refusal again for the same target: still pending, no new lines
    db.prepare('UPDATE delivery_loop_merges SET deploy_id = 522 WHERE pr_number = 520').run()
    refusal(522)
    await runDeliveryLoopSweep({ exec: noGh, skipDeploy: true, skipCleanup: true })
    expect(db.prepare('SELECT deploy_id FROM delivery_loop_merges WHERE pr_number = 520').get()).toEqual({ deploy_id: null })
    expect(lines(520)).toHaveLength(1)
    expect(chats().length).toBe(before + 1)
  })
})

describe('ride-along held on ONE decision (obj 902739)', () => {
  it('no refusal line, no chat line, one audit line per decision state however often the sweep runs', async () => {
    const db = getDb()
    const t = '9'.repeat(40)
    db.prepare("INSERT INTO objectives (id, title, status, type, workspace, project) VALUES (530, 'x', 'review', 'task', 'ops', 'operationkit')").run()
    db.prepare('INSERT INTO delivery_loop_merges (repo, pr_number, objective_id, head_sha, merge_sha) VALUES (?, 530, 530, ?, ?)').run(REPO, 'f'.repeat(40), t)
    const before = chats().length
    const seen: boolean[] = []
    const startDeploy = (async (deps: { rideAlongDecisions?: boolean }) => {
      seen.push(deps.rideAlongDecisions === true)
      return { action: 'held', code: 'ride_along_open', why: '1 commit(s) ...; waiting on decision #91', target: t, merges: [], decisionId: 91 }
    }) as never
    for (let i = 0; i < 3; i++) await runDeliveryLoopSweep({ exec: noGh, skipCleanup: true, startDeploy, liveSha: async () => 'a'.repeat(40) })
    expect(seen).toEqual([true, true, true])
    expect(db.prepare("SELECT outcome, code FROM delivery_loop_audit WHERE key LIKE 'deploy-held:91:%'").all()).toEqual([{ outcome: 'waiting', code: 'ride_along_open' }])
    expect(db.prepare("SELECT COUNT(*) AS n FROM delivery_loop_audit WHERE key = ?").get(`deploy-refused:${t}`)).toEqual({ n: 0 })
    expect(lines(530)).toEqual([])
    expect(chats().length).toBe(before)
    db.prepare('DELETE FROM delivery_loop_merges WHERE pr_number = 530').run()
  })
})

describe('cleanupCandidates (pure)', () => {
  const pr = (n: number) => `https://github.com/${REPO}/pull/${n}`
  const c = (over: Partial<CleanupCard>): CleanupCard => ({ id: 1, title: 'Fix the thing', status: 'review', type: 'task', workspace: 'ops', pr_url: null, pr_number: null, is_strategy: 0, ...over })
  const done = [c({ id: 10, status: 'done', pr_url: pr(7) }), c({ id: 11, status: 'done', title: 'Ship the feed', pr_url: pr(8) })]
  const merged = new Set([`${REPO.toLowerCase()}#8`])

  it('same PR as a done card, and a same-title twin of loop-shipped work, are cancelled', () => {
    const open = [c({ id: 20, pr_url: pr(7) }), c({ id: 21, title: 'Ship the  feed', status: 'queue' })]
    expect(cleanupCandidates(open, done, merged, new Set()).map(x => [x.id, x.supersededBy])).toEqual([[20, 10], [21, 11]])
  })
  it('never: starred, Strategy, project, production issue, money path, working, or a twin with its own open PR', () => {
    const open = [
      c({ id: 30, pr_url: pr(7), starred: 1 }),
      c({ id: 31, pr_url: pr(7), is_strategy: 1 }),
      c({ id: 32, pr_url: pr(7), type: 'project' }),
      c({ id: 33, pr_url: pr(7), origin: 'production-issue' }),
      c({ id: 34, pr_url: pr(7), title: 'Stripe payout fix' }),
      c({ id: 35, pr_url: pr(7), status: 'working' }),
      c({ id: 36, title: 'Ship the feed', pr_url: pr(99) }),
    ]
    expect(cleanupCandidates(open, done, merged, new Set([`${REPO.toLowerCase()}#99`]))).toEqual([])
  })
  it('a same-title twin of a done card the loop did NOT merge stays', () => {
    expect(cleanupCandidates([c({ id: 40 })], [c({ id: 41, status: 'done', pr_url: pr(9) })], merged, new Set())).toEqual([])
  })
})
