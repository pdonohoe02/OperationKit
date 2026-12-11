/**
 * obj 902604 (client issue #6) — Pause / Turn on a routine from the app.
 *
 * POST /api/admin/routines/:id/pause and /enable: admin only, an activity row each,
 * the scheduler never fires a paused routine, and a paused routine never raises
 * (and clears) the "stopped firing" alert. No real process or card spawn runs: the
 * script executor is stubbed and PORT points at a dead port.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import http from 'http'
import express from 'express'
import cookieParser from 'cookie-parser'
import jwt from 'jsonwebtoken'
import bcrypt from 'bcrypt'

process.env.JWT_SECRET = 'test-secret-routine-pause-xx'
process.env.ALERTS_ENABLED = 'false'
process.env.PORT = '59947'
const TMP_DB = path.join(os.tmpdir(), `cc-routine-pause-test-${process.pid}-${Date.now()}.db`)
process.env.DB_PATH = TMP_DB

const { initDb, getDb } = await import('../db/index.js')
const { default: adminRouter } = await import('./admin.js')
const { runRoutineTickForTests } = await import('../services/routine-scheduler.js')
const { _setScriptExecutorForTests } = await import('../services/routine-script.js')
const { _resetDedupForTests } = await import('../services/notifier.js')

let server: http.Server
let base: string
let adminId: number
let memberId: number

const cookieFor = (id: number, username: string, role: 'admin' | 'member') =>
  `token=${jwt.sign({ id, username, role }, process.env.JWT_SECRET as string, { expiresIn: '1h' })}`

async function post(url: string, cookie: string | null) {
  const res = await fetch(`${base}${url}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
  })
  let json: any = null
  try { json = await res.json() } catch { /* not json */ }
  return { status: res.status, json }
}

function seedRoutine(name: string, cron = '0 3 * * *', kind: 'ai' | 'script' = 'script'): number {
  const id = Number(
    getDb()
      .prepare(`INSERT INTO routines (name, cron_expr, objective_template, enabled, max_queue_depth) VALUES (?, ?, '{}', 1, 5)`)
      .run(name, cron).lastInsertRowid,
  )
  if (kind === 'script') getDb().prepare("UPDATE routines SET kind = 'script', script_command = 'true' WHERE id = ?").run(id)
  return id
}
const row = (id: number) => getDb().prepare('SELECT * FROM routines WHERE id = ?').get(id) as { enabled: number; auto_paused_at: string | null; consecutive_failures: number }
const activity = (kind: string, id: number) =>
  (getDb().prepare('SELECT metadata FROM activity_log').all() as { metadata: string | null }[])
    .map(r => (r.metadata ? JSON.parse(r.metadata) : {}))
    .filter(m => m.kind === kind && m.routine_id === id)
const unreadOverdue = (id: number) =>
  getDb().prepare('SELECT COUNT(*) AS n FROM alerts WHERE dedup_key = ? AND acked_at IS NULL').get(`routine-overdue-${id}`) as { n: number }

beforeAll(async () => {
  for (const s of ['', '-wal', '-shm']) if (fs.existsSync(`${TMP_DB}${s}`)) fs.unlinkSync(`${TMP_DB}${s}`)
  initDb()
  adminId = Number(getDb().prepare("INSERT INTO users (username, password_hash, role) VALUES ('owner', ?, 'admin')").run(bcrypt.hashSync('x', 4)).lastInsertRowid)
  memberId = Number(getDb().prepare("INSERT INTO users (username, password_hash, role) VALUES ('member1', ?, 'member')").run(bcrypt.hashSync('x', 4)).lastInsertRowid)
  getDb().prepare("INSERT INTO settings (key, value) VALUES ('routines_enabled', '1') ON CONFLICT(key) DO UPDATE SET value = '1'").run()
  const app = express()
  app.use(express.json())
  app.use(cookieParser())
  app.use('/api/admin', adminRouter)
  await new Promise<void>(resolve => { server = app.listen(0, '127.0.0.1', () => resolve()) })
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`
})

afterAll(async () => {
  _setScriptExecutorForTests(null)
  await new Promise<void>(resolve => server.close(() => resolve()))
  try { getDb().close() } catch { /* already closed */ }
  for (const s of ['', '-wal', '-shm']) if (fs.existsSync(`${TMP_DB}${s}`)) fs.unlinkSync(`${TMP_DB}${s}`)
})

beforeEach(() => {
  getDb().prepare('DELETE FROM alerts').run()
  getDb().prepare('DELETE FROM activity_log').run()
  _resetDedupForTests()
})

describe('POST /api/admin/routines/:id/pause and /enable', () => {
  it('is admin only: no login is 401, a member is 403, and nothing changes', async () => {
    const id = seedRoutine('guarded')
    expect((await post(`/api/admin/routines/${id}/pause`, null)).status).toBe(401)
    expect((await post(`/api/admin/routines/${id}/pause`, cookieFor(memberId, 'member1', 'member'))).status).toBe(403)
    expect((await post(`/api/admin/routines/${id}/enable`, cookieFor(memberId, 'member1', 'member'))).status).toBe(403)
    expect(row(id).enabled).toBe(1)
    expect(activity('routine_paused', id)).toEqual([])
  })

  it('pause turns the routine off (not an auto-pause) and writes an activity row', async () => {
    const id = seedRoutine('pause-me')
    const r = await post(`/api/admin/routines/${id}/pause`, cookieFor(adminId, 'owner', 'admin'))
    expect(r.status).toBe(200)
    expect(r.json.ok).toBe(true)
    expect(r.json.routine.enabled).toBe(0)
    expect(row(id).enabled).toBe(0)
    expect(row(id).auto_paused_at).toBeNull()
    expect(activity('routine_paused', id)).toEqual([expect.objectContaining({ actor: 'admin:owner' })])
  })

  it('enable turns it back on, clears an auto-pause streak and writes an activity row', async () => {
    const id = seedRoutine('auto-paused')
    getDb().prepare("UPDATE routines SET enabled = 0, auto_paused_at = '2026-12-01T00:00:00Z', auto_pause_reason = 'x', consecutive_failures = 5 WHERE id = ?").run(id)
    const r = await post(`/api/admin/routines/${id}/enable`, cookieFor(adminId, 'owner', 'admin'))
    expect(r.status).toBe(200)
    expect(row(id)).toMatchObject({ enabled: 1, auto_paused_at: null, consecutive_failures: 0 })
    expect(activity('routine_resumed', id)).toEqual([expect.objectContaining({ actor: 'admin:owner' })])
  })

  it('a missing or malformed id is 404 / 400', async () => {
    expect((await post('/api/admin/routines/999999/pause', cookieFor(adminId, 'owner', 'admin'))).status).toBe(404)
    expect((await post('/api/admin/routines/abc/enable', cookieFor(adminId, 'owner', 'admin'))).status).toBe(400)
  })
})

describe('the scheduler and a paused routine', () => {
  it('never fires a paused routine on its schedule; fires it again once turned on', async () => {
    const exec = vi.fn(async () => ({ exitCode: 0, timedOut: false, output: '', durationMs: 1 }))
    _setScriptExecutorForTests(exec)
    const id = seedRoutine('every-minute', '* * * * *')
    await post(`/api/admin/routines/${id}/pause`, cookieFor(adminId, 'owner', 'admin'))
    await runRoutineTickForTests(new Date(2026, 11, 7, 10, 0, 0))
    expect(exec).not.toHaveBeenCalled()
    expect(getDb().prepare('SELECT last_run_at FROM routines WHERE id = ?').get(id)).toEqual({ last_run_at: null })

    await post(`/api/admin/routines/${id}/enable`, cookieFor(adminId, 'owner', 'admin'))
    await runRoutineTickForTests(new Date(2026, 11, 7, 10, 1, 0))
    for (let i = 0; i < 50 && exec.mock.calls.length === 0; i++) await new Promise(r => setTimeout(r, 10))
    expect(exec).toHaveBeenCalledTimes(1)
    getDb().prepare('UPDATE routines SET enabled = 0 WHERE id = ?').run(id)
  })

  it('a paused routine raises no "stopped firing" alert, and pausing clears an open one', async () => {
    // Daily at 03:00, never run: at 10:00 it is 7 h overdue.
    const paused = seedRoutine('daily-paused', '0 3 * * *')
    const control = seedRoutine('daily-control', '0 3 * * *')
    const at = new Date(2026, 11, 7, 10, 0, 0)

    await runRoutineTickForTests(at)
    expect(unreadOverdue(paused).n).toBe(1)
    expect(unreadOverdue(control).n).toBe(1)

    await post(`/api/admin/routines/${paused}/pause`, cookieFor(adminId, 'owner', 'admin'))
    expect(unreadOverdue(paused).n).toBe(0)
    const acked = getDb().prepare('SELECT acked_by FROM alerts WHERE dedup_key = ?').get(`routine-overdue-${paused}`) as { acked_by: string }
    expect(acked.acked_by).toBe('auto-resolved')

    _resetDedupForTests()
    await runRoutineTickForTests(new Date(2026, 11, 7, 11, 0, 0))
    const titles = (getDb().prepare('SELECT title FROM alerts WHERE acked_at IS NULL').all() as { title: string }[]).map(r => r.title)
    expect(titles.some(t => t.includes('daily-paused'))).toBe(false)
    expect(titles.some(t => t.includes('daily-control'))).toBe(true)
    getDb().prepare('UPDATE routines SET enabled = 0 WHERE id IN (?, ?)').run(paused, control)
  })
})
