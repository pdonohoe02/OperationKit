import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

// obj 902840 — the poller's DEAD branch, driven for real (handleDeadSessionOutcome):
// a session that died with no output is retried ONCE with the same session (its
// context), the second no-output death blocks the card and tells the owner bot
// once, and a death while the disk is full waits for space instead of spawning.

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-902840-poller-'))
process.env.DB_PATH = path.join(TMP, 'db.sqlite')
process.env.JWT_SECRET = 'test-secret-poller-retry-xxxxxx'
process.env.TRANSCRIPT_DIR = TMP
process.env.PROJECTS_DIR = TMP

vi.mock('../ws/index.js', () => ({ broadcast: vi.fn(), broadcastToObjective: vi.fn() }))
vi.mock('./notifier.js', () => ({ sendTelegram: vi.fn(), insertAlert: vi.fn() }))
vi.mock('./session-intel-pipeline.js', () => ({ queueExtraction: vi.fn() }))
vi.mock('./session-control.js', async (orig) => ({
  ...(await (orig() as Promise<Record<string, unknown>>)),
  killTmuxByName: () => true,
}))
// The resume is sendFollowUpHeld: record it instead of spawning a CLI.
const resumed: Array<{ sessionId: string; message: string }> = []
vi.mock('./session-followup.js', async (orig) => ({
  ...(await (orig() as Promise<Record<string, unknown>>)),
  sendFollowUpHeld: (sessionId: string, message: string) => { resumed.push({ sessionId, message }); return sessionId },
}))
// The server disk, switchable per test.
let diskFull = false
vi.mock('../lib/host-disk.js', async (orig) => ({
  ...(await (orig() as Promise<Record<string, unknown>>)),
  readHostDisk: () => (diskFull
    ? { totalBytes: 100, availBytes: 0, usedPct: 100 }
    : { totalBytes: 100 * 2 ** 30, availBytes: 90 * 2 ** 30, usedPct: 10 }),
}))

const { getDb, initDb } = await import('../db/index.js')
const { handleDeadSessionOutcome } = await import('./poller-loop.js')
const { getAttempts } = await import('./job-accounting.js')
const { diskWaitingCards } = await import('./host-disk-cleanup.js')
const { failureOccurrences } = await import('./session-failure-alerts.js')

beforeAll(() => { initDb() })
afterAll(() => {
  try { getDb().close() } catch { /* closed */ }
  fs.rmSync(TMP, { recursive: true, force: true })
})
beforeEach(() => { resumed.length = 0; diskFull = false })

let nextId = 9028400
function seedNoOutputDeath() {
  const id = nextId++
  const sessionId = `cc-${id}-s1`
  getDb().prepare(
    `INSERT INTO objectives (id, title, type, status, effort, session_id, project, workspace, create_pr, delegate_mode)
     VALUES (?, ?, 'task', 'working', 'normal', ?, 'operationkit', 'operationkit', 0, 0)`,
  ).run(id, `obj ${id}`, sessionId)
  // A transcript that exists (so not a startup failure) and holds no tool use.
  fs.writeFileSync(path.join(TMP, `${sessionId}.jsonl`), JSON.stringify({ type: 'system', subtype: 'init', session_id: sessionId }) + '\n')
  fs.writeFileSync(path.join(TMP, `${sessionId}.log`), '[wrapper] Starting\n')
  return { id, sessionId }
}
const card = (id: number) => getDb().prepare('SELECT * FROM objectives WHERE id = ?').get(id) as Record<string, unknown>

describe('dead no-output session', () => {
  it('is retried once with the same session, then blocked with ONE owner-bot note', async () => {
    const { id, sessionId } = seedNoOutputDeath()

    expect(await handleDeadSessionOutcome(card(id) as never)).toBe(true)
    expect(resumed).toHaveLength(1)
    expect(resumed[0].sessionId).toBe(sessionId) // same session = same context
    expect(resumed[0].message).toContain('[auto-retry]')
    expect(card(id).status).toBe('working')
    expect(getAttempts(getDb(), id, 'noop_respawn')).toBe(1)

    // The retry also ended with nothing: no second retry, the card is blocked.
    getDb().prepare("UPDATE objectives SET status = 'working', session_id = ? WHERE id = ?").run(sessionId, id)
    expect(await handleDeadSessionOutcome(card(id) as never)).toBe(true)
    expect(resumed).toHaveLength(1)
    expect(card(id)).toMatchObject({ status: 'review', ai_review_verdict: 'blocked' })
    expect(failureOccurrences(getDb(), id, 'no_output')).toBe(1)
  })

  it('waits for disk space instead of retrying into a full disk', async () => {
    const { id } = seedNoOutputDeath()
    diskFull = true
    expect(await handleDeadSessionOutcome(card(id) as never)).toBe(true)
    expect(resumed).toHaveLength(0)
    expect(card(id)).toMatchObject({ status: 'review', session_id: null })
    expect(diskWaitingCards(getDb())).toContain(id)
    expect(failureOccurrences(getDb(), id, 'disk_full')).toBe(1)
    expect(getDb().prepare('SELECT COUNT(*) FROM session_leases WHERE objective_id = ? AND released_at IS NULL').pluck().get(id)).toBe(0)
  })
})
