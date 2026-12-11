/**
 * obj 902830 — the app side of the host retention rules:
 *  - cardCleanupStatus: closed (done/cancelled, quiet 24h) vs open; a working card
 *    is never closed; unknown ids are in neither list;
 *  - diskVerdict: high after a recent cleanup vs still cleaning vs ok / unknown;
 *  - syncHostDiskDecision: ONE decision per high period, withdrawn when space is back;
 *    waiting cards restart once space is back (finished / working ones are dropped);
 *  - planRaise: a worker/bot ask about disk space folds into that one decision.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-host-disk-902830-'))
process.env.DB_PATH = path.join(TMP, 'db.sqlite')
process.env.JWT_SECRET = 'test-secret-902830'
process.env.TRANSCRIPT_DIR = TMP

vi.mock('node-pty', () => ({ spawn: vi.fn(), default: { spawn: vi.fn() } }))

const { getDb, initDb } = await import('../db/index.js')
const hd = await import('./host-disk-cleanup.js')
const { planRaise } = await import('./decision-raise-policy.js')
const { isDiskSpaceAsk } = await import('../lib/disk-space-ask.js')
const { parseWatcherHeartbeat } = await import('./delivery-loop/host-watcher.js')

const WS = 'operationkit'
const NOW = Date.parse('2026-12-10T20:00:00Z')

function card(status: string, updatedAt: string, extra: { deleted?: boolean } = {}): number {
  const db = getDb()
  return Number(db.prepare(
    `INSERT INTO objectives (title, workspace, status, updated_at, deleted_at) VALUES (?, ?, ?, ?, ?)`,
  ).run(`card ${status}`, WS, status, updatedAt, extra.deleted ? updatedAt : null).lastInsertRowid)
}

function hb(o: Record<string, unknown>) {
  return parseWatcherHeartbeat(JSON.stringify({ v: 1, at: '2026-12-10T19:59:00Z', enabled: true, head: '', update_running: false, next_allowed_at: null, last: null, ...o }), NOW)
}

beforeAll(() => {
  initDb()
  getDb().prepare("INSERT OR IGNORE INTO users (username, password_hash, role) VALUES ('admin', 'x', 'admin')").run()
  try { getDb().prepare('INSERT OR IGNORE INTO workspaces (slug, name) VALUES (?, ?)').run(WS, 'Operation Kit') } catch { /* schema differs */ }
})
afterAll(() => { fs.rmSync(TMP, { recursive: true, force: true }) })

describe('cardCleanupStatus', () => {
  it('closed only when finished AND quiet for the hours; open when not finished; unknown in neither', () => {
    const doneOld = card('done', '2026-12-08 10:00:00')
    const cancelledOld = card('cancelled', '2026-12-01T00:00:00Z')
    const doneNew = card('done', '2026-12-10 12:00:00')
    const working = card('working', '2026-11-01 00:00:00')
    const review = card('review', '2026-11-01 00:00:00')
    const deletedOld = card('queue', '2026-11-01 00:00:00', { deleted: true })
    const deletedWorking = card('working', '2026-11-01 00:00:00', { deleted: true })
    const r = hd.cardCleanupStatus(getDb(), [doneOld, cancelledOld, doneNew, working, review, deletedOld, deletedWorking, 99999999], 24, NOW)
    expect(r.closed.sort()).toEqual([doneOld, cancelledOld, deletedOld].sort())
    expect(r.open.sort()).toEqual([working, review, deletedWorking].sort())
    expect(r.closed).not.toContain(doneNew)
    expect([...r.closed, ...r.open]).not.toContain(99999999)
  })
})

describe('diskVerdict', () => {
  it('reads the heartbeat', () => {
    expect(hd.diskVerdict(hb({}), NOW)).toEqual({ state: 'unknown' })
    expect(hd.diskVerdict(hb({ disk_used_pct: 60 }), NOW)).toEqual({ state: 'ok', pct: 60 })
    expect(hd.diskVerdict(hb({ disk_used_pct: 90 }), NOW)).toEqual({ state: 'high_cleaning', pct: 90 })
    expect(hd.diskVerdict(hb({ disk_used_pct: 90, disk_cleanup: { at: '2026-12-10T19:30:00Z', reason: 'timer', before_pct: 92, after_pct: 90, removed: 3 } }), NOW))
      .toEqual({ state: 'high_after_cleanup', pct: 90, afterPct: 90 })
    // an old cleanup does not count: the next run cleans first
    expect(hd.diskVerdict(hb({ disk_used_pct: 90, disk_cleanup: { at: '2026-12-10T10:00:00Z', after_pct: 90 } }), NOW).state).toBe('high_cleaning')
    // a stale heartbeat is unknown
    expect(hd.diskVerdict(hb({ at: '2026-12-10T10:00:00Z', disk_used_pct: 99 }), NOW)).toEqual({ state: 'unknown' })
  })
})

describe('syncHostDiskDecision', () => {
  const high = () => hb({ disk_used_pct: 91, disk_cleanup: { at: '2026-12-10T19:50:00Z', reason: 'preflight', before_pct: 95, after_pct: 91, removed: 40 } })

  it('raises ONE decision while high after a cleanup, folds disk asks into it, withdraws it and restarts waiting cards once space is back', async () => {
    const db = getDb()
    const waitingReview = card('review', '2026-12-10 19:00:00')
    const waitingDone = card('done', '2026-12-10 19:00:00')
    hd.noteDiskWaitingCard(db, waitingReview)
    hd.noteDiskWaitingCard(db, waitingReview)
    hd.noteDiskWaitingCard(db, waitingDone)
    expect(hd.diskWaitingCards(db)).toEqual([waitingReview, waitingDone])

    const started: number[] = []
    const startCard = async (id: number) => { started.push(id); return true }
    const r1 = await hd.syncHostDiskDecision(db, TMP, NOW, { heartbeat: high, startCard })
    expect(r1.verdict).toBe('high_after_cleanup')
    expect(r1.raised).toBeTypeOf('number')
    expect(r1.restarted).toEqual([])
    const r2 = await hd.syncHostDiskDecision(db, TMP, NOW, { heartbeat: high, startCard })
    expect(r2.raised).toBeNull()
    const open = db.prepare("SELECT COUNT(*) AS c FROM decisions d JOIN objectives o ON o.id = d.objective_id WHERE o.origin = 'host-disk' AND d.state = 'open'").get() as { c: number }
    expect(open.c).toBe(1)

    // a card's own disk ask folds into it
    const b = {
      context: 'Card #902819 could not restart: the server disk is 100% full.',
      question: 'How do you want to free disk space so the card can finish?',
      options: [
        { key: 'A', label: 'Delete old backups', pros: ['x'], cons: ['destructive'], next: 'delete' },
        { key: 'B', label: 'Add disk', pros: ['x'], cons: ['costs money'], next: 'pay' },
      ],
      recommended: 'A', recommended_why: 'cheap',
    }
    expect(isDiskSpaceAsk(b)).toBe(true)
    const plan = planRaise(db, { objectiveId: waitingReview, loopId: null, workspace: WS, agentSlug: 'operation-kit-dev', briefing: b })
    expect(plan).toMatchObject({ action: 'merged', existingId: r1.raised })

    // space back: withdrawn, the review card restarts, the done card is dropped
    const ok = () => hb({ disk_used_pct: 57 })
    const r3 = await hd.syncHostDiskDecision(db, TMP, NOW, { heartbeat: ok, startCard })
    expect(r3.withdrawn).toBe(r1.raised)
    expect(r3.restarted).toEqual([waitingReview])
    expect(started).toEqual([waitingReview])
    expect(hd.diskWaitingCards(db)).toEqual([])
    const st = db.prepare('SELECT state, withdrawn_reason FROM decisions WHERE id = ?').get(r1.raised) as { state: string; withdrawn_reason: string }
    expect(st.state).toBe('withdrawn')
    expect(st.withdrawn_reason).toMatch(/disk space is back/)

    // high again later: a new (single) decision
    const r4 = await hd.syncHostDiskDecision(db, TMP, NOW, { heartbeat: high, startCard })
    expect(r4.raised).toBeTypeOf('number')
    expect(r4.raised).not.toBe(r1.raised)
  })

  it('still cleaning (no recent cleanup) raises nothing; a failed restart keeps the card waiting', async () => {
    const db = getDb()
    db.prepare("DELETE FROM settings WHERE key = 'host_disk_decision_id'").run()
    const r = await hd.syncHostDiskDecision(db, TMP, NOW, { heartbeat: () => hb({ disk_used_pct: 92 }) })
    expect(r).toMatchObject({ verdict: 'high_cleaning', raised: null })
    const c = card('review', '2026-12-10 19:00:00')
    hd.noteDiskWaitingCard(db, c)
    const r2 = await hd.syncHostDiskDecision(db, TMP, NOW, { heartbeat: () => hb({ disk_used_pct: 50 }), startCard: async () => false })
    expect(r2.restarted).toEqual([])
    expect(hd.diskWaitingCards(db)).toContain(c)
  })

  it('kill switch: no decision', async () => {
    const db = getDb()
    db.prepare("DELETE FROM settings WHERE key = 'host_disk_decision_id'").run()
    db.prepare("INSERT INTO settings (key, value) VALUES ('host_disk_decision_enabled', '0') ON CONFLICT(key) DO UPDATE SET value = '0'").run()
    const r = await hd.syncHostDiskDecision(db, TMP, NOW, { heartbeat: high })
    expect(r.raised).toBeNull()
    db.prepare("DELETE FROM settings WHERE key = 'host_disk_decision_enabled'").run()
  })
})

describe('isDiskSpaceAsk', () => {
  it('matches disk-space asks only', () => {
    expect(isDiskSpaceAsk({ question: 'Free disk space now?', context: '' })).toBe(true)
    expect(isDiskSpaceAsk({ question: 'Retry?', context: 'write failed: ENOSPC' })).toBe(true)
    expect(isDiskSpaceAsk({ question: 'Merge PR 12?', context: 'CI green.' })).toBe(false)
  })
})
