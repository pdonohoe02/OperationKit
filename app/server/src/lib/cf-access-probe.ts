/**
 * Access assertion probe (obj 902569).
 *
 * Cloudflare Access lets the install's service token through, but it does not
 * always answer with a `CF_Authorization` Set-Cookie. It DOES forward a signed
 * application JWT to the origin in `Cf-Access-Jwt-Assertion` on every request
 * it lets through, and that JWT is exactly the value the `CF_Authorization`
 * cookie would carry. So the server calls ITSELF through Cloudflare at a path
 * Access guards, and this probe hands back the assertion of that one request.
 *
 * The probe answers (and otherwise 404s, saying nothing) only when ALL hold:
 *   - the request carries a nonce THIS process minted for this exchange, less
 *     than 30 s ago, never used before (compared in constant time, burnt on use);
 *   - the assertion verifies for this app (signature, AUD, issuer, expiry) AND
 *     is the install's own service token (no email, common_name = client id).
 * The JWT is never logged and the answer is `no-store`. The route sits under
 * /api/home-screen-app, which install/api-bypass-lib.sh refuses to bypass, so a
 * request only reaches it after Access checked the service token.
 */
import crypto from 'node:crypto'
import type { Request, Response } from 'express'
import { CF_ACCESS_HEADER, getCfAccessVerifier } from './cf-access.js'
import {
  ACCESS_PROBE_NONCE_HEADER,
  CF_ACCESS_CLIENT_ID_ENV,
  exchangeCfAccessServiceToken,
  type CfAccessExchange,
} from './card-browser-session.js'

/** Full path of the probe (mounted by routes/home-screen-app.ts). */
export const ACCESS_PROBE_PATH = '/api/home-screen-app/access-probe'
export const ACCESS_PROBE_NONCE_TTL_MS = 30_000
/** At most this many exchanges can be in flight; the oldest nonce is dropped first. */
const MAX_LIVE_NONCES = 64

const live = new Map<string, number>() // nonce -> expiresAt

function prune(now: number): void {
  for (const [n, exp] of live) if (exp <= now) live.delete(n)
}

/** A fresh one-time nonce for one exchange. */
export function mintAccessProbeNonce(now = Date.now()): string {
  prune(now)
  while (live.size >= MAX_LIVE_NONCES) {
    const oldest = live.keys().next().value
    if (oldest === undefined) break
    live.delete(oldest)
  }
  const nonce = crypto.randomBytes(32).toString('base64url')
  live.set(nonce, now + ACCESS_PROBE_NONCE_TTL_MS)
  return nonce
}

/** True once per minted, unexpired nonce. Every live nonce is compared in constant time. */
export function consumeAccessProbeNonce(value: unknown, now = Date.now()): boolean {
  prune(now)
  if (typeof value !== 'string' || !value) return false
  const got = crypto.createHash('sha256').update(value).digest()
  let match: string | null = null
  for (const n of live.keys()) {
    const want = crypto.createHash('sha256').update(n).digest()
    if (crypto.timingSafeEqual(got, want)) match = n
  }
  if (match === null) return false
  live.delete(match)
  return true
}

/** Test hook. */
export function clearAccessProbeNoncesForTests(): void {
  live.clear()
}

export function createAccessProbeHandler(opts: { env?: NodeJS.ProcessEnv; now?: () => number } = {}) {
  const env = opts.env ?? process.env
  const now = opts.now ?? (() => Date.now())
  return async (req: Request, res: Response): Promise<void> => {
    res.setHeader('Cache-Control', 'no-store')
    const notFound = () => { res.status(404).json({ error: 'Not found' }) }
    // The nonce is checked (and burnt) first: without one, nothing else is looked at.
    if (!consumeAccessProbeNonce(req.get(ACCESS_PROBE_NONCE_HEADER), now())) { notFound(); return }
    const clientId = (env[CF_ACCESS_CLIENT_ID_ENV] || '').trim()
    const verifier = getCfAccessVerifier(env)
    const assertion = req.get(CF_ACCESS_HEADER)
    if (!clientId || !verifier || !assertion) { notFound(); return }
    const v = await verifier.verifyServiceToken(assertion, clientId)
    if (!v.ok) { notFound(); return }
    res.json({ assertion, exp: v.exp })
  }
}

/**
 * The service-token exchange the Home Screen app and the card browser use:
 * one request to the probe, through Cloudflare, with a fresh nonce. A
 * CF_Authorization Set-Cookie still wins when Cloudflare sends one.
 */
export function exchangeCfAccessViaProbe(
  publicUrl: string,
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch,
  now = Date.now(),
): Promise<CfAccessExchange> {
  return exchangeCfAccessServiceToken(publicUrl, env, fetchImpl, now, ACCESS_PROBE_PATH, {
    probeNonce: () => mintAccessProbeNonce(now),
  })
}
