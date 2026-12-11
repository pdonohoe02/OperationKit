/**
 * obj 902569: the Access assertion probe, the verifier's service-token mode and
 * the exchange fallback, with real RS256 tokens against a fake certs endpoint.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import crypto from 'crypto'
import http from 'http'
import express from 'express'
import jwt from 'jsonwebtoken'
import { CfAccessVerifier, cfAccessConfig, getCfAccessVerifier, setCfAccessVerifierForTests } from './cf-access.js'
import { exchangeCfAccessServiceToken, ACCESS_PROBE_NONCE_HEADER } from './card-browser-session.js'
import {
  ACCESS_PROBE_PATH,
  ACCESS_PROBE_NONCE_TTL_MS,
  clearAccessProbeNoncesForTests,
  consumeAccessProbeNonce,
  createAccessProbeHandler,
  exchangeCfAccessViaProbe,
  mintAccessProbeNonce,
} from './cf-access-probe.js'

const TEAM = 'acme.cloudflareaccess.com'
const AUD = 'aud-tag-902569'
const ISS = `https://${TEAM}`
const CLIENT_ID = 'svc-0123.access'
const ENV = {
  OK_CF_ACCESS_TEAM: TEAM,
  OK_CF_ACCESS_AUD: AUD,
  CARD_BROWSER_CF_ACCESS_CLIENT_ID: CLIENT_ID,
  CARD_BROWSER_CF_ACCESS_CLIENT_SECRET: 'test-only-not-a-secret',
} as NodeJS.ProcessEnv

let cfKey: crypto.KeyObject
let attacker: crypto.KeyObject
let server: http.Server
let base: string

function serviceJwt(claims: object = {}, opts: jwt.SignOptions = {}, key = cfKey): string {
  return jwt.sign({ common_name: CLIENT_ID, type: 'app', ...claims }, key, {
    algorithm: 'RS256', keyid: 'k1', audience: [AUD], issuer: ISS, expiresIn: 1800, ...opts,
  })
}

beforeAll(async () => {
  const pair = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 })
  cfKey = pair.privateKey
  attacker = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey
  const jwk = { ...pair.publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256' }
  const certs = async () => ({ ok: true, status: 200, json: async () => ({ keys: [jwk] }) })
  setCfAccessVerifierForTests(new CfAccessVerifier(cfAccessConfig(ENV)!, certs))
  const app = express()
  app.get(ACCESS_PROBE_PATH, createAccessProbeHandler({ env: ENV }))
  server = http.createServer(app)
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()))
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`
})

afterAll(async () => {
  await new Promise<void>(r => server.close(() => r()))
  setCfAccessVerifierForTests(null)
})

beforeEach(() => clearAccessProbeNoncesForTests())

async function hitProbe(headers: Record<string, string>) {
  const r = await fetch(`${base}${ACCESS_PROBE_PATH}`, { headers })
  return { status: r.status, cache: r.headers.get('cache-control'), text: await r.text() }
}

describe('verifyServiceToken', () => {
  const v = () => new CfAccessVerifier(cfAccessConfig(ENV)!, async () => ({
    ok: true, status: 200, json: async () => ({ keys: [] }),
  }))

  it('accepts the install service token and returns its exp; verify() still refuses it (person path unchanged)', async () => {
    const ver = getCfAccessVerifier(ENV)!
    const t = serviceJwt()
    const r = await ver.verifyServiceToken(t, CLIENT_ID)
    expect(r.ok).toBe(true)
    expect((r as { exp: number }).exp).toBe((jwt.decode(t) as { exp: number }).exp)
    expect(await ver.verify(t)).toEqual({ ok: false, reason: 'no_email' })
  })

  it('refuses another client id, a person token, a bad signature, the wrong AUD and an expired token', async () => {
    const ver = getCfAccessVerifier(ENV)!
    expect((await ver.verifyServiceToken(serviceJwt({ common_name: 'other.access' }), CLIENT_ID)).ok).toBe(false)
    expect((await ver.verifyServiceToken(serviceJwt({ email: 'a@b.co' }), CLIENT_ID)).ok).toBe(false)
    expect((await ver.verifyServiceToken(serviceJwt({}, {}, attacker), CLIENT_ID))).toEqual({ ok: false, reason: 'bad_signature' })
    expect((await ver.verifyServiceToken(serviceJwt({}, { audience: ['other-aud'] }), CLIENT_ID))).toEqual({ ok: false, reason: 'wrong_audience' })
    expect((await ver.verifyServiceToken(serviceJwt({}, { expiresIn: -120 }), CLIENT_ID))).toEqual({ ok: false, reason: 'expired' })
    expect((await ver.verifyServiceToken(serviceJwt(), ''))).toEqual({ ok: false, reason: 'wrong_identity' })
  })

  it('fails closed when keys never load', async () => {
    expect((await v().verifyServiceToken(serviceJwt(), CLIENT_ID)).ok).toBe(false)
  })
})

describe('nonces', () => {
  it('are single-use and expire after 30 s', () => {
    const now = 1_000_000
    const a = mintAccessProbeNonce(now)
    expect(consumeAccessProbeNonce(a, now + 1)).toBe(true)
    expect(consumeAccessProbeNonce(a, now + 2)).toBe(false)
    const b = mintAccessProbeNonce(now)
    expect(consumeAccessProbeNonce(b, now + ACCESS_PROBE_NONCE_TTL_MS)).toBe(false)
    expect(consumeAccessProbeNonce('', now)).toBe(false)
    expect(consumeAccessProbeNonce(undefined, now)).toBe(false)
  })
})

describe('GET probe', () => {
  it('a minted nonce + a valid service-token assertion → the JWT, no-store', async () => {
    const t = serviceJwt()
    const r = await hitProbe({ [ACCESS_PROBE_NONCE_HEADER]: mintAccessProbeNonce(), 'Cf-Access-Jwt-Assertion': t })
    expect(r.status).toBe(200)
    expect(r.cache).toBe('no-store')
    expect(JSON.parse(r.text)).toEqual({ assertion: t, exp: (jwt.decode(t) as { exp: number }).exp })
  })

  it('404 with no nonce, a wrong nonce, a replayed nonce or an expired nonce', async () => {
    const t = serviceJwt()
    expect((await hitProbe({ 'Cf-Access-Jwt-Assertion': t })).status).toBe(404)
    mintAccessProbeNonce()
    expect((await hitProbe({ [ACCESS_PROBE_NONCE_HEADER]: 'guess', 'Cf-Access-Jwt-Assertion': t })).status).toBe(404)
    const n = mintAccessProbeNonce()
    expect((await hitProbe({ [ACCESS_PROBE_NONCE_HEADER]: n, 'Cf-Access-Jwt-Assertion': t })).status).toBe(200)
    const replay = await hitProbe({ [ACCESS_PROBE_NONCE_HEADER]: n, 'Cf-Access-Jwt-Assertion': t })
    expect(replay.status).toBe(404)
    expect(replay.text).not.toContain(t)
    const old = mintAccessProbeNonce(Date.now() - ACCESS_PROBE_NONCE_TTL_MS - 1)
    expect((await hitProbe({ [ACCESS_PROBE_NONCE_HEADER]: old, 'Cf-Access-Jwt-Assertion': t })).status).toBe(404)
  })

  it('404 for a bad signature, the wrong AUD, a person token or no assertion, and the nonce is burnt anyway', async () => {
    for (const assertion of [serviceJwt({}, {}, attacker), serviceJwt({}, { audience: ['x'] }), serviceJwt({ email: 'p@x.co' })]) {
      const n = mintAccessProbeNonce()
      const r = await hitProbe({ [ACCESS_PROBE_NONCE_HEADER]: n, 'Cf-Access-Jwt-Assertion': assertion })
      expect(r.status).toBe(404)
      expect(r.text).not.toContain(assertion)
      expect(consumeAccessProbeNonce(n)).toBe(false)
    }
    expect((await hitProbe({ [ACCESS_PROBE_NONCE_HEADER]: mintAccessProbeNonce() })).status).toBe(404)
  })
})

describe('exchange fallback when Cloudflare sets no CF_Authorization cookie', () => {
  /** A fake Cloudflare: checks the service token, sets NO cookie, adds the assertion, forwards to the origin. */
  function viaCloudflare(assertion: () => string, seen: { headers?: Record<string, string> } = {}) {
    return (async (url: string, init: RequestInit) => {
      const h = init.headers as Record<string, string>
      seen.headers = h
      if (h['CF-Access-Client-Id'] !== CLIENT_ID) {
        return new Response('', { status: 302, headers: { location: `https://${TEAM}/cdn-cgi/access/login/x` } })
      }
      const fwd: Record<string, string> = { 'Cf-Access-Jwt-Assertion': assertion() }
      if (h[ACCESS_PROBE_NONCE_HEADER]) fwd[ACCESS_PROBE_NONCE_HEADER] = h[ACCESS_PROBE_NONCE_HEADER]
      const r = await fetch(`${base}${new URL(url).pathname}`, { headers: fwd })
      return new Response(await r.text(), { status: r.status })
    }) as unknown as typeof fetch
  }

  it('no Set-Cookie + probe JWT → ok, cookie value = the JWT, expiry = its exp', async () => {
    const t = serviceJwt()
    const seen: { headers?: Record<string, string> } = {}
    const r = await exchangeCfAccessViaProbe('https://ai.example.com', ENV, viaCloudflare(() => t, seen))
    expect(r).toEqual({ status: 'ok', cookie: { name: 'CF_Authorization', value: t, expiresAt: (jwt.decode(t) as { exp: number }).exp * 1000 } })
    expect(seen.headers![ACCESS_PROBE_NONCE_HEADER]).toMatch(/^[A-Za-z0-9_-]{43}$/)
  })

  it('a Set-Cookie from Cloudflare still wins', async () => {
    const fake = (async () => new Response('', { status: 200, headers: { 'set-cookie': 'CF_Authorization=from-cf; Max-Age=60; Path=/' } })) as unknown as typeof fetch
    const r = await exchangeCfAccessViaProbe('https://ai.example.com', ENV, fake, 1000)
    expect(r).toEqual({ status: 'ok', cookie: { name: 'CF_Authorization', value: 'from-cf', expiresAt: 61_000 } })
  })

  it('a probe answer that does not verify locally is not used', async () => {
    const fake = (async () => new Response(JSON.stringify({ assertion: serviceJwt({ common_name: 'other.access' }) }), { status: 200 })) as unknown as typeof fetch
    expect((await exchangeCfAccessViaProbe('https://ai.example.com', ENV, fake)).status).toBe('failed')
  })

  it('Access in front + 200 with nothing → failed with a reason, not not_behind_access', async () => {
    const fake = (async () => new Response('ok', { status: 200 })) as unknown as typeof fetch
    const r = await exchangeCfAccessServiceToken('https://ai.example.com', ENV, fake)
    expect(r.status).toBe('failed')
    expect((r as { reason: string }).reason).toMatch(/no CF_Authorization cookie/)
    // Without Access configured it is still "not behind Access".
    const noAccess = { CARD_BROWSER_CF_ACCESS_CLIENT_ID: CLIENT_ID, CARD_BROWSER_CF_ACCESS_CLIENT_SECRET: 'x' } as NodeJS.ProcessEnv
    expect((await exchangeCfAccessServiceToken('https://ai.example.com', noAccess, fake)).status).toBe('not_behind_access')
  })
})
