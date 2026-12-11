/**
 * obj 902573 — Golden tests admin API.
 *  1. Admin only; the page data says the auto switch is OFF by default with the caps.
 *  2. Settings change only from an admin signed in in the browser (a bearer JWT is
 *     refused), are validated, and land in setting_changes.
 *  3. Run now starts a run that the page then shows, case by case.
 *  4. Mark model updated needs a model and records the admin's note as the reason.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import http from 'http'
import express from 'express'
import cookieParser from 'cookie-parser'
import jwt from 'jsonwebtoken'

process.env.JWT_SECRET = 'test-secret-golden-routes'
const TMP_DB = path.join(os.tmpdir(), `cc-golden-routes-${process.pid}-${Date.now()}.db`)
process.env.DB_PATH = TMP_DB
delete process.env.CC_GOLDEN_AUTO_ENABLED

const MODEL = 'claude-golden-route-test'

vi.mock('../services/golden-eval/host-deps.js', async () => {
  const { GOOD_ANSWERS } = await import('../services/golden-eval/golden-answers.fixture.js')
  const { loadGoldenSet } = await import('../services/golden-eval/fixtures.js')
  const set = loadGoldenSet()
  return {
    hostGoldenDeps: () => ({
      inUse: { defaultModel: () => MODEL, plannerModel: () => MODEL, gruntModel: () => MODEL, reviewerModel: () => MODEL, botModels: () => [] },
      cliVersion: () => '1.0.0',
      caller: async (req: { prompt: string }) => {
        const c = set.cases.find(x => x.prompt === req.prompt)!
        return { text: GOOD_ANSWERS[c.id], costUsd: 0.05, tokens: 500, servedModel: `${MODEL}-20990101`, seat: 'seat-a' }
      },
    }),
  }
})

const { initDb, getDb } = await import('../db/index.js')
const { default: goldenRouter } = await import('./golden.js')

const ADMIN = 1
const MEMBER = 2
type Json = Record<string, unknown> & { models?: Array<Record<string, unknown>> }

let server: http.Server
let baseUrl = ''
const tokenFor = (id: number, role: string) => jwt.sign({ id, username: `user${id}`, role }, process.env.JWT_SECRET as string, { expiresIn: '1h' })

async function call(method: string, p: string, opts: { cookieAs?: [number, string]; bearerAs?: [number, string]; body?: unknown } = {}) {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (opts.bearerAs) headers.Authorization = `Bearer ${tokenFor(...opts.bearerAs)}`
  if (opts.cookieAs) headers.Cookie = `token=${tokenFor(...opts.cookieAs)}`
  const res = await fetch(`${baseUrl}/api/admin/golden${p}`, { method, headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) })
  const text = await res.text()
  let json: Json = {}
  try { json = text ? JSON.parse(text) as Json : {} } catch { /* not json */ }
  return { status: res.status, json }
}
const admin = { cookieAs: [ADMIN, 'admin'] as [number, string] }

beforeAll(async () => {
  initDb()
  const db = getDb()
  db.prepare(`INSERT INTO users (id, username, password_hash, role) VALUES (?, 'user1', 'x', 'admin')`).run(ADMIN)
  db.prepare(`INSERT INTO users (id, username, password_hash, role) VALUES (?, 'user2', 'x', 'member')`).run(MEMBER)
  db.prepare("INSERT INTO models (id, label, engine, enabled, sort_order) VALUES (?, 'Route Test', 'claude', 1, 1)").run(MODEL)
  const app = express()
  app.use(express.json())
  app.use(cookieParser())
  app.use('/api/admin/golden', goldenRouter)
  await new Promise<void>(resolve => { server = app.listen(0, () => resolve()) })
  baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`
})

afterAll(() => {
  server?.close()
  try { getDb().close() } catch { /* closed */ }
  for (const s of ['', '-wal', '-shm']) { try { fs.unlinkSync(`${TMP_DB}${s}`) } catch { /* gone */ } }
})

describe('golden tests API', () => {
  it('1. admin only; auto switch off by default, caps $5 per run / $15 per day, the set and the models in use', async () => {
    expect((await call('GET', '/', { cookieAs: [MEMBER, 'member'] })).status).toBe(403)
    const r = await call('GET', '/', admin)
    expect(r.status).toBe(200)
    expect(r.json).toMatchObject({ auto_enabled: false, killed: false, caps: { run_usd: 5, day_usd: 15 }, spent_today_usd: 0 })
    expect((r.json.set as { version: number; cases: unknown[] }).cases).toHaveLength(5)
    expect(r.json.models!.map(m => m.id)).toEqual([MODEL])
    expect(r.json.models![0]).toMatchObject({ roles: ['default', 'planner', 'grunt', 'reviewer'], latest_run: null })
  })

  it('2. settings: browser admin only, validated, audited', async () => {
    expect((await call('PUT', '/settings', { bearerAs: [ADMIN, 'admin'], body: { auto_enabled: true } })).status).toBe(403)
    expect((await call('PUT', '/settings', { ...admin, body: { run_max_usd: -1 } })).status).toBe(400)
    expect((await call('PUT', '/settings', { ...admin, body: { auto_enabled: 'yes' } })).status).toBe(400)
    const r = await call('PUT', '/settings', { ...admin, body: { run_max_usd: 2.5, day_max_usd: 8 } })
    expect(r.status).toBe(200)
    expect(r.json).toMatchObject({ auto_enabled: false, caps: { run_usd: 2.5, day_usd: 8 } })
    const audit = getDb().prepare("SELECT key, new_value FROM setting_changes WHERE key LIKE 'golden_%' ORDER BY id").all()
    expect(audit).toEqual([{ key: 'golden_run_max_usd', new_value: '2.5' }, { key: 'golden_day_max_usd', new_value: '8' }])
  })

  it('3. Run now (browser admin) starts a run the page then shows case by case', async () => {
    expect((await call('POST', '/run', { bearerAs: [ADMIN, 'admin'], body: {} })).status).toBe(403)
    const start = await call('POST', '/run', { ...admin, body: {} })
    expect(start.status).toBe(202)
    expect(start.json.started).toEqual([MODEL])
    let latest: Record<string, unknown> | null = null
    for (let i = 0; i < 50 && !(latest && latest.status !== 'running'); i++) {
      await new Promise(r => setTimeout(r, 50))
      latest = (await call('GET', '/', admin)).json.models![0].latest_run as Record<string, unknown> | null
    }
    expect(latest).toMatchObject({ status: 'passed', trigger: 'manual', cases_passed: 5, regression: false })
    expect((latest!.cases as unknown[])).toHaveLength(5)
    const one = await call('GET', `/runs/${latest!.id}`, admin)
    expect(one.status).toBe(200)
    expect((await call('GET', '/runs/999999', admin)).status).toBe(404)
  })

  it('4. Mark model updated needs a model and records the note as the reason', async () => {
    expect((await call('POST', '/mark-updated', { ...admin, body: {} })).status).toBe(400)
    expect((await call('POST', '/mark-updated', { ...admin, body: { model: 'not-in-use' } })).status).toBe(404)
    const r = await call('POST', '/mark-updated', { ...admin, body: { model: MODEL, note: 'Provider posted a new snapshot today' } })
    expect(r.status).toBe(202)
    for (let i = 0; i < 50; i++) {
      const row = getDb().prepare("SELECT status, reason FROM golden_runs WHERE reason LIKE '%marked%' ORDER BY id DESC LIMIT 1").get() as { status: string; reason: string } | undefined
      if (row && row.status !== 'running') {
        expect(row.reason).toMatch(/marked the model as updated: Provider posted a new snapshot today/)
        return
      }
      await new Promise(res => setTimeout(res, 50))
    }
    throw new Error('mark-updated run never finished')
  })
})
