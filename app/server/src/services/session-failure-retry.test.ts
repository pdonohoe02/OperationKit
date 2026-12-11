import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import type { Objective } from '@operationkit/shared'

// obj 902840 — retry sessions that stop early and tell the owner bot once:
//  1. a usage limit on one seat resumes the card on ANOTHER connected seat of the
//     same engine (Claude and, new, Codex); none free = queued, never cross-engine;
//  2. a dead no-output session is retried once with the same context, and a full
//     disk parks it to wait for space, after which the host-disk tick restarts it;
//  3. repeated failures of one card produce ONE owner-bot alert per failure type;
//  4. the stall watchdog does not restart a card that waits on disk or a seat.

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-session-failure-'))
process.env.CC_ACCOUNT_ROUTER_STATE_FILE = path.join(TMP, 'state.json')
process.env.CC_RATE_LIMIT_LOG = path.join(TMP, 'rate-limit.jsonl')
process.env.CC_SEAT_HOME_ROOT = path.join(TMP, 'seats')
process.env.CC_LEGACY_CODEX_HOME = path.join(TMP, 'no-legacy-codex')
process.env.GROK_HOME_DIR = path.join(TMP, 'no-legacy-grok')
process.env.SECRETS_MASTER_KEY = Buffer.alloc(32, 7).toString('base64')
process.env.DB_PATH = path.join(TMP, 'test.db')
process.env.JWT_SECRET = 'test-secret-session-failure-xxxxxx'
delete process.env.SESSION_ISOLATION
delete process.env.SESSION_JAIL_CLAUDE_OAUTH_TOKEN
delete process.env.SESSION_JAIL_ANTHROPIC_API_KEY

// The resume itself is sendFollowUp: capture it instead of spawning a CLI.
const followUps: Array<{ sessionId: string; objectiveId: number }> = []
vi.mock('./session-followup.js', () => ({
  sendFollowUp: (sessionId: string, _msg: string, o: Objective) => { followUps.push({ sessionId, objectiveId: o.id }); return sessionId },
}))
vi.mock('../ws/index.js', () => ({ broadcast: vi.fn() }))
vi.spyOn(console, 'log').mockImplementation(() => undefined)

const { initDb, getDb } = await import('../db/index.js')
const router = await import('./account-router.js')
const creds = await import('./seat-credentials.js')
const { autoResumeOnLimit } = await import('./session-auto-resume.js')
const retry = await import('./session-failure-retry.js')
const alerts = await import('./session-failure-alerts.js')
const hostDisk = await import('./host-disk-cleanup.js')
const wd = await import('./stall-watchdog.js')

beforeAll(() => { initDb() })
afterAll(() => {
  try { getDb().close() } catch { /* closed */ }
  fs.rmSync(TMP, { recursive: true, force: true })
})
beforeEach(() => {
  const db = getDb()
  for (const t of ['objectives', 'session_failure_alerts', 'followup_queue', 'activity_log']) db.prepare(`DELETE FROM ${t}`).run()
  db.prepare('DELETE FROM settings WHERE key = ?').run(hostDisk.WAITING_KEY)
  followUps.length = 0
})

function seed(over: Partial<Record<string, unknown>> = {}): Objective {
  const db = getDb()
  const r = db.prepare(
    `INSERT INTO objectives (title, agent_context, workspace, project, status, session_id, model)
     VALUES (?, 'cto', 'operationkit', 'operationkit', ?, ?, ?)`,
  ).run(over.title ?? 'Card', over.status ?? 'working', over.session_id ?? `cc-sf-${Math.random().toString(36).slice(2, 8)}`, over.model ?? 'claude-opus-5-5')
  return db.prepare('SELECT * FROM objectives WHERE id = ?').get(r.lastInsertRowid) as Objective
}
const row = (id: number) => getDb().prepare('SELECT * FROM objectives WHERE id = ?').get(id) as Record<string, unknown>

function claudeSeat(n: number) {
  const { ref, hint } = creds.storeSeatCredential(`sf${n}`, `fake-setup-token-for-tests-${String(n).repeat(16)}-abc${n}`)
  return router.addAccountSlot({ label: `Claude ${n}`, credentialKind: 'setup_token', credentialRef: ref, credentialHint: hint })
}
function codexSeat(n: number) {
  const s = router.addAccountSlot({ kind: 'codex', label: `Codex ${n}`, credentialKind: 'cli_login' })
  fs.mkdirSync(path.join(s.homeDir, '.codex'), { recursive: true })
  fs.writeFileSync(path.join(s.homeDir, '.codex', 'auth.json'), '{"fake":"codex login for tests"}')
  return s
}

describe('usage limit → resume on another connected seat of the same engine', () => {
  it('Claude: the limited seat is skipped and the card resumes on the other seat', () => {
    const a = claudeSeat(1)
    const b = claudeSeat(2)
    const card = seed()
    router.recordSessionStart(a.id, card.session_id!)
    router.recordRateLimit(a.id, new Date(Date.now() + 3600_000), "You've hit your limit")

    expect(autoResumeOnLimit(card.session_id!, card)).toBe('rotated')
    expect(followUps).toEqual([{ sessionId: card.session_id, objectiveId: card.id }])
    // The seat that resume lands on: never the limited one.
    const choice = router.chooseFollowUpAccount(a.id, undefined, 'claude')
    expect(choice.account?.id).toBe(b.id)
    expect(choice.rerouted).toBe(true)

    router.removeSeat(a.id)
    router.removeSeat(b.id)
  })

  it('Codex: rotates inside Codex seats (was skipped before), never onto a Claude seat', () => {
    const a = codexSeat(1)
    const b = codexSeat(2)
    const card = seed({ model: 'gpt-5-codex' })
    router.recordRateLimit(a.id, new Date(Date.now() + 3600_000), 'usage limit')

    expect(autoResumeOnLimit(card.session_id!, card)).toBe('rotated')
    expect(followUps).toHaveLength(1)
    expect(router.chooseFollowUpAccount(a.id, undefined, 'codex').account?.id).toBe(b.id)

    router.recordRateLimit(b.id, new Date(Date.now() + 3600_000), 'usage limit')
    const card2 = seed({ model: 'gpt-5-codex' })
    expect(autoResumeOnLimit(card2.session_id!, card2)).toBe('exhausted')
    expect(router.isQueuedForSeat(card2.id)).toBe(true)
    expect(followUps).toHaveLength(1) // nothing spawned for the queued card
    router.removeSeat(a.id)
    router.removeSeat(b.id)
  })
})

describe('no output → one retry with the same context; full disk → wait, then restart', () => {
  it('retries a dead no-output session with the same session (context kept)', async () => {
    const card = seed()
    const resumed: string[] = []
    const out = await retry.retryNoOutputDeath(card, 1, 1, {
      db: getDb(),
      diskBlocked: () => false,
      resume: (o, msg) => { resumed.push(`${o.session_id}|${msg}`) },
      noteStartReason: () => {},
    })
    expect(out).toBe('retried')
    expect(resumed).toHaveLength(1)
    expect(resumed[0]).toContain(`${card.session_id}|[auto-retry]`)
    expect(resumed[0]).toContain('automatic retry 1/1')
    expect(row(card.id).status).toBe('working')
  })

  it('a full disk parks the card instead of retrying, and the host-disk tick restarts it once space is back', async () => {
    const db = getDb()
    const card = seed()
    const resume = vi.fn()
    const out = await retry.retryNoOutputDeath(card, 1, 1, { db, diskBlocked: () => true, resume, noteStartReason: () => {}, alert: { route: () => null, alert: () => {} } })
    expect(out).toBe('waiting_for_disk')
    expect(resume).not.toHaveBeenCalled()
    expect(row(card.id)).toMatchObject({ status: 'review', session_id: null })
    expect(hostDisk.diskWaitingCards(db)).toEqual([card.id])
    // The retry note is kept for the next start.
    expect(db.prepare('SELECT message FROM followup_queue WHERE objective_id = ?').pluck().get(card.id)).toContain('[auto-retry]')

    // Still full: nothing restarts.
    const started: number[] = []
    const startCard = async (id: number) => { started.push(id); db.prepare("UPDATE objectives SET status = 'working' WHERE id = ?").run(id); return true }
    const hb = (pct: number) => () => ({ present: true, fresh: true, disk_used_pct: pct, disk_cleanup: null }) as never
    const high = await hostDisk.syncHostDiskDecision(db, TMP, Date.now(), { heartbeat: hb(97), startCard })
    expect(high.restarted).toEqual([])
    // Cleanup freed space → restarted once, and it leaves the waiting list.
    const back = await hostDisk.syncHostDiskDecision(db, TMP, Date.now(), { heartbeat: hb(60), startCard })
    expect(back.restarted).toEqual([card.id])
    expect(started).toEqual([card.id])
    expect(row(card.id).status).toBe('working')
    expect(hostDisk.diskWaitingCards(db)).toEqual([])
  })

  it('a full disk also stops a usage-limit rotation and a crash retry from spawning', () => {
    const db = getDb()
    const card = seed()
    expect(retry.waitForDiskInsteadOfRetry(card, 'resume note', 'resume on another account', { db, diskBlocked: () => true, alert: { route: () => null, alert: () => {} } })).toBe(true)
    expect(row(card.id).status).toBe('review')
    const card2 = seed()
    expect(retry.waitForDiskInsteadOfRetry(card2, 'x', 'retry', { db, diskBlocked: () => false })).toBe(false)
    expect(row(card2.id).status).toBe('working')
  })
})

describe('one owner-bot alert per card per failure type', () => {
  it('repeated failures of one card wake the owner bot once; a new type alerts once more', () => {
    const db = getDb()
    const card = seed()
    const wakes: string[] = []
    const deps = {
      route: () => ({ ok: true as const, slug: 'operation-kit-dev', userId: 1, workspace: 'operationkit' }),
      wake: (w: { eventId: string }) => { wakes.push(w.eventId) },
      alert: () => { throw new Error('no AlertBell when the owner bot is reachable') },
    }
    for (let i = 0; i < 5; i++) alerts.alertOwnerBotOnce(db, card, 'usage_limit', `limit #${i}`, deps)
    expect(wakes).toEqual([`cc_failure_${card.id}_usage_limit`])
    expect(alerts.failureOccurrences(db, card.id, 'usage_limit')).toBe(5)
    expect(alerts.alertOwnerBotOnce(db, card, 'no_output', 'empty', deps)).toBe('owner_bot')
    expect(alerts.alertOwnerBotOnce(db, card, 'no_output', 'empty', deps)).toBe('suppressed')
    expect(wakes).toHaveLength(2)
  })

  it('a card with no chat-bot owner gets one AlertBell alert instead', () => {
    const db = getDb()
    const card = seed()
    const bell: string[] = []
    const deps = { route: () => null, alert: (a: { dedupKey: string }) => { bell.push(a.dedupKey) } }
    alerts.alertOwnerBotOnce(db, card, 'crash', 'x', deps)
    alerts.alertOwnerBotOnce(db, card, 'crash', 'y', deps)
    expect(bell).toEqual([`session-failure:${card.id}:crash`])
  })

  it('a repeated stall only flags the card: one AlertBell, and the needs_agent stalled wake is suppressed', () => {
    const db = getDb()
    const card = seed()
    const notified: string[] = []
    const deps = { db, now: () => Date.now(), notify: (_r: unknown, reason: string) => { notified.push(reason) }, broadcast: () => {} }
    const stallRow = () => db.prepare('SELECT id, title, status, workspace, project, session_id, delegate_mode, last_activity_at, last_start_at, updated_at, stalled_at, stall_restarts FROM objectives WHERE id = ?').get(card.id) as never
    expect(wd.flagStalled(deps, stallRow(), 'stall one', null)).toBe(true)
    expect(alerts.repeatStalledWakeSuppressed(db, card.id)).toBe(false) // first: the owner bot is woken
    db.prepare('UPDATE objectives SET stalled_at = NULL WHERE id = ?').run(card.id) // restarted, stalls again
    expect(wd.flagStalled(deps, stallRow(), 'stall two', null)).toBe(true)
    expect(notified).toEqual(['stall one'])
    expect(alerts.repeatStalledWakeSuppressed(db, card.id)).toBe(true)
    expect(row(card.id).stalled_at).toBeTruthy() // still visible on the card
  })
})

describe('stall watchdog does not restart a card waiting on disk or a seat', () => {
  it('skips (no restart, no flag) and clears an old flag', async () => {
    const db = getDb()
    const onDisk = seed({ title: 'waits for disk' })
    const onSeat = seed({ title: 'waits for a seat' })
    const stalled = seed({ title: 'really stalled' })
    db.prepare("UPDATE objectives SET last_start_at = datetime('now', '-2 hours'), updated_at = datetime('now', '-2 hours')").run()
    db.prepare("UPDATE objectives SET stalled_at = '2026-12-10T00:00:00Z' WHERE id = ?").run(onSeat.id)
    const started: number[] = []
    const res = await wd.runStallWatchdogTick({
      db,
      now: () => Date.now(),
      transcriptPath: () => null,
      probe: () => ({ exists: false, lastWriteMs: null, cliEventsSinceSpawn: 0, phase: 'no_cli_output', toolInFlight: false }),
      isAlive: () => false,
      spawnStartMs: () => null,
      isExempt: () => false,
      waitingOn: (r) => (r.id === onDisk.id ? 'disk' : r.id === onSeat.id ? 'seat' : null),
      stop: async () => {},
      start: async (o) => { started.push(o.id); return 'cc-new' },
      noteStartReason: () => {},
      notify: () => {},
      broadcast: () => {},
    })
    expect(res.waiting.sort()).toEqual([onDisk.id, onSeat.id].sort())
    expect(res.cleared).toEqual([onSeat.id])
    expect(started).toEqual([stalled.id])
    expect(row(onSeat.id).stalled_at).toBeNull()
  })
})
