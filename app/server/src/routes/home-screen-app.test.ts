/**
 * Home Screen app behind Cloudflare Access (obj 902333).
 *
 * Boots the real /api/pwa (public) and /api/home-screen-app (signed-in) routers
 * on a throwaway DB, with a stub Access verifier and a stub service-token
 * exchange, and drives what an iPhone Home Screen app does: launch with no
 * pass → the same-origin Connect page; pair with a code a signed-in browser got
 * → a pass; launch again → a fresh CF_Authorization + app session and `/`.
 * The invariant under test: nothing here ever redirects off this origin.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import http from 'http'
import express from 'express'
import cookieParser from 'cookie-parser'

const TMP_DB = path.join(os.tmpdir(), `cc-home-screen-app-${process.pid}-${Date.now()}.db`)
process.env.DB_PATH = TMP_DB
process.env.JWT_SECRET = 'test-secret-home-screen-app-xx'
process.env.OK_CF_ACCESS_TEAM = 'acme'
process.env.OK_CF_ACCESS_AUD = 'aud-tag'

const { initDb, getDb } = await import('../db/index.js')
const { createPwaPublicRouter, createHomeScreenAppRouter } = await import('./home-screen-app.js')
const { generateToken, verifyToken } = await import('../middleware/auth.js')
const { setCfAccessVerifierForTests } = await import('../lib/cf-access.js')
const svc = await import('../services/home-screen-app.js')
type CfAccessExchange = import('../lib/card-browser-session.js').CfAccessExchange

const OPERATOR = 1
const SAM = 2
const ACCESS_ENV = {
  OK_CF_ACCESS_TEAM: 'acme',
  OK_CF_ACCESS_AUD: 'aud-tag',
  CARD_BROWSER_CF_ACCESS_CLIENT_ID: 'svc-id.access',
  CARD_BROWSER_CF_ACCESS_CLIENT_SECRET: 'test-only-not-a-secret',
} as NodeJS.ProcessEnv
const probe = await import('../lib/cf-access-probe.js')
let server: http.Server
let baseUrl: string
let cfResult: CfAccessExchange
let exchangeCalls: string[] = []
let clock = Date.parse('2026-12-05T17:00:00Z')
/**
 * obj 902569: when set, the exchange is the REAL one, through a fake
 * "Cloudflare" that lets the service token through, sets NO cookie, and adds
 * the assertion header before forwarding to this test server's probe.
 */
let realProbe = false
let probeSeen: { url: string; headers: Record<string, string> } | null = null

// Stub verifier: "person-…" = a person through Access, "robot-…" = a service
// token (valid, no email), anything else is refused.
setCfAccessVerifierForTests({
  config: { teamDomain: 'acme.cloudflareaccess.com', issuer: 'https://acme.cloudflareaccess.com', aud: 'aud-tag', certsUrl: '' },
  keyCount: 1,
  async verify(t: string | null | undefined) {
    if (typeof t === 'string' && t.startsWith('person-')) return { ok: true, email: 'operator@example.com' }
    if (typeof t === 'string' && t.startsWith('robot-')) return { ok: false, reason: 'no_email' }
    return { ok: false, reason: 'malformed' }
  },
  // "robot-<exp>" = the install's own service token, valid until <exp> (seconds).
  async verifyServiceToken(t: string | null | undefined, clientId: string) {
    const m = typeof t === 'string' ? /^robot-(\d+)$/.exec(t) : null
    if (!m || clientId !== 'svc-id.access') return { ok: false, reason: 'wrong_identity' }
    return { ok: true, exp: Number(m[1]) }
  },
} as unknown as import('../lib/cf-access.js').CfAccessVerifier)

interface Res { status: number; location: string | null; cookies: string[]; text: string; json: Record<string, unknown> | null }

async function call(method: string, p: string, opts: { cookie?: string; headers?: Record<string, string>; form?: Record<string, string>; json?: unknown } = {}): Promise<Res> {
  const headers: Record<string, string> = { ...(opts.headers ?? {}) }
  if (opts.cookie) headers.Cookie = opts.cookie
  let body: string | undefined
  if (opts.form) { headers['Content-Type'] = 'application/x-www-form-urlencoded'; body = new URLSearchParams(opts.form).toString() }
  if (opts.json !== undefined) { headers['Content-Type'] = 'application/json'; body = JSON.stringify(opts.json) }
  const res = await fetch(`${baseUrl}${p}`, { method, headers, body, redirect: 'manual' })
  const text = await res.text()
  let json: Record<string, unknown> | null = null
  try { json = JSON.parse(text) } catch { /* html */ }
  return { status: res.status, location: res.headers.get('location'), cookies: res.headers.getSetCookie(), text, json }
}

function cookieValue(r: Res, name: string): string | null {
  const line = r.cookies.find(c => c.startsWith(`${name}=`))
  return line ? line.slice(name.length + 1).split(';')[0] : null
}

const mikeSession = () => `token=${generateToken({ id: OPERATOR, username: 'operator', role: 'admin', created_at: '' })}`

/** A same-origin redirect: a path on this host, never //host or a scheme. */
function expectSameOrigin(location: string | null) {
  expect(location).toBeTruthy()
  expect(location!.startsWith('/')).toBe(true)
  expect(location!.startsWith('//')).toBe(false)
  expect(location).not.toMatch(/cloudflareaccess\.com|^https?:/i)
}

async function codeFor(cookie = mikeSession()): Promise<string> {
  const r = await call('POST', '/api/home-screen-app/code', { cookie, headers: { 'Cf-Access-Jwt-Assertion': 'person-operator' } })
  expect(r.status).toBe(200)
  return String(r.json!.code)
}

async function pair(code: string): Promise<string> {
  const r = await call('POST', '/api/pwa/pair', { form: { code }, headers: { 'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X)' } })
  expect(r.status).toBe(303)
  expectSameOrigin(r.location)
  expect(r.location).toBe('/api/pwa/start')
  const pass = cookieValue(r, svc.PASS_COOKIE)
  expect(pass).toMatch(/^hsp_/)
  // The pass is only ever sent back to the public Home Screen routes.
  expect(r.cookies.find(c => c.startsWith(svc.PASS_COOKIE))).toMatch(/Path=\/api\/pwa;.*HttpOnly/)
  return pass!
}

function buildApp(env: NodeJS.ProcessEnv) {
  const app = express()
  app.use(express.json())
  app.use(cookieParser())
  // requireAuth reads req.cookies.token; mimic index.ts order.
  app.use('/api/pwa', createPwaPublicRouter({
    env,
    now: () => clock,
    publicUrl: () => 'https://ai.example.com',
    exchange: async (u: string) => {
      exchangeCalls.push(u)
      if (!realProbe) return cfResult
      const viaCloudflare = (async (url: string, init: RequestInit) => {
        const headers = init.headers as Record<string, string>
        probeSeen = { url, headers }
        const p = new URL(url).pathname
        const fwd: Record<string, string> = { 'X-OK-Access-Probe': headers['X-OK-Access-Probe'] }
        if (headers['CF-Access-Client-Id'] === 'svc-id.access') fwd['Cf-Access-Jwt-Assertion'] = `robot-${Math.floor(clock / 1000) + 1800}`
        const r = await fetch(`${baseUrl}${p}`, { headers: fwd })
        return new Response(await r.text(), { status: r.status, headers: { 'content-type': 'application/json' } })
      }) as unknown as typeof fetch
      return probe.exchangeCfAccessViaProbe(u, env, viaCloudflare, clock)
    },
  }))
  app.use('/api/home-screen-app', createHomeScreenAppRouter({ env, now: () => clock }))
  return app
}

beforeAll(async () => {
  if (fs.existsSync(TMP_DB)) fs.unlinkSync(TMP_DB)
  initDb()
  getDb().prepare(`INSERT INTO users (id, username, password_hash, role) VALUES (?, 'operator', 'x', 'admin')`).run(OPERATOR)
  getDb().prepare(`INSERT INTO users (id, username, password_hash, role) VALUES (?, 'sam', 'x', 'member')`).run(SAM)
  server = http.createServer(buildApp(ACCESS_ENV))
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()))
  baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`
})

afterAll(async () => {
  await new Promise<void>(r => server.close(() => r()))
  setCfAccessVerifierForTests(null)
  try { fs.unlinkSync(TMP_DB) } catch { /* gone */ }
})

beforeEach(() => {
  cfResult = { status: 'ok', cookie: { name: 'CF_Authorization', value: 'robot-cf.jwt.value', expiresAt: clock + 24 * 3600_000 } }
  exchangeCalls = []
  realProbe = false
  probeSeen = null
  clock += 60 * 60 * 1000
  getDb().prepare('DELETE FROM home_screen_app_passes').run()
  getDb().prepare('DELETE FROM home_screen_app_codes').run()
})

describe('launch with no pass (obj 902333)', () => {
  it('shows the Connect page on THIS origin instead of sending the app to Cloudflare', async () => {
    const r = await call('GET', '/api/pwa/start')
    expect(r.status).toBe(200)
    expect(r.location).toBeNull()
    expect(r.text).toContain('Connect this app')
    expect(r.text).toContain('<form method="post" action="/api/pwa/pair">')
    expect(r.text).not.toMatch(/cloudflareaccess\.com/)
    // The page itself keeps the app installable and inside the safe area.
    expect(r.text).toContain('viewport-fit=cover')
    expect(r.text).toContain('<meta name="apple-mobile-web-app-capable" content="yes" />')
    expect(r.text).toContain('env(safe-area-inset-top)')
    expect(r.text).not.toMatch(/<script/i)
    expect(exchangeCalls).toEqual([])
  })

  it('a live Access session (cookies copied from Safari) loads the app as is', async () => {
    const r = await call('GET', '/api/pwa/start', { cookie: 'CF_Authorization=person-cookie' })
    expect(r.status).toBe(302)
    expect(r.location).toBe('/')
  })

  it('an install NOT behind Access sends the app straight to / (its own sign-in is same-origin)', async () => {
    const plain = http.createServer(buildApp({} as NodeJS.ProcessEnv))
    await new Promise<void>(r => plain.listen(0, '127.0.0.1', () => r()))
    try {
      const port = (plain.address() as { port: number }).port
      const res = await fetch(`http://127.0.0.1:${port}/api/pwa/start`, { redirect: 'manual' })
      expect(res.status).toBe(302)
      expect(res.headers.get('location')).toBe('/')
    } finally {
      await new Promise<void>(r => plain.close(() => r()))
    }
  })
})

describe('pairing with a code', () => {
  it('a code from a signed-in browser pairs the app; the next launch reopens Access + app session on this origin', async () => {
    const pass = await pair(await codeFor())
    const r = await call('GET', '/api/pwa/start', { cookie: `${svc.PASS_COOKIE}=${pass}` })
    expect(r.status).toBe(302)
    expectSameOrigin(r.location)
    expect(r.location).toBe('/')
    expect(exchangeCalls).toEqual(['https://ai.example.com'])
    expect(cookieValue(r, 'CF_Authorization')).toBe('robot-cf.jwt.value')
    expect(r.cookies.find(c => c.startsWith('CF_Authorization='))).toMatch(/Path=\/;.*HttpOnly/)
    const token = cookieValue(r, 'token')
    expect(verifyToken(token!)?.id).toBe(OPERATOR)
    const row = getDb().prepare('SELECT via, label FROM home_screen_app_passes').get() as { via: string; label: string }
    expect(row).toEqual({ via: 'code', label: 'iPhone' })
  })

  it('a code works once', async () => {
    const code = await codeFor()
    await pair(code)
    const again = await call('POST', '/api/pwa/pair', { form: { code } })
    expect(again.status).toBe(400)
    expect(cookieValue(again, svc.PASS_COOKIE)).toBeNull()
  })

  it('a code expires after 10 minutes', async () => {
    const code = await codeFor()
    clock += svc.CODE_TTL_MS + 1000
    const r = await call('POST', '/api/pwa/pair', { form: { code } })
    expect(r.status).toBe(400)
  })

  it('codes are typed loosely (lower case, no dash) but checked exactly', async () => {
    const code = await codeFor()
    const pass = await pair(code.toLowerCase().replace('-', ' '))
    expect(pass).toMatch(/^hsp_/)
  })

  it('wrong guesses are rate-limited per source', async () => {
    for (let i = 0; i < 5; i++) {
      expect((await call('POST', '/api/pwa/pair', { form: { code: 'AAAA-AAAA' } })).status).toBe(400)
    }
    const blocked = await call('POST', '/api/pwa/pair', { form: { code: await codeFor() } })
    expect(blocked.status).toBe(429)
  })

  it('a cross-site form post is refused', async () => {
    const r = await call('POST', '/api/pwa/pair', { form: { code: 'AAAA-AAAA' }, headers: { 'Sec-Fetch-Site': 'cross-site' } })
    expect(r.status).toBe(403)
  })
})

describe('who may mint a pass (two locks at enrolment)', () => {
  it('needs a person through Access: no assertion, or a service-token one, is refused', async () => {
    const none = await call('POST', '/api/home-screen-app/code', { cookie: mikeSession() })
    expect(none.status).toBe(403)
    expect(none.json!.code).toBe('access_identity_required')
    // A session reopened by a pass rides the service token (no email): it cannot mint more.
    const robot = await call('POST', '/api/home-screen-app/code', { cookie: mikeSession(), headers: { 'Cf-Access-Jwt-Assertion': 'robot-x' } })
    expect(robot.status).toBe(403)
  })

  it('needs an app session', async () => {
    const r = await call('POST', '/api/home-screen-app/code', { headers: { 'Cf-Access-Jwt-Assertion': 'person-operator' } })
    expect(r.status).toBe(401)
  })

  it('a signed-in Home Screen app enrols itself with no code', async () => {
    const r = await call('POST', '/api/home-screen-app/this-device', {
      cookie: mikeSession(), headers: { 'Cf-Access-Jwt-Assertion': 'person-operator', 'User-Agent': 'Mozilla/5.0 (iPhone)' },
    })
    expect(r.status).toBe(200)
    const pass = cookieValue(r, svc.PASS_COOKIE)
    expect(pass).toMatch(/^hsp_/)
    // Enrolling again from the same device reuses its pass.
    const again = await call('POST', '/api/home-screen-app/this-device', {
      cookie: `${mikeSession()}; ${svc.PASS_COOKIE}=${pass}`, headers: { 'Cf-Access-Jwt-Assertion': 'person-operator' },
    })
    expect(again.json!.reused).toBe(true)
    expect((getDb().prepare('SELECT COUNT(*) AS n FROM home_screen_app_passes').get() as { n: number }).n).toBe(1)
  })
})

describe('keeping the app signed in', () => {
  it('refresh reopens the Access session from the pass; no pass is a 401, never a redirect', async () => {
    const pass = await pair(await codeFor())
    const ok = await call('POST', '/api/pwa/refresh', { cookie: `${svc.PASS_COOKIE}=${pass}` })
    expect(ok.status).toBe(200)
    expect(ok.json).toMatchObject({ ok: true, cf_access: 'ok' })
    expect(cookieValue(ok, 'CF_Authorization')).toBe('robot-cf.jwt.value')
    const none = await call('POST', '/api/pwa/refresh')
    expect(none.status).toBe(401)
    expect(none.location).toBeNull()
    expect(none.json).toMatchObject({ ok: false, code: 'no_pass' })
  })

  it('keeps a fresh app session instead of minting a new one each time', async () => {
    const pass = await pair(await codeFor())
    const r = await call('POST', '/api/pwa/refresh', { cookie: `${svc.PASS_COOKIE}=${pass}; ${mikeSession()}` })
    expect(cookieValue(r, 'token')).toBeNull()
  })

  it('a missing service token shows a plain message on this origin, not a Cloudflare redirect', async () => {
    const pass = await pair(await codeFor())
    cfResult = { status: 'not_configured', reason: 'unset' }
    const r = await call('GET', '/api/pwa/start', { cookie: `${svc.PASS_COOKIE}=${pass}` })
    expect(r.status).toBe(503)
    expect(r.location).toBeNull()
    expect(r.text).toContain('Access service token')
  })

  it('a revoked pass stops working and its cookie is cleared', async () => {
    const pass = await pair(await codeFor())
    const list = await call('GET', '/api/home-screen-app/passes', { cookie: mikeSession() })
    const id = (list.json!.passes as Array<{ id: number }>)[0].id
    // Someone else cannot revoke it.
    const sam = `token=${generateToken({ id: SAM, username: 'sam', role: 'member', created_at: '' })}`
    expect((await call('DELETE', `/api/home-screen-app/passes/${id}`, { cookie: sam })).status).toBe(404)
    expect((await call('DELETE', `/api/home-screen-app/passes/${id}`, { cookie: mikeSession() })).status).toBe(200)
    const r = await call('GET', '/api/pwa/start', { cookie: `${svc.PASS_COOKIE}=${pass}` })
    expect(r.status).toBe(200)
    expect(r.text).toContain('Connect this app')
    expect(r.cookies.some(c => c.startsWith(`${svc.PASS_COOKIE}=;`))).toBe(true)
  })

  it('sign out on the device revokes its pass and points back to the same-origin start page', async () => {
    const pass = await pair(await codeFor())
    const r = await call('POST', '/api/pwa/signout', { cookie: `${svc.PASS_COOKIE}=${pass}` })
    expect(r.json).toMatchObject({ ok: true, next: '/api/pwa/start' })
    expect(svc.findPass(getDb(), pass, clock)).toBeNull()
  })

  it('a pass unused for 90 days expires; each use pushes that out', async () => {
    const pass = await pair(await codeFor())
    clock += svc.PASS_IDLE_MS - 1000
    expect((await call('POST', '/api/pwa/refresh', { cookie: `${svc.PASS_COOKIE}=${pass}` })).status).toBe(200)
    clock += svc.PASS_IDLE_MS - 1000
    expect(svc.findPass(getDb(), pass, clock)).not.toBeNull()
    clock += 2000
    expect(svc.findPass(getDb(), pass, clock)).toBeNull()
  })
})

describe('Cloudflare sets no CF_Authorization cookie for the service token (obj 902569)', () => {
  const cfCookie = (r: Res) => r.cookies.find(c => c.startsWith('CF_Authorization='))

  it('pair → start: the phone still gets CF_Authorization (the probe assertion), host-only, httpOnly, Lax, until the JWT exp', async () => {
    realProbe = true
    const pass = await pair(await codeFor())
    const r = await call('GET', '/api/pwa/start', { cookie: `${svc.PASS_COOKIE}=${pass}` })
    expect(r.status).toBe(302)
    expect(r.location).toBe('/')
    expect(probeSeen!.url).toBe(`https://ai.example.com${probe.ACCESS_PROBE_PATH}`)
    const exp = Math.floor(clock / 1000) + 1800
    expect(cookieValue(r, 'CF_Authorization')).toBe(`robot-${exp}`)
    const line = cfCookie(r)!
    expect(line).toMatch(/Path=\/;/)
    expect(line).toMatch(/HttpOnly/)
    expect(line).toMatch(/SameSite=Lax/)
    expect(line).not.toMatch(/Domain=/i)
    expect(line).toMatch(/Max-Age=(1799|1800);/)
  })

  it('refresh does the same', async () => {
    const pass = await pair(await codeFor())
    realProbe = true
    const r = await call('POST', '/api/pwa/refresh', { cookie: `${svc.PASS_COOKIE}=${pass}` })
    expect(r.status).toBe(200)
    expect(r.json).toMatchObject({ ok: true, cf_access: 'ok' })
    expect(cookieValue(r, 'CF_Authorization')).toMatch(/^robot-\d+$/)
  })

  it('Access in front but no token from anywhere: a clear failure on this origin, never a silent success', async () => {
    const pass = await pair(await codeFor())
    cfResult = { status: 'not_behind_access', reason: 'no Access cookie issued' }
    const r = await call('GET', '/api/pwa/start', { cookie: `${svc.PASS_COOKIE}=${pass}` })
    expect(r.status).toBe(503)
    expect(r.location).toBeNull()
    expect(r.text).toContain('Cloudflare did not reopen the sign-in just now')
    expect(cfCookie(r)).toBeUndefined()
    const j = await call('POST', '/api/pwa/refresh', { cookie: `${svc.PASS_COOKIE}=${pass}` })
    expect(j.status).toBe(503)
    expect(j.json).toMatchObject({ ok: false, code: 'reopen_failed' })
  })

  it('the probe itself answers nothing without a nonce this server minted, even with a valid assertion', async () => {
    const r = await call('GET', probe.ACCESS_PROBE_PATH, { headers: { 'Cf-Access-Jwt-Assertion': `robot-${Math.floor(clock / 1000) + 1800}` } })
    expect(r.status).toBe(404)
    expect(r.text).not.toContain('robot-')
  })
})

describe('sameOriginPath', () => {
  it('accepts paths on this origin only', () => {
    expect(svc.sameOriginPath('/')).toBe('/')
    expect(svc.sameOriginPath('/api/pwa/start')).toBe('/api/pwa/start')
    for (const bad of ['//evil.example', 'https://acme.cloudflareaccess.com/cdn-cgi/access/login', '/\\evil', 'relative', '/a\r\nSet-Cookie: x']) {
      expect(() => svc.sameOriginPath(bad)).toThrow()
    }
  })
})

describe('startTarget (?next= on /api/pwa/start)', () => {
  it('keeps a same-origin page, refuses anything else and never loops back into /api', () => {
    expect(svc.startTarget('/o/42?tab=chat')).toBe('/o/42?tab=chat')
    expect(svc.startTarget(undefined)).toBe('/')
    for (const bad of ['//evil.example', 'https://acme.cloudflareaccess.com/', '/\\evil', '/api/pwa/start', '/api/auth/me', ['/a']]) {
      expect(svc.startTarget(bad)).toBe('/')
    }
  })

  it('a paired app reloading /o/42 comes back to /o/42 on this origin', async () => {
    const pass = await pair(await codeFor())
    const r = await call('GET', '/api/pwa/start?next=%2Fo%2F42', { cookie: `${svc.PASS_COOKIE}=${pass}` })
    expect(r.status).toBe(302)
    expectSameOrigin(r.location)
    expect(r.location).toBe('/o/42')
    const evil = await call('GET', '/api/pwa/start?next=%2F%2Fevil.example', { cookie: `${svc.PASS_COOKIE}=${pass}` })
    expect(evil.location).toBe('/')
  })
})
