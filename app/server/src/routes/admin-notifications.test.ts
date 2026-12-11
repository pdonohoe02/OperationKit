/**
 * obj 902604 (client issue #7) — Settings → Notifications API. Admin only; the
 * status names the source, never a token or path; "Send test alert" posts once to
 * the Telegram Bot API (mocked here: no real message leaves the test).
 */
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import http from 'http'
import express from 'express'
import cookieParser from 'cookie-parser'
import jwt from 'jsonwebtoken'

process.env.JWT_SECRET = 'test-secret-admin-notify-xx'
const TMP_DB = path.join(os.tmpdir(), `cc-admin-notify-test-${process.pid}-${Date.now()}.db`)
process.env.DB_PATH = TMP_DB
const TOKEN = '555555:route-token-EEEE'
for (const k of ['TELEGRAM_BOT_TOKEN', 'TELEGRAM_USER_ID', 'TELEGRAM_CHAT_ID', 'OK_TELEGRAM_ENV_FILE']) delete process.env[k]

const { initDb, getDb } = await import('../db/index.js')
const { default: adminRouter } = await import('./admin.js')
const { LEGACY_TELEGRAM_ENV_PATH } = await import('../services/telegram-config.js')
const legacyPresent = fs.existsSync(LEGACY_TELEGRAM_ENV_PATH)

let server: http.Server
let base: string
const realFetch = globalThis.fetch
const telegramCalls: { url: string; body: unknown }[] = []

const cookie = (role: 'admin' | 'member', id: number) =>
  `token=${jwt.sign({ id, username: role === 'admin' ? 'owner' : 'member1', role }, process.env.JWT_SECRET as string, { expiresIn: '1h' })}`

async function call(method: string, url: string, c: string | null) {
  const res = await realFetch(`${base}${url}`, { method, headers: c ? { Cookie: c } : {} })
  const text = await res.text()
  let json: any = null
  try { json = JSON.parse(text) } catch { /* not json */ }
  return { status: res.status, json, text }
}

beforeAll(async () => {
  for (const s of ['', '-wal', '-shm']) if (fs.existsSync(`${TMP_DB}${s}`)) fs.unlinkSync(`${TMP_DB}${s}`)
  initDb()
  getDb().prepare("INSERT INTO users (id, username, password_hash, role) VALUES (1, 'owner', 'x', 'admin'), (2, 'member1', 'x', 'member')").run()
  const app = express()
  app.use(express.json())
  app.use(cookieParser())
  app.use('/api/admin', adminRouter)
  await new Promise<void>(resolve => { server = app.listen(0, '127.0.0.1', () => resolve()) })
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  // Only Telegram is intercepted; calls to the test server go through.
  globalThis.fetch = (async (input: any, init?: RequestInit) => {
    const url = String(input)
    if (url.startsWith('https://api.telegram.org/')) {
      telegramCalls.push({ url, body: JSON.parse(String(init?.body ?? '{}')) })
      return new Response('{"ok":true}', { status: 200 })
    }
    return realFetch(input, init)
  }) as typeof fetch
})

afterAll(async () => {
  globalThis.fetch = realFetch
  await new Promise<void>(resolve => server.close(() => resolve()))
  try { getDb().close() } catch { /* already closed */ }
  for (const s of ['', '-wal', '-shm']) if (fs.existsSync(`${TMP_DB}${s}`)) fs.unlinkSync(`${TMP_DB}${s}`)
})

afterEach(() => {
  for (const k of ['TELEGRAM_BOT_TOKEN', 'TELEGRAM_USER_ID']) delete process.env[k]
  telegramCalls.length = 0
})

describe('GET /api/admin/notifications', () => {
  it('is admin only', async () => {
    expect((await call('GET', '/api/admin/notifications', null)).status).toBe(401)
    expect((await call('GET', '/api/admin/notifications', cookie('member', 2))).status).toBe(403)
    expect((await call('POST', '/api/admin/notifications/telegram/test', cookie('member', 2))).status).toBe(403)
    expect(telegramCalls).toEqual([])
  })

  it.skipIf(legacyPresent)('reports not set up, with the webhook count', async () => {
    const r = await call('GET', '/api/admin/notifications', cookie('admin', 1))
    expect(r.status).toBe(200)
    expect(r.json.telegram).toMatchObject({ configured: false, source: null })
    expect(r.json.needs_agent_webhook).toEqual({ enabled_count: 0 })
  })

  it('names the source and never returns the token', async () => {
    process.env.TELEGRAM_BOT_TOKEN = TOKEN
    process.env.TELEGRAM_USER_ID = '77'
    const r = await call('GET', '/api/admin/notifications', cookie('admin', 1))
    expect(r.json.telegram).toMatchObject({ configured: true, source: 'env', chat_id_name: 'TELEGRAM_USER_ID' })
    expect(r.text).not.toContain(TOKEN)
    expect(r.text).not.toContain('"77"')
  })
})

describe('POST /api/admin/notifications/telegram/test', () => {
  it.skipIf(legacyPresent)('409 when Telegram is not set up, and nothing is sent', async () => {
    const r = await call('POST', '/api/admin/notifications/telegram/test', cookie('admin', 1))
    expect(r.status).toBe(409)
    expect(telegramCalls).toEqual([])
  })

  it('sends one test alert to the configured chat and logs an activity row', async () => {
    process.env.TELEGRAM_BOT_TOKEN = TOKEN
    process.env.TELEGRAM_USER_ID = '77'
    const r = await call('POST', '/api/admin/notifications/telegram/test', cookie('admin', 1))
    expect(r.status).toBe(200)
    expect(r.json).toEqual({ ok: true, source: 'env', error: null })
    expect(r.text).not.toContain(TOKEN)
    expect(telegramCalls).toHaveLength(1)
    expect(telegramCalls[0].body).toMatchObject({ chat_id: '77' })
    const rows = (getDb().prepare('SELECT metadata FROM activity_log').all() as { metadata: string }[]).map(x => JSON.parse(x.metadata))
    expect(rows).toContainEqual(expect.objectContaining({ kind: 'telegram_test_alert', ok: true, source: 'env', actor: 'owner' }))
    expect(JSON.stringify(rows)).not.toContain(TOKEN)
  })
})
