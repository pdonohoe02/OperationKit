/**
 * Workflows page: every real automation (obj 902559).
 *
 * Seeds the live server's 18 routines (fixture) into a temp DB and checks the
 * unified list, the in-flight rule, the routine_runs close-out, folder CRUD,
 * the host-snapshot reader (present / missing) and the background services.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import express from 'express'
import type { AddressInfo } from 'net'

// The terminal bridge is never used here; no native build needed.
vi.mock('node-pty', () => ({ spawn: () => { throw new Error('node-pty is not available in automations tests') } }))

const TMP_DB = path.join(os.tmpdir(), `cc-automations-test-${process.pid}-${Date.now()}.db`)
const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-automations-'))
process.env.DB_PATH = TMP_DB
process.env.PORT = '59951'

const { initDb, getDb } = await import('../../db/index.js')
const { buildAutomations } = await import('./list.js')
const { createFolder, renameFolder, deleteFolder, moveAutomation, listFolders, FolderError } = await import('./folders.js')
const { closeEndedRoutineRuns } = await import('../routine-run-closeout.js')
const { routineInFlight } = await import('./in-flight.js')
const { LIVE_ROUTINES, seedLiveRoutines } = await import('./__fixtures__/live-routines.js')
const { countAutomations, AUTOMATION_KINDS, AUTOMATION_STATUSES, AUTOMATION_ID_RE } = await import('../../../../shared/automations.js')
const { BACKGROUND_SERVICES } = await import('./background-services.js')
const { listRoutineExecutions } = await import('../routine-runs.js')
const automationsRouter = (await import('../../routes/admin-automations.js')).default

const NOW = new Date('2026-12-07T11:30:00.000Z')
const HOST_FILE = path.join(TMP_DIR, 'host-schedules.json')
let seeded: ReturnType<typeof seedLiveRoutines>

function writeHost(): void {
  fs.writeFileSync(HOST_FILE, JSON.stringify({
    version: 1, generated_at: '2026-12-07T11:20:00Z', host_tz: 'UTC', cron_available: true, timers_available: true,
    cron: [
      { file: 'operationkit-backup', schedule: '30 3 * * *', tz: 'UTC', user: 'root', command: 'flock -n /run/operationkit-backup.lock bash /opt/operationkit-src/install/backup.sh run --label nightly', log: '/opt/operationkit/logs/backup.log' },
      { file: 'operationkit-secrets-audit-retention', schedule: '15 4 1 * *', tz: 'UTC', user: 'root', command: 'docker exec command-center tsx server/src/scripts/secrets-audit-retention.ts --apply', log: '/opt/operationkit/logs/secrets-audit-retention.log' },
    ],
    timers: [{ unit: 'b2-backup.timer', description: 'Nightly restic backup to Backblaze B2', on_calendar: '*-*-* 03:30:00 America/New_York', enabled: 'disabled', active: 'inactive', next: '', last: '', service: 'b2-backup.service' }],
  }))
}

beforeAll(() => {
  for (const f of [TMP_DB, `${TMP_DB}-wal`, `${TMP_DB}-shm`]) if (fs.existsSync(f)) fs.unlinkSync(f)
  initDb()
  getDb().prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('routines_enabled', '1')").run()
  seeded = seedLiveRoutines(getDb() as never)
  writeHost()
})

afterAll(() => {
  try { getDb().close() } catch { /* ignore */ }
  for (const f of [TMP_DB, `${TMP_DB}-wal`, `${TMP_DB}-shm`]) if (fs.existsSync(f)) fs.unlinkSync(f)
  fs.rmSync(TMP_DIR, { recursive: true, force: true })
})

const build = (extra: Parameters<typeof buildAutomations>[1] = {}) =>
  buildAutomations(getDb(), { now: NOW, hostFile: HOST_FILE, clockTz: 'UTC', env: {}, scratch: false, ...extra })

describe('unified list', () => {
  it('lists all 18 routines, the host cron jobs, the b2 timer and the background services', () => {
    const r = build()
    const byKind = (k: string) => r.items.filter(i => i.kind === k)
    expect(byKind('scheduled-task')).toHaveLength(18)
    expect(byKind('host-cron').map(i => i.id)).toEqual(['host-cron:operationkit-backup', 'host-cron:operationkit-secrets-audit-retention'])
    expect(byKind('systemd-timer').map(i => i.id)).toEqual(['systemd:b2-backup'])
    expect(byKind('background-service')).toHaveLength(BACKGROUND_SERVICES.length)
    for (const i of r.items) {
      expect(AUTOMATION_KINDS).toContain(i.kind)
      expect(AUTOMATION_STATUSES).toContain(i.status)
      expect(i.id).toMatch(AUTOMATION_ID_RE)
      expect(typeof i.name).toBe('string')
      expect(i.description.length).toBeGreaterThan(5)
    }
    expect(new Set(r.items.map(i => i.id)).size).toBe(r.items.length)
    expect(r.sources.find(s => s.source === 'host-schedules')).toMatchObject({ available: true })
    expect(r.routine_clock_tz).toBe('UTC')
  })

  it('1 active scheduled task (High Agency) and 17 paused, with workspace from the template', () => {
    const tasks = build().items.filter(i => i.kind === 'scheduled-task')
    const active = tasks.filter(t => t.status === 'active')
    expect(active.map(t => t.id)).toEqual(['routine:900553'])
    expect(active[0]).toMatchObject({ workspace: 'operationkit', next_run_at: '2026-12-07T12:28:00.000Z', routine_id: 900553 })
    const paused = tasks.filter(t => t.status === 'paused')
    expect(paused).toHaveLength(17)
    for (const p of paused) {
      expect(p.next_run_at).toBeNull()
      expect(p.schedule.next_fire_at).not.toBeNull() // still known, for the local-time description
    }
    const ws = (w: string) => tasks.filter(t => t.workspace === w).length
    // Expected per-workspace counts come from the fixture, not literal names: the
    // public mirror rewrites workspace names (e.g. two of them to one), so the
    // live split 13 / 1 / 3 / 1 is only asserted through the fixture's own values.
    const expected = new Map<string, number>()
    for (const r of LIVE_ROUTINES) expected.set(r.workspace, (expected.get(r.workspace) ?? 0) + 1)
    expect(expected.size).toBeGreaterThan(1)
    for (const [w, n] of expected) expect(ws(w), w).toBe(n)
  })

  it('auto-paused and scheduler-off states', () => {
    const db = getDb()
    db.prepare("UPDATE routines SET auto_paused_at = '2026-11-17T06:07:00Z', auto_pause_reason = '5 failures in a row' WHERE id = 900540").run()
    expect(build().items.find(i => i.id === 'routine:900540')).toMatchObject({ status: 'auto-paused' })
    db.prepare("UPDATE settings SET value = '0' WHERE key = 'routines_enabled'").run()
    const off = build().items.find(i => i.id === 'routine:900553')!
    expect(off.status).toBe('paused')
    expect(off.status_reason).toMatch(/scheduler is off/)
    db.prepare("UPDATE settings SET value = '1' WHERE key = 'routines_enabled'").run()
    db.prepare('UPDATE routines SET auto_paused_at = NULL, auto_pause_reason = NULL WHERE id = 900540').run()
  })

  it('host cron is active with a next run; the disabled b2 timer is "disabled"', () => {
    const items = build().items
    expect(items.find(i => i.id === 'host-cron:operationkit-backup')).toMatchObject({
      status: 'active', workspace: null, next_run_at: '2026-12-08T03:30:00.000Z',
      action: { type: 'command', log: '/opt/operationkit/logs/backup.log' },
    })
    expect(items.find(i => i.id === 'host-cron:operationkit-secrets-audit-retention')?.next_run_at).toBe('2027-01-01T04:15:00.000Z')
    expect(items.find(i => i.id === 'systemd:b2-backup')).toMatchObject({ status: 'disabled', next_run_at: null })
  })

  it('host source missing → an honest "not available" line and no host rows', () => {
    const r = build({ hostFile: path.join(TMP_DIR, 'nope.json') })
    expect(r.items.some(i => i.kind === 'host-cron' || i.kind === 'systemd-timer')).toBe(false)
    const src = r.sources.find(s => s.source === 'host-schedules')!
    expect(src.available).toBe(false)
    expect(src.note).toMatch(/Not available on this install/)
    expect(build({ hostFile: null }).sources.find(s => s.source === 'host-schedules')?.available).toBe(false)
  })

  it('background services read their switch (never write it) and are off on a scratch copy', () => {
    const db = getDb()
    const before = db.prepare("SELECT key, value FROM settings WHERE key IN ('kitchen_loop_enabled','loops_enabled') ORDER BY key").all()
    db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('loops_enabled', '1')").run()
    const items = build().items
    expect(items.find(i => i.id === 'service:loops-sweep')?.status).toBe('active')
    expect(items.find(i => i.id === 'service:kitchen-loop')).toMatchObject({ status: 'disabled', action: { setting_key: 'kitchen_loop_enabled' } })
    expect(items.find(i => i.id === 'service:state-poller')?.status).toBe('active')
    const scratch = build({ scratch: true }).items
    expect(scratch.find(i => i.id === 'service:state-poller')).toMatchObject({ status: 'disabled' })
    expect(scratch.find(i => i.id === 'service:state-poller')?.status_reason).toMatch(/scratch/)
    db.prepare("DELETE FROM settings WHERE key = 'loops_enabled'").run()
    for (const row of before as { key: string; value: string }[]) db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run(row.key, row.value)
  })

  it('building the list writes nothing (routines and settings unchanged)', () => {
    const snap = () => JSON.stringify([
      getDb().prepare('SELECT * FROM routines ORDER BY id').all(),
      getDb().prepare('SELECT * FROM settings ORDER BY key').all(),
    ])
    const a = snap()
    build()
    expect(snap()).toBe(a)
  })

  it('header counts come from the same list', () => {
    const r = build()
    const c = countAutomations(r.items)
    expect(c.total).toBe(r.items.length)
    expect(c.active + c.paused).toBe(c.total)
  })
})

describe('in flight', () => {
  it('cancelled and review cards never count; a paused task counts only live sessions', () => {
    const db = getDb()
    expect(routineInFlight(db, 900536, false)).toBe(0) // 6 cancelled + 2 review
    expect(routineInFlight(db, 900536, true)).toBe(0)
    expect(routineInFlight(db, 900537, false)).toBe(0)
    const q = Number(db.prepare("INSERT INTO objectives (title, agent_context, workspace, status, routine_id) VALUES ('q', 'cto', 'your-org', 'queue', 900536)").run().lastInsertRowid)
    expect(routineInFlight(db, 900536, true)).toBe(1)
    expect(routineInFlight(db, 900536, false)).toBe(0) // queued, no live session, task paused
    db.prepare("UPDATE objectives SET status = 'working' WHERE id = ?").run(q)
    expect(routineInFlight(db, 900536, false)).toBe(1)
    expect(build().items.find(i => i.id === 'routine:900536')?.in_flight).toBe(1)
    db.prepare("UPDATE objectives SET status = 'cancelled' WHERE id = ?").run(q)
    expect(build().items.find(i => i.id === 'routine:900536')?.in_flight).toBe(0)
  })
})

describe('routine_runs close-out', () => {
  it('closes dispatched rows whose card ended, from the card status; idempotent; routines untouched', () => {
    const db = getDb()
    const routinesBefore = JSON.stringify(db.prepare('SELECT * FROM routines ORDER BY id').all())
    const row = (id: number) => db.prepare('SELECT status, reason, ended_at FROM routine_runs WHERE id = ?').get(id) as { status: string; reason: string | null; ended_at: string | null }
    // A dispatched row whose card is still working stays dispatched.
    const live = Number(db.prepare("INSERT INTO objectives (title, agent_context, workspace, status, routine_id) VALUES ('live', 'cto', 'operationkit', 'working', 900553)").run().lastInsertRowid)
    const liveRun = Number(db.prepare("INSERT INTO routine_runs (routine_id, kind, source, status, objective_id, started_at) VALUES (900553, 'ai', 'cron', 'dispatched', ?, '2026-12-07T11:28:00Z')").run(live).lastInsertRowid)

    // One card's hook first.
    expect(closeEndedRoutineRuns(db, { objectiveId: seeded.cards['900553'][0] })).toBe(1)
    expect(row(seeded.stuckRuns[0])).toMatchObject({ status: 'succeeded', ended_at: '2026-11-15T11:00:00.000Z' })
    // Then the sweep (the backfill) closes the rest.
    expect(closeEndedRoutineRuns(db)).toBe(2)
    expect(row(seeded.stuckRuns[1]).status).toBe('alert')
    expect(row(seeded.stuckRuns[2])).toMatchObject({ status: 'failed', reason: 'card cancelled' })
    expect(row(liveRun).status).toBe('dispatched')
    expect(closeEndedRoutineRuns(db)).toBe(0)
    expect(JSON.stringify(db.prepare('SELECT * FROM routines ORDER BY id').all())).toBe(routinesBefore)

    // The Executions view still reads the card: the cancelled one says cancelled.
    const r = db.prepare('SELECT * FROM routines WHERE id = 900553').get() as never
    const list = listRoutineExecutions(db, r, 50)
    expect(list.find(e => e.routine_run_id === seeded.stuckRuns[2])?.status).toBe('cancelled')
    expect(list.find(e => e.routine_run_id === seeded.stuckRuns[1])?.status).toBe('needs_review')
    expect(list.some(e => e.status === ('dispatched' as never))).toBe(false)
    db.prepare("UPDATE objectives SET status = 'done' WHERE id = ?").run(live)
    expect(closeEndedRoutineRuns(db, { objectiveId: live })).toBe(1)
  })
})

describe('folders', () => {
  it('create, rename, move, unfile, delete only when empty', () => {
    const db = getDb()
    const f = createFolder(db, { name: '  Nightly   jobs ' })
    expect(f.name).toBe('Nightly jobs')
    expect(renameFolder(db, f.id, { name: 'Backups' }).name).toBe('Backups')
    expect(() => createFolder(db, { name: '' })).toThrow(FolderError)
    moveAutomation(db, 'host-cron:operationkit-backup', f.id)
    moveAutomation(db, 'routine:900553', f.id)
    expect(build().items.filter(i => i.folder_id === f.id).map(i => i.id).sort()).toEqual(['host-cron:operationkit-backup', 'routine:900553'])
    try { deleteFolder(db, f.id); expect.unreachable() } catch (e) {
      expect(e).toBeInstanceOf(FolderError)
      expect((e as InstanceType<typeof FolderError>).status).toBe(409)
      expect((e as Error).message).toMatch(/still has 2 automations/)
    }
    moveAutomation(db, 'host-cron:operationkit-backup', null)
    moveAutomation(db, 'routine:900553', null)
    deleteFolder(db, f.id)
    expect(listFolders(db).some(x => x.id === f.id)).toBe(false)
    expect(() => moveAutomation(db, 'routine:900553', 999999)).toThrow(/does not exist/)
    expect(() => moveAutomation(db, 'not an id', null)).toThrow(/not an automation id/)
  })

  it('folders never change enabled/paused state', () => {
    const db = getDb()
    const before = JSON.stringify(db.prepare('SELECT id, enabled, auto_paused_at FROM routines ORDER BY id').all())
    const f = createFolder(db, { name: 'Paused stuff' })
    for (const r of LIVE_ROUTINES) moveAutomation(db, `routine:${r.id}`, f.id)
    expect(JSON.stringify(db.prepare('SELECT id, enabled, auto_paused_at FROM routines ORDER BY id').all())).toBe(before)
    for (const r of LIVE_ROUTINES) moveAutomation(db, `routine:${r.id}`, null)
    deleteFolder(db, f.id)
  })

  it('routes: list, create, rename, move, delete-nonempty 409 with a plain message', async () => {
    const app = express()
    app.use(express.json())
    app.use('/api/admin', automationsRouter)
    const server = app.listen(0)
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/admin`
    const j = (method: string, url: string, body?: unknown) =>
      fetch(base + url, { method, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined })
    try {
      const list = await (await j('GET', '/automations')).json() as { items: unknown[]; folders: unknown[]; sources: unknown[] }
      expect(list.items.length).toBeGreaterThan(18)
      const created = await j('POST', '/automation-folders', { name: 'Ops' })
      expect(created.status).toBe(201)
      const { folder } = await created.json() as { folder: { id: number } }
      expect((await j('PATCH', `/automation-folders/${folder.id}`, { name: 'Ops jobs' })).status).toBe(200)
      expect((await j('PUT', '/automations/folder', { automation_id: 'systemd:b2-backup', folder_id: folder.id })).status).toBe(200)
      const del = await j('DELETE', `/automation-folders/${folder.id}`)
      expect(del.status).toBe(409)
      expect(await del.json()).toMatchObject({ code: 'folder_not_empty', error: expect.stringMatching(/Move it out first/) })
      expect((await j('PUT', '/automations/folder', { automation_id: 'systemd:b2-backup', folder_id: null })).status).toBe(200)
      expect((await j('DELETE', `/automation-folders/${folder.id}`)).status).toBe(200)
      expect((await j('PATCH', `/automation-folders/${folder.id}`, { name: 'x' })).status).toBe(404)
    } finally {
      server.close()
    }
  })
})

describe('New scheduled task (POST /api/admin/strategy-jobs) without a strategy', () => {
  it('creates the routine, files no strategy card, ignores strategy_title, still links an existing strategy id', async () => {
    const jobsRouter = (await import('../../routes/admin-jobs.js')).default
    const app = express()
    app.use(express.json())
    app.use('/api/admin', jobsRouter)
    const server = app.listen(0)
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/admin`
    const post = (body: unknown) => fetch(`${base}/strategy-jobs`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
    const db = getDb()
    const objectives = () => (db.prepare('SELECT COUNT(*) AS n FROM objectives').get() as { n: number }).n
    try {
      const n0 = objectives()
      const res = await post({ workspace: 'operationkit', job_title: 'Weekly digest', job_prompt: 'Summarise the week.', cadence: 'weekly', hour: 14, minute: 7, day_of_week: 1, enabled: false, strategy_title: 'Old strategy name' })
      expect(res.status).toBe(201)
      const body = await res.json() as { strategy: unknown; routine: { name: string; cron_expr: string; strategy_objective_id: number | null; enabled: number } }
      expect(body.strategy).toBeNull()
      expect(body.routine).toMatchObject({ name: 'task-weekly-digest', cron_expr: '7 14 * * 1', strategy_objective_id: null, enabled: 0 })
      expect(objectives()).toBe(n0) // no strategy card filed
      // An old caller naming an existing strategy card keeps the link.
      const sid = Number(db.prepare("INSERT INTO objectives (title, agent_context, workspace, status, delegate_mode) VALUES ('S', 'cto', 'operationkit', 'review', 1)").run().lastInsertRowid)
      const linked = await (await post({ workspace: 'operationkit', job_title: 'Linked', job_prompt: 'x', cadence: 'daily', strategy_objective_id: sid })).json() as { routine: { strategy_objective_id: number } }
      expect(linked.routine.strategy_objective_id).toBe(sid)
      // GET /routines: in flight follows the new rule, and the routine clock zone is reported.
      const list = await (await fetch(`${base}/routines`)).json() as { routine_clock_tz: string; routines: { id: number; pending: number; schedule_next_at: string | null }[] }
      expect(typeof list.routine_clock_tz).toBe('string')
      expect(list.routines.find(r => r.id === 900536)?.pending).toBe(0)
      expect(list.routines.find(r => r.id === 900536)?.schedule_next_at).toBeTruthy()
    } finally {
      server.close()
    }
  })
})
