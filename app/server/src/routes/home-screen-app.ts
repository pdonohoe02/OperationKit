/**
 * Home Screen app routes (obj 902333). See services/home-screen-app.ts for the why.
 *
 * Two routers, kept apart on purpose:
 *
 *   /api/pwa/*              PUBLIC. On the Cloudflare key-auth bypass list, so a
 *                           Home Screen app with no Access session reaches them
 *                           without a trip to `<team>.cloudflareaccess.com`.
 *                           Every route here needs the pass cookie to do anything
 *                           beyond showing the "Connect this app" page, and every
 *                           redirect is a same-origin path (sameOriginPath).
 *     GET  /start           the manifest's start_url (`?next=/path` for an in-app reload)
 *     POST /pair            the Connect page's form: a pairing code → a pass
 *     POST /refresh         the running app keeps its Access + app session fresh
 *     POST /signout         this device forgets its pass
 *
 *   /api/home-screen-app/*  SIGNED IN, behind Access (NOT on the bypass list).
 *     GET    /passes        this person's paired apps
 *     POST   /code          a 10-minute pairing code
 *     POST   /this-device   the signed-in Home Screen app enrols itself
 *     DELETE /passes/:id    revoke one
 *     GET    /access-probe  the server's own service-token call through Access
 *                           gets its Access JWT back (nonce-gated, else 404;
 *                           lib/cf-access-probe.ts, obj 902569)
 */
import express, { Router, type Request, type Response } from 'express'
import type Database from 'better-sqlite3'
import { getDb } from '../db/index.js'
import { generateToken, requireAuth, verifyToken, type AuthRequest } from '../middleware/auth.js'
import { CF_ACCESS_HEADER } from '../lib/cf-access.js'
import { type CfAccessExchange } from '../lib/card-browser-session.js'
import { createAccessProbeHandler, exchangeCfAccessViaProbe } from '../lib/cf-access-probe.js'
import { resolvePublicBaseUrl } from '../lib/public-url.js'
import { resolveBrandName } from '../services/branding-config.js'
import {
  PASS_COOKIE,
  PASS_COOKIE_PATH,
  PairingLimiter,
  accessInFront,
  createPairingCode,
  createPass,
  deviceLabel,
  findPass,
  formatPairingCode,
  hasLiveAccessCookie,
  listPasses,
  personPassedAccess,
  redeemPairingCode,
  renderConnectPage,
  revokePass,
  sameOriginPath,
  serviceTokenConfigured,
  startTarget,
  touchPass,
  PWA_START_PATH,
  type PassRow,
} from '../services/home-screen-app.js'
import { asyncHandler } from '../lib/async-handler.js'

const APP_TOKEN_TTL_MS = 7 * 24 * 60 * 60 * 1000
/** Re-mint the app session when it has less than this left. */
const APP_TOKEN_RENEW_MS = 24 * 60 * 60 * 1000

export interface HomeScreenAppDeps {
  exchange?: (publicUrl: string) => Promise<CfAccessExchange>
  publicUrl?: () => string
  now?: () => number
  db?: () => Database.Database
  env?: NodeJS.ProcessEnv
  limiter?: PairingLimiter
}

const secureCookies = () => process.env.NODE_ENV === 'production'

function setPassCookie(res: Response, token: string, expiresAt: number, now: number): void {
  res.cookie(PASS_COOKIE, token, {
    httpOnly: true,
    secure: secureCookies(),
    sameSite: 'lax',
    path: PASS_COOKIE_PATH,
    maxAge: Math.max(0, expiresAt - now),
  })
}

function clearPassCookie(res: Response): void {
  res.clearCookie(PASS_COOKIE, { path: PASS_COOKIE_PATH })
}

function noStore(res: Response): void {
  res.setHeader('Cache-Control', 'no-store')
}

/** A JWT for the app session, unless the request already holds one with a day or more left. */
function appTokenNeedsRenewal(raw: unknown, now: number): boolean {
  if (typeof raw !== 'string' || !raw) return true
  if (!verifyToken(raw)) return true
  try {
    const payload = JSON.parse(Buffer.from(raw.split('.')[1] || '', 'base64url').toString('utf8')) as { exp?: number }
    return typeof payload.exp !== 'number' || payload.exp * 1000 - now < APP_TOKEN_RENEW_MS
  } catch {
    return true
  }
}

interface UserRow { id: number; username: string; role: 'admin' | 'member'; email: string | null; created_at: string; must_change_password: number }

/**
 * Reopen this device's sessions from its pass: a fresh CF_Authorization cookie
 * on this host (when the install is behind Access) and an app session when the
 * one it holds is missing or nearly out. Returns why it could not, if it could not.
 */
async function reopenSessions(
  req: Request,
  res: Response,
  pass: PassRow,
  deps: Required<Pick<HomeScreenAppDeps, 'exchange' | 'publicUrl' | 'now' | 'env'>>,
  db: Database.Database,
): Promise<{ ok: true; cfAccess: CfAccessExchange['status'] | 'not_needed' } | { ok: false; reason: string }> {
  const now = deps.now()
  let cfAccess: CfAccessExchange['status'] | 'not_needed' = 'not_needed'
  if (accessInFront(deps.env)) {
    let base: string
    try {
      base = deps.publicUrl()
      new URL(base)
    } catch {
      return { ok: false, reason: 'This install has no public address set, so it cannot reopen your sign-in.' }
    }
    const cf = await deps.exchange(base)
    cfAccess = cf.status
    if (cf.status === 'ok') {
      const exp = cf.cookie.expiresAt ?? now + 60 * 60 * 1000
      res.cookie(cf.cookie.name, cf.cookie.value, {
        httpOnly: true,
        secure: secureCookies(),
        sameSite: 'lax',
        path: '/',
        maxAge: Math.max(0, exp - now),
        encode: String,
      })
    } else {
      // Access is configured in front (accessInFront above), so "not behind
      // Access" is no answer either: the phone would bounce to Cloudflare.
      console.warn(`[home-screen-app] pass #${pass.id}: Access session not reopened (${cf.status}: ${cf.reason})`)
      return {
        ok: false,
        reason: cf.status === 'not_configured'
          ? 'This install cannot reopen the Cloudflare sign-in by itself yet. An admin needs to add its Access service token.'
          : 'Cloudflare did not reopen the sign-in just now. Try again in a minute.',
      }
    }
  }
  if (appTokenNeedsRenewal(req.cookies?.token, now)) {
    const user = db.prepare('SELECT id, username, role, email, created_at, must_change_password FROM users WHERE id = ?')
      .get(pass.user_id) as UserRow | undefined
    if (user && !Number(user.must_change_password)) {
      res.cookie('token', generateToken({ id: user.id, username: user.username, role: user.role, created_at: user.created_at }), {
        httpOnly: true,
        secure: secureCookies(),
        sameSite: 'strict',
        path: '/',
        maxAge: APP_TOKEN_TTL_MS,
      })
    }
  }
  const expiresAt = touchPass(db, pass.id, now)
  setPassCookie(res, req.cookies?.[PASS_COOKIE], expiresAt, now)
  return { ok: true, cfAccess }
}

function clientIp(req: Request): string {
  return req.ip || req.socket?.remoteAddress || 'unknown'
}

/** A POST to the public routes must come from this origin (a page here, or the app itself). */
function sameOriginPost(req: Request): boolean {
  const site = req.get('sec-fetch-site')
  if (site) return site === 'same-origin' || site === 'none'
  const origin = req.get('origin')
  if (!origin) return true
  try {
    return new URL(origin).host === req.get('host')
  } catch {
    return false
  }
}

export function createPwaPublicRouter(input: HomeScreenAppDeps = {}): Router {
  const router = Router()
  const env = input.env ?? process.env
  const deps = {
    exchange: input.exchange ?? ((u: string) => exchangeCfAccessViaProbe(u, env)),
    publicUrl: input.publicUrl ?? (() => resolvePublicBaseUrl(env)),
    now: input.now ?? (() => Date.now()),
    env,
  }
  const db = input.db ?? (() => getDb())
  const limiter = input.limiter ?? new PairingLimiter()
  const host = (req: Request) => req.get('host') || 'this site'

  const page = (req: Request, res: Response, status: number, extra: { error?: string; status?: string } = {}) => {
    noStore(res)
    res.status(status).type('html').send(renderConnectPage({ brandName: resolveBrandName(deps.env), host: host(req), ...extra }))
  }

  router.use(express.urlencoded({ extended: false, limit: '2kb' }))

  router.get('/start', asyncHandler(async (req: Request, res: Response) => {
    noStore(res)
    const pass = findPass(db(), req.cookies?.[PASS_COOKIE], deps.now())
    if (pass) {
      const r = await reopenSessions(req, res, pass, deps, db())
      if (!r.ok) { page(req, res, 503, { error: r.reason }); return }
      res.redirect(302, sameOriginPath(startTarget(req.query.next)))
      return
    }
    if (req.cookies?.[PASS_COOKIE]) clearPassCookie(res)
    // No pass. Without Access there is nothing to reopen: the app's own sign-in
    // page is on this origin. With a live Access session the app loads as is
    // (and enrols itself once signed in). Otherwise: the Connect page, here.
    if (!accessInFront(deps.env) || await hasLiveAccessCookie(req.cookies?.CF_Authorization)) {
      res.redirect(302, sameOriginPath(startTarget(req.query.next)))
      return
    }
    page(req, res, 200)
  }))

  router.post('/pair', asyncHandler(async (req: Request, res: Response) => {
    if (!sameOriginPost(req)) { page(req, res, 403, { error: 'Open this page from the Home Screen app itself.' }); return }
    const ip = clientIp(req)
    const wait = limiter.blocked(ip, deps.now())
    if (wait !== null) {
      res.setHeader('Retry-After', String(wait))
      page(req, res, 429, { error: 'Too many tries. Wait a few minutes, then get a new code.' })
      return
    }
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as { code?: unknown }
    const userId = redeemPairingCode(db(), body.code, deps.now())
    if (userId === null) {
      limiter.fail(ip, deps.now())
      page(req, res, 400, { error: 'That code did not work. Codes work once and last 10 minutes: get a new one and try again.' })
      return
    }
    const pass = createPass(db(), userId, 'code', deviceLabel(req.get('user-agent')), deps.now())
    console.log(`[home-screen-app] pass #${pass.id} paired by code for user #${userId} (${deviceLabel(req.get('user-agent'))})`)
    setPassCookie(res, pass.token, pass.expiresAt, deps.now())
    noStore(res)
    res.redirect(303, sameOriginPath(PWA_START_PATH))
  }))

  router.post('/refresh', asyncHandler(async (req: Request, res: Response) => {
    noStore(res)
    if (!sameOriginPost(req)) { res.status(403).json({ ok: false, code: 'cross_site' }); return }
    const pass = findPass(db(), req.cookies?.[PASS_COOKIE], deps.now())
    if (!pass) {
      if (req.cookies?.[PASS_COOKIE]) clearPassCookie(res)
      res.status(401).json({ ok: false, code: 'no_pass', access_in_front: accessInFront(deps.env) })
      return
    }
    const r = await reopenSessions(req, res, pass, deps, db())
    if (!r.ok) { res.status(503).json({ ok: false, code: 'reopen_failed', error: r.reason }); return }
    res.json({ ok: true, cf_access: r.cfAccess })
  }))

  router.post('/signout', (req: Request, res: Response) => {
    noStore(res)
    if (!sameOriginPost(req)) { res.status(403).json({ ok: false, code: 'cross_site' }); return }
    const pass = findPass(db(), req.cookies?.[PASS_COOKIE], deps.now())
    if (pass) revokePass(db(), pass.id, null, deps.now())
    clearPassCookie(res)
    res.clearCookie('token', { path: '/' })
    res.clearCookie('CF_Authorization', { path: '/' })
    res.json({ ok: true, next: sameOriginPath(PWA_START_PATH) })
  })

  return router
}

function passJson(p: PassRow) {
  return { id: p.id, label: p.label, via: p.via, created_at: p.created_at, last_used_at: p.last_used_at, expires_at: p.expires_at }
}

export function createHomeScreenAppRouter(input: HomeScreenAppDeps = {}): Router {
  const router = Router()
  const now = input.now ?? (() => Date.now())
  const env = input.env ?? process.env
  const db = input.db ?? (() => getDb())

  /** Both locks: a person through Access AND an app session cookie (never a key, a card or a pass). */
  async function enrolRefusal(req: AuthRequest): Promise<{ status: number; code: string; error: string } | null> {
    if (req.authVia !== 'session' || !req.cookies?.token) {
      return { status: 403, code: 'browser_session_required', error: 'Only a person signed in in the app can do this.' }
    }
    if (!accessInFront(env)) {
      return {
        status: 409,
        code: 'not_behind_access',
        error: 'This install is not behind Cloudflare Access, so the Home Screen app signs in on this site and needs no code.',
      }
    }
    if (!await personPassedAccess(req.get(CF_ACCESS_HEADER))) {
      return {
        status: 403,
        code: 'access_identity_required',
        error: 'Open the app in your browser, signed in with Cloudflare Access, to get a code.',
      }
    }
    return null
  }

  // No app login here on purpose: the caller is this server itself, through
  // Cloudflare, holding a nonce it just minted. See lib/cf-access-probe.ts.
  router.get('/access-probe', asyncHandler(createAccessProbeHandler({ env, now })))

  router.get('/passes', requireAuth, (req: AuthRequest, res: Response) => {
    res.json({
      access_in_front: accessInFront(env),
      service_token: serviceTokenConfigured(env),
      passes: listPasses(db(), req.user!.id, now()).map(passJson),
    })
  })

  router.post('/code', requireAuth, asyncHandler(async (req: AuthRequest, res: Response) => {
    const refusal = await enrolRefusal(req)
    if (refusal) { res.status(refusal.status).json({ error: refusal.error, code: refusal.code }); return }
    const { code, expiresAt } = createPairingCode(db(), req.user!.id, now())
    noStore(res)
    res.json({ code: formatPairingCode(code), expires_at: new Date(expiresAt).toISOString() })
  }))

  router.post('/this-device', requireAuth, asyncHandler(async (req: AuthRequest, res: Response) => {
    const refusal = await enrolRefusal(req)
    if (refusal) { res.status(refusal.status).json({ error: refusal.error, code: refusal.code }); return }
    const existing = findPass(db(), req.cookies?.[PASS_COOKIE], now())
    if (existing && existing.user_id === req.user!.id) {
      res.json({ ok: true, pass: passJson(existing), reused: true })
      return
    }
    const label = deviceLabel(req.get('user-agent'))
    const pass = createPass(db(), req.user!.id, 'device', label, now())
    console.log(`[home-screen-app] pass #${pass.id} enrolled by the signed-in app for user #${req.user!.id} (${label})`)
    setPassCookie(res, pass.token, pass.expiresAt, now())
    noStore(res)
    res.json({ ok: true, pass: { id: pass.id, label, via: 'device' } })
  }))

  router.delete('/passes/:id', requireAuth, (req: AuthRequest, res: Response) => {
    const id = Number(req.params.id)
    if (!Number.isInteger(id) || id <= 0) { res.status(400).json({ error: 'Bad id' }); return }
    if (!revokePass(db(), id, req.user!.id, now())) { res.status(404).json({ error: 'Not found' }); return }
    res.json({ ok: true })
  })

  return router
}

export const pwaPublicRouter = createPwaPublicRouter()
export const homeScreenAppRouter = createHomeScreenAppRouter()
