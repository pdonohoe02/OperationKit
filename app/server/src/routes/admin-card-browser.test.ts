/**
 * obj 902618 — Settings → Browser API and the card browser smoke test. The
 * card-browser container is stood in for by a local HTTP server that speaks the
 * same streamable-HTTP MCP shape Playwright MCP does, so the smoke test runs the
 * real client code (open a page, read the title) end to end.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import http from 'http'
import type { AddressInfo } from 'net'
import express from 'express'
import cookieParser from 'cookie-parser'
import jwt from 'jsonwebtoken'

// The admin facade pulls in the terminal bridge; nothing here opens a terminal,
// so the native pty module is not needed (and is not built in every sandbox).
vi.mock('node-pty', () => ({ spawn: () => { throw new Error('no terminal in this test') } }))

process.env.JWT_SECRET = 'test-secret-admin-card-browser'
const TMP_DB = path.join(os.tmpdir(), `cc-admin-card-browser-test-${process.pid}-${Date.now()}.db`)
process.env.DB_PATH = TMP_DB
for (const k of ['CARD_BROWSER_SERVICE_URL', 'CARD_BROWSER_CHAT_SERVICE_URL', 'CARD_BROWSER_SMOKE_URL']) delete process.env[k]

const { initDb, getDb } = await import('../db/index.js')
const { default: adminRouter } = await import('./admin.js')
const { readLastCheck, smokeTargetUrl, runCardBrowserSmoke, CARD_BROWSER_LAST_CHECK_KEY } = await import('../services/card-browser-health.js')

let server: http.Server
let base: string
let mcp: http.Server
let mcpUrl: string
let pageTitle = 'Acme Ops'
const navigated: string[] = []

const cookie = (role: 'admin' | 'member', id: number) =>
  `token=${jwt.sign({ id, username: role === 'admin' ? 'owner' : 'member1', role }, process.env.JWT_SECRET as string, { expiresIn: '1h' })}`

async function call(method: string, url: string, c: string | null) {
  const res = await fetch(`${base}${url}`, { method, headers: c ? { Cookie: c } : {} })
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
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  mcp = http.createServer((req, res) => {
    if (req.method === 'DELETE') { res.end(); return }
    let body = ''
    req.on('data', c => { body += c })
    req.on('end', () => {
      const msg = JSON.parse(body)
      if (msg.id === undefined) { res.writeHead(202); res.end(); return }
      let result: unknown = {}
      if (msg.method === 'initialize') result = { protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'Playwright', version: 'x' } }
      if (msg.method === 'tools/call' && msg.params.name === 'browser_navigate') {
        navigated.push(msg.params.arguments.url)
        result = { content: [{ type: 'text', text: `### Page\n- Page URL: ${msg.params.arguments.url}\n- Page Title: ${pageTitle}` }] }
      }
      res.writeHead(200, { 'content-type': 'text/event-stream', 'mcp-session-id': 's1' })
      res.end(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result })}\n\n`)
    })
  })
  await new Promise<void>(r => mcp.listen(0, '127.0.0.1', () => r()))
  mcpUrl = `http://127.0.0.1:${(mcp.address() as AddressInfo).port}/mcp`
})

afterAll(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()))
  await new Promise<void>(resolve => mcp.close(() => resolve()))
  try { getDb().close() } catch { /* already closed */ }
  for (const s of ['', '-wal', '-shm']) if (fs.existsSync(`${TMP_DB}${s}`)) fs.unlinkSync(`${TMP_DB}${s}`)
})

afterEach(() => {
  delete process.env.CARD_BROWSER_SERVICE_URL
  delete process.env.CARD_BROWSER_SMOKE_URL
  pageTitle = 'Acme Ops'
  navigated.length = 0
  getDb().prepare('DELETE FROM settings WHERE key = ?').run(CARD_BROWSER_LAST_CHECK_KEY)
})

describe('smokeTargetUrl', () => {
  it('opens this install\'s own app over loopback by default, its public site when loopback is off, or the explicit URL', () => {
    expect(smokeTargetUrl({} as NodeJS.ProcessEnv)).toBe('http://localhost:3002/')
    expect(smokeTargetUrl({ CARD_BROWSER_ALLOW_LOOPBACK: 'off', OK_DOMAIN: 'ops.example.com' } as NodeJS.ProcessEnv)).toBe('https://ops.example.com/')
    expect(smokeTargetUrl({ CARD_BROWSER_SMOKE_URL: 'https://example.org/' } as NodeJS.ProcessEnv)).toBe('https://example.org/')
  })
})

describe('GET/POST /api/admin/card-browser', () => {
  it('is admin only, and a member cannot run the check', async () => {
    expect((await call('GET', '/api/admin/card-browser', null)).status).toBe(401)
    expect((await call('GET', '/api/admin/card-browser', cookie('member', 2))).status).toBe(403)
    expect((await call('POST', '/api/admin/card-browser/check', cookie('member', 2))).status).toBe(403)
    expect(navigated).toEqual([])
  })

  it('no container wired = not set up, with a hint; the check fails and says why', async () => {
    const r = await call('GET', '/api/admin/card-browser', cookie('admin', 1))
    expect(r.status).toBe(200)
    expect(r.json).toMatchObject({ configured: false, running: null, last_check: null })
    expect(r.json.hint).toMatch(/update\.sh/)
    const c = await call('POST', '/api/admin/card-browser/check', cookie('admin', 1))
    expect(c.status).toBe(502)
    expect(c.json.check).toMatchObject({ ok: false })
    expect(c.json.check.error).toMatch(/CARD_BROWSER_SERVICE_URL/)
  })

  it('running + Check now: opens the page, reads the title, and Settings shows it as the last check', async () => {
    process.env.CARD_BROWSER_SERVICE_URL = mcpUrl
    const before = await call('GET', '/api/admin/card-browser', cookie('admin', 1))
    expect(before.json).toMatchObject({ configured: true, running: true, last_check: null })
    const c = await call('POST', '/api/admin/card-browser/check', cookie('admin', 1))
    expect(c.status).toBe(200)
    expect(c.json.check).toMatchObject({ ok: true, url: 'http://localhost:3002/', title: 'Acme Ops', error: null })
    expect(navigated).toEqual(['http://localhost:3002/'])
    const after = await call('GET', '/api/admin/card-browser', cookie('admin', 1))
    expect(after.json.last_check).toMatchObject({ ok: true, title: 'Acme Ops' })
    expect(after.json.hint).toBeNull()
    expect(readLastCheck()?.ok).toBe(true)
  })

  it('a page with no title fails the smoke test; a dead container reads as not running', async () => {
    process.env.CARD_BROWSER_SERVICE_URL = mcpUrl
    pageTitle = ''
    const check = await runCardBrowserSmoke()
    expect(check).toMatchObject({ ok: false, error: 'the page opened but had no title' })
    process.env.CARD_BROWSER_SERVICE_URL = 'http://127.0.0.1:1/mcp'
    const r = await call('GET', '/api/admin/card-browser', cookie('admin', 1))
    expect(r.json).toMatchObject({ configured: true, running: false })
    expect(r.json.hint).toMatch(/docker logs ok-card-browser/)
  })
})
