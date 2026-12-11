/**
 * Home Screen app: stay inside the app on iPhone behind Cloudflare Access (obj 902333).
 *
 * The problem. iOS runs a Home Screen web app as its own little app with its
 * own cookie jar, and leaves it (opens Safari) on any navigation to another
 * origin. Cloudflare Access signs people in on `<team>.cloudflareaccess.com`,
 * so every launch with no (or an expired) Access session 302'd off this origin
 * and the "app" turned into a Safari tab.
 *
 * The fix, all on this install's own origin:
 *
 *   1. A PASS per paired device. It is minted only by a request that passed
 *      BOTH locks: a person verified by Cloudflare Access (a `Cf-Access-Jwt-
 *      Assertion` with an email) AND an app session cookie. Either the Home
 *      Screen app enrols itself while it is signed in (`via='device'`), or a
 *      signed-in browser shows a 10-minute, single-use pairing code that the
 *      app types in (`via='code'`). The pass lives in an httpOnly cookie scoped
 *      to `/api/pwa`, so it is never sent anywhere else; the DB keeps a sha256.
 *   2. `/api/pwa/*` is on the Cloudflare key-auth bypass list
 *      (install/api-bypass-paths.conf). With a valid pass, `/api/pwa/start` (the
 *      manifest's start_url) and `/api/pwa/refresh` trade the install's Access
 *      service token for a fresh `CF_Authorization` cookie on THIS host (the
 *      token never leaves the server) and, when needed, a fresh app session,
 *      then send the app to `/` on the same origin. No pass: a same-origin
 *      "Connect this app" page with the code box. Never a redirect off-origin.
 *
 * What it does NOT do: it does not switch Access off for the site, it does not
 * let anyone in without a pass, and a pass cannot mint another pass (a session
 * reopened by a pass carries the service token's Access identity, which has no
 * email, so the enrol routes refuse it). Remove a pass in Settings → Phone app.
 */
import crypto from 'crypto'
import { resolveStartTarget } from './home-screen-start-target.js'
import type Database from 'better-sqlite3'
import { cfAccessConfig, getCfAccessVerifier } from '../lib/cf-access.js'
import { CF_ACCESS_CLIENT_ID_ENV, CF_ACCESS_CLIENT_SECRET_ENV } from '../lib/card-browser-session.js'

export const PASS_COOKIE = 'ok_app_pass'
/** Only the public Home Screen routes ever see the pass. */
export const PASS_COOKIE_PATH = '/api/pwa'
export const PWA_START_PATH = '/api/pwa/start'
export const PWA_PAIR_PATH = '/api/pwa/pair'
/** A pass that is not used for this long expires; every use pushes it out again. */
export const PASS_IDLE_MS = 90 * 24 * 60 * 60 * 1000
export const CODE_TTL_MS = 10 * 60 * 1000

/** No 0/O, 1/I/L: easy to read off one screen and type on another. */
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'
const CODE_LENGTH = 8

export function sha256(v: string): string {
  return crypto.createHash('sha256').update(v).digest('hex')
}

export function generatePairingCode(): string {
  let out = ''
  for (let i = 0; i < CODE_LENGTH; i++) out += CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)]
  return out
}

/** "abcd-efgh" / "ABCD EFGH" → "ABCDEFGH"; null when it cannot be a code. */
export function normalizePairingCode(input: unknown): string | null {
  if (typeof input !== 'string') return null
  const v = input.toUpperCase().replace(/[\s-]/g, '')
  if (v.length !== CODE_LENGTH) return null
  for (const ch of v) if (!CODE_ALPHABET.includes(ch)) return null
  return v
}

export function formatPairingCode(code: string): string {
  return `${code.slice(0, 4)}-${code.slice(4)}`
}

const iso = (ms: number) => new Date(ms).toISOString()

/** A new code for this person; any older unused code of theirs stops working. */
export function createPairingCode(db: Database.Database, userId: number, now = Date.now()): { code: string; expiresAt: number } {
  const code = generatePairingCode()
  const expiresAt = now + CODE_TTL_MS
  db.transaction(() => {
    db.prepare('DELETE FROM home_screen_app_codes WHERE user_id = ? OR expires_at < ?').run(userId, iso(now - CODE_TTL_MS))
    db.prepare('INSERT INTO home_screen_app_codes (code_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)')
      .run(sha256(code), userId, iso(now), iso(expiresAt))
  })()
  return { code, expiresAt }
}

/** Spend a code: the person it belongs to, or null (unknown, used or expired). Single use. */
export function redeemPairingCode(db: Database.Database, input: unknown, now = Date.now()): number | null {
  const code = normalizePairingCode(input)
  if (!code) return null
  const row = db.prepare(
    `UPDATE home_screen_app_codes SET used_at = ?
      WHERE code_hash = ? AND used_at IS NULL AND expires_at > ?
      RETURNING user_id`,
  ).get(iso(now), sha256(code), iso(now)) as { user_id: number } | undefined
  return row ? row.user_id : null
}

export interface PassRow {
  id: number
  user_id: number
  label: string
  via: 'code' | 'device'
  created_at: string
  last_used_at: string | null
  expires_at: string
}

/** "iPhone", "iPad", "Android phone", … — a name the person recognises in the list. */
export function deviceLabel(userAgent: string | undefined): string {
  const ua = userAgent || ''
  if (/iPhone/i.test(ua)) return 'iPhone'
  if (/iPad/i.test(ua)) return 'iPad'
  if (/Android/i.test(ua)) return /Mobile/i.test(ua) ? 'Android phone' : 'Android tablet'
  if (/Macintosh/i.test(ua)) return 'Mac'
  if (/Windows/i.test(ua)) return 'Windows'
  return 'Home Screen app'
}

export function createPass(
  db: Database.Database,
  userId: number,
  via: 'code' | 'device',
  label: string,
  now = Date.now(),
): { token: string; id: number; expiresAt: number } {
  const token = `hsp_${crypto.randomBytes(32).toString('base64url')}`
  const expiresAt = now + PASS_IDLE_MS
  const r = db.prepare(
    `INSERT INTO home_screen_app_passes (user_id, token_hash, label, via, created_at, last_used_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(userId, sha256(token), label.slice(0, 60), via, iso(now), iso(now), iso(expiresAt))
  return { token, id: Number(r.lastInsertRowid), expiresAt }
}

/** The live pass behind this cookie value (not revoked, not expired, person still exists). */
export function findPass(db: Database.Database, token: unknown, now = Date.now()): PassRow | null {
  if (typeof token !== 'string' || !token.startsWith('hsp_') || token.length > 100) return null
  const row = db.prepare(
    `SELECT p.id, p.user_id, p.label, p.via, p.created_at, p.last_used_at, p.expires_at
       FROM home_screen_app_passes p JOIN users u ON u.id = p.user_id
      WHERE p.token_hash = ? AND p.revoked_at IS NULL AND p.expires_at > ?`,
  ).get(sha256(token), iso(now)) as PassRow | undefined
  return row ?? null
}

/** Record a use and push the idle expiry out again. Returns the new expiry. */
export function touchPass(db: Database.Database, id: number, now = Date.now()): number {
  const expiresAt = now + PASS_IDLE_MS
  db.prepare('UPDATE home_screen_app_passes SET last_used_at = ?, expires_at = ? WHERE id = ? AND revoked_at IS NULL')
    .run(iso(now), iso(expiresAt), id)
  return expiresAt
}

/** Revoke one pass; with userId, only if it is theirs. True when a live pass was revoked. */
export function revokePass(db: Database.Database, id: number, userId: number | null, now = Date.now()): boolean {
  const r = userId === null
    ? db.prepare('UPDATE home_screen_app_passes SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL').run(iso(now), id)
    : db.prepare('UPDATE home_screen_app_passes SET revoked_at = ? WHERE id = ? AND user_id = ? AND revoked_at IS NULL').run(iso(now), id, userId)
  return r.changes > 0
}

export function listPasses(db: Database.Database, userId: number, now = Date.now()): PassRow[] {
  return db.prepare(
    `SELECT id, user_id, label, via, created_at, last_used_at, expires_at
       FROM home_screen_app_passes
      WHERE user_id = ? AND revoked_at IS NULL AND expires_at > ?
      ORDER BY id DESC`,
  ).all(userId, iso(now)) as PassRow[]
}

/**
 * Is this install behind Cloudflare Access? Only then does a Home Screen app
 * need a pass: without Access the app's own sign-in page is already on this
 * origin, so a pass would only be a longer app session.
 */
export function accessInFront(env: NodeJS.ProcessEnv = process.env): boolean {
  return !!cfAccessConfig(env)
}

/** Does this install hold the Access service token the pass trades in? */
export function serviceTokenConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return !!(env[CF_ACCESS_CLIENT_ID_ENV] || '').trim() && !!(env[CF_ACCESS_CLIENT_SECRET_ENV] || '').trim()
}

/**
 * True when the request carries an Access session Cloudflare would accept for
 * this app: a CF_Authorization cookie whose signature, audience, issuer and
 * expiry check out. A person's token (email) or a service token's (no email)
 * both count — this only answers "will `/` load without a trip to Cloudflare?".
 */
export async function hasLiveAccessCookie(cookie: unknown): Promise<boolean> {
  const verifier = getCfAccessVerifier()
  if (!verifier || typeof cookie !== 'string' || !cookie) return false
  const r = await verifier.verify(cookie)
  return r.ok || r.reason === 'no_email'
}

/**
 * The enrol rule: a pass is minted only for a request a PERSON brought through
 * Cloudflare Access (an assertion with an email). A session reopened by a pass
 * rides the service token's identity (no email), so it can never mint another.
 */
export async function personPassedAccess(assertion: unknown): Promise<boolean> {
  const verifier = getCfAccessVerifier()
  if (!verifier) return false
  const r = await verifier.verify(typeof assertion === 'string' ? assertion : null)
  return r.ok
}

/**
 * Every redirect these routes send. A relative path on THIS origin only: never
 * `//host`, never a scheme, never a backslash trick. Throws on anything else so
 * a future edit cannot quietly send the app to another origin.
 */
export function sameOriginPath(path: string): string {
  if (!path.startsWith('/') || path.startsWith('//') || path.includes('\\') || /[\r\n]/.test(path)) {
    throw new Error(`refusing a redirect that is not a same-origin path: ${path}`)
  }
  return path
}

/**
 * Where /api/pwa/start sends the app afterwards. `next` is only a lookup key into
 * the app's own page table; the location is rebuilt from that table (obj 902562,
 * see home-screen-start-target.ts). Unknown or hostile values give `/`.
 */
export function startTarget(next: unknown): string {
  return resolveStartTarget(next)
}

// ── Pairing attempts: a public form, so it is rate-limited ──────────────────

const LIMIT_WINDOW_MS = 10 * 60 * 1000
const MAX_FAILS_PER_IP = 5
const MAX_FAILS_TOTAL = 30

/**
 * Failed pairing attempts per source and in total, over a 10-minute window.
 * With 31^8 codes (~40 bits), 10 minutes each and at most 30 wrong tries per
 * window install-wide, guessing a live code is not a realistic attack.
 */
export class PairingLimiter {
  private perIp = new Map<string, number[]>()
  private total: number[] = []

  private prune(list: number[], now: number): number[] {
    return list.filter(t => now - t < LIMIT_WINDOW_MS)
  }

  /** null when allowed, else seconds to wait. */
  blocked(ip: string, now = Date.now()): number | null {
    this.total = this.prune(this.total, now)
    const mine = this.prune(this.perIp.get(ip) ?? [], now)
    if (mine.length) this.perIp.set(ip, mine); else this.perIp.delete(ip)
    const hit = mine.length >= MAX_FAILS_PER_IP ? mine[0] : this.total.length >= MAX_FAILS_TOTAL ? this.total[0] : null
    return hit === null ? null : Math.max(1, Math.ceil((hit + LIMIT_WINDOW_MS - now) / 1000))
  }

  fail(ip: string, now = Date.now()): void {
    this.total.push(now)
    const mine = this.perIp.get(ip) ?? []
    mine.push(now)
    this.perIp.set(ip, mine)
  }
}

// ── The same-origin "Connect this app" page ─────────────────────────────────

function esc(v: string): string {
  return v.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string))
}

/**
 * The page a Home Screen app sees when it has no pass yet. Plain HTML, no
 * script (the CSP is script-src 'self'), a form that posts to this origin, and
 * the same install metadata as index.html so it is never a dead end.
 */
export function renderConnectPage(opts: { brandName: string; host: string; error?: string; status?: string }): string {
  const name = esc(opts.brandName)
  const host = esc(opts.host)
  const message = opts.error
    ? `<p class="msg err" role="alert">${esc(opts.error)}</p>`
    : opts.status ? `<p class="msg" role="status">${esc(opts.status)}</p>` : ''
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover" />
<meta name="apple-mobile-web-app-capable" content="yes" />
<meta name="mobile-web-app-capable" content="yes" />
<meta name="apple-mobile-web-app-title" content="${name}" />
<meta name="robots" content="noindex" />
<link rel="manifest" href="/api/branding/manifest.webmanifest" />
<link rel="apple-touch-icon" href="/api/branding/apple-touch-icon" />
<link rel="icon" href="/api/branding/favicon" />
<title>Connect this app · ${name}</title>
<style>
  html, body { margin: 0; min-height: 100%; background: #f6f8fa; color: #1f2328;
    font: 16px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
  body { box-sizing: border-box; min-height: 100dvh; display: flex; align-items: center; justify-content: center;
    padding: max(24px, env(safe-area-inset-top)) max(16px, env(safe-area-inset-right))
             max(24px, env(safe-area-inset-bottom)) max(16px, env(safe-area-inset-left)); }
  main { width: 100%; max-width: 420px; background: #fff; border: 1px solid #d1d9e0; border-radius: 8px; padding: 24px; }
  h1 { font-size: 20px; margin: 0 0 8px; }
  ol { padding-left: 20px; margin: 12px 0 16px; }
  label { display: block; font-weight: 600; margin-bottom: 6px; }
  input { box-sizing: border-box; width: 100%; font: 600 22px/1.2 ui-monospace, Menlo, monospace; letter-spacing: 0.12em;
    text-transform: uppercase; padding: 10px 12px; border: 1px solid #b7c0c9; border-radius: 6px; }
  button { margin-top: 12px; width: 100%; min-height: 44px; font: inherit; font-weight: 600; color: #fff;
    background: #1f6feb; border: 0; border-radius: 6px; }
  .msg { margin: 0 0 12px; padding: 8px 10px; border-radius: 6px; background: #ddf4ff; }
  .err { background: #ffebe9; color: #82071e; }
  .meta { margin: 16px 0 0; font-size: 13px; color: #59636e; }
  @media (prefers-color-scheme: dark) {
    html, body { background: #0d1117; color: #e6edf3; }
    main { background: #151b23; border-color: #3d444d; }
    input { background: #0d1117; color: #e6edf3; border-color: #3d444d; }
    .msg { background: #0c2d6b; } .err { background: #490202; color: #ffdcd7; }
    .meta { color: #9198a1; }
  }
</style>
</head>
<body>
<main>
  <h1>Connect this app</h1>
  <p>${name} needs a one-time code to keep this Home Screen app signed in.</p>
  <ol>
    <li>Open ${host} in Safari (or your browser), where you are signed in.</li>
    <li>Go to Settings → Phone app and tap <strong>Get a code</strong>.</li>
    <li>Type the code here. It works once and lasts 10 minutes.</li>
  </ol>
  ${message}
  <form method="post" action="${PWA_PAIR_PATH}">
    <label for="code">Code</label>
    <input id="code" name="code" type="text" inputmode="text" autocomplete="one-time-code" autocapitalize="characters"
      autocorrect="off" spellcheck="false" maxlength="9" placeholder="ABCD-EFGH" required autofocus />
    <button type="submit">Connect</button>
  </form>
  <p class="meta">Sign-in stays on ${host}.</p>
</main>
</body>
</html>
`
}
