/**
 * GET /api/costs/range (obj 902560) — the call behind System → Estimated cost.
 *
 * Operator saw "Something went wrong" in that card while the tiles above it (GET
 * /api/admin/accounts) loaded. Run against a fixture shaped like the live
 * session_usage_daily (several accounts incl. NULL and 'unknown', several
 * models, cards joined, rows on many days), the route answers 200 with the
 * same totals the sidebar chip shows; the card failed on a transient error it
 * never retried (see CostModule.test.tsx). What this file also pins: a throw
 * inside the handler is logged with its window and answered as JSON with a
 * code, never Express's bare HTML 500, and auth stays admin-only.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import http from 'http'
import express from 'express'
import cookieParser from 'cookie-parser'

const TMP_DB = path.join(os.tmpdir(), `cc-costs-range-test-${process.pid}-${Date.now()}.db`)
process.env.DB_PATH = TMP_DB
process.env.JWT_SECRET = 'test-secret-costs-range-xx'

const { initDb, getDb } = await import('../db/index.js')
const { default: costsRouter } = await import('./costs.js')
const { generateToken } = await import('../middleware/auth.js')
const { easternDayKey } = await import('../lib/eastern-day.js')

let server: http.Server
let baseUrl: string
let adminCookie: string
let memberCookie: string
const TODAY = easternDayKey()

function shift(key: string, days: number): string {
  const d = new Date(`${key}T00:00:00Z`)
  d.setUTCDate(d.getUTCDate() + days)
  return d.toISOString().slice(0, 10)
}

beforeAll(async () => {
  if (fs.existsSync(TMP_DB)) fs.unlinkSync(TMP_DB)
  initDb()
  const db = getDb()
  db.prepare("INSERT INTO users (username, password_hash, role) VALUES ('operator', 'x', 'admin')").run()
  db.prepare("INSERT INTO users (username, password_hash, role) VALUES ('casey', 'x', 'member')").run()
  const users = db.prepare('SELECT * FROM users ORDER BY id').all() as Array<{ id: number; username: string; role: string }>
  adminCookie = `token=${generateToken(users[0] as never)}`
  memberCookie = `token=${generateToken(users[1] as never)}`

  db.prepare("INSERT INTO objectives (id, title, status, workspace) VALUES (902560, 'Cost card', 'working', 'operationkit')").run()

  const ins = db.prepare(
    'INSERT INTO session_usage_daily (session_id, day, model, account_id, objective_id, cost_usd, tokens) VALUES (?, ?, ?, ?, ?, ?, ?)',
  )
  // Today: the live mix — named seats, a NULL account, the literal 'unknown',
  // an objective-less run, a card that no longer exists, an empty model name.
  ins.run('s1', TODAY, 'claude-opus-4', 'a', 902560, 60.1, 150_000_000)
  ins.run('s1', TODAY, 'claude-sonnet-4', 'a', 902560, 0.0440584, 28_269)
  ins.run('s2', TODAY, 'claude-opus-4', null, null, 30, 90_000_000)
  ins.run('s3', TODAY, 'gpt-5', 'unknown', 999_999, 16, 44_300_000)
  ins.run('s4', TODAY, '', 'codex', null, 0, 0)
  // History, including a multi-day session and a row a year back.
  ins.run('s1', shift(TODAY, -1), 'claude-opus-4', 'a', 902560, 12.5, 5_000_000)
  ins.run('s9', shift(TODAY, -40), 'claude-opus-4', 'b', null, 7, 1_000_000)
  ins.run('s10', shift(TODAY, -400), 'claude-opus-4', 'b', null, 1_000_000.12345, 9_000_000_000_000)

  const app = express()
  app.use(cookieParser())
  app.use('/api/costs', costsRouter)
  await new Promise<void>(resolve => { server = app.listen(0, '127.0.0.1', () => resolve()) })
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw new Error('no address')
  baseUrl = `http://127.0.0.1:${addr.port}`
})

afterAll(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()))
  try { getDb().close() } catch {}
  for (const suffix of ['', '-wal', '-shm']) {
    const f = `${TMP_DB}${suffix}`
    if (fs.existsSync(f)) fs.unlinkSync(f)
  }
})

function get(qs: string, cookie = adminCookie) {
  return fetch(`${baseUrl}/api/costs/range?tz=America%2FNew_York&${qs}`, { headers: { cookie } })
}

describe('GET /api/costs/range', () => {
  it("answers 200 with today's totals, accounts, models and cards (what the System card renders)", async () => {
    const res = await get(`start=${TODAY}&end=${TODAY}`)
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.start).toBe(TODAY)
    expect(body.end).toBe(TODAY)
    expect(body.totals).toEqual({ cost_usd: 106.1441, tokens: 284_328_269, sessions: 4 })
    expect(body.by_account).toEqual([
      { account_id: 'a', cost_usd: 60.1441, tokens: 150_028_269, sessions: 1 },
      { account_id: 'unknown', cost_usd: 46, tokens: 134_300_000, sessions: 2 },
      { account_id: 'codex', cost_usd: 0, tokens: 0, sessions: 1 },
    ])
    expect(body.by_model.map((m: { model: string }) => m.model).sort()).toEqual(['', 'claude-opus-4', 'claude-sonnet-4', 'gpt-5'])
    expect(body.by_objective).toEqual([
      expect.objectContaining({ objective_id: 902560, title: 'Cost card', cost_usd: 60.1441 }),
      expect.objectContaining({ objective_id: 999_999, title: 'Objective #999999', status: 'unknown' }),
    ])
    expect(body.daily).toEqual([{ date: TODAY, cost_usd: 106.1441, tokens: 284_328_269, sessions: 4 }])
    // The all-time sum (a 9-trillion-token row included) still serialises as plain JSON numbers.
    expect(body.all_time_tokens).toBe(9_000_000_000_000 + 284_328_269 + 5_000_000 + 1_000_000)
    expect(body.all_time_usd).toBeGreaterThan(1_000_000)
  })

  it('answers 200 for each period tab (7 days, month, last month, a year)', async () => {
    for (const [start, end] of [
      [shift(TODAY, -6), TODAY],
      [`${TODAY.slice(0, 7)}-01`, TODAY],
      [shift(TODAY, -45), shift(TODAY, -30)],
      [shift(TODAY, -365), TODAY],
    ]) {
      const res = await get(`start=${start}&end=${end}`)
      expect(res.status, `${start}..${end}`).toBe(200)
      const body = await res.json()
      expect(body.daily.length).toBeGreaterThan(0)
    }
  })

  it('stays admin-only', async () => {
    expect((await get(`start=${TODAY}&end=${TODAY}`, memberCookie)).status).toBe(403)
    expect((await fetch(`${baseUrl}/api/costs/range`)).status).toBe(401)
  })

  it('a database failure is logged with its window and answered as JSON, not a bare HTML 500', async () => {
    const db = getDb()
    db.exec('ALTER TABLE session_usage_daily RENAME TO session_usage_daily_moved')
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const res = await get(`start=${TODAY}&end=${TODAY}`)
      expect(res.status).toBe(500)
      expect(res.headers.get('content-type')).toMatch(/application\/json/)
      const body = await res.json()
      expect(body).toMatchObject({ code: 'costs_range_failed', cause: 'SQLITE_ERROR' })
      expect(body.error).toMatch(/cost totals/)
      expect(errSpy).toHaveBeenCalledWith(expect.stringContaining(`[costs/range] failed for ${TODAY}..${TODAY}`), expect.anything())
    } finally {
      errSpy.mockRestore()
      db.exec('ALTER TABLE session_usage_daily_moved RENAME TO session_usage_daily')
    }
    expect((await get(`start=${TODAY}&end=${TODAY}`)).status).toBe(200)
  })
})
