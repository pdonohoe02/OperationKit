/**
 * Card browser health (obj 902618): is the browser that bots and card sessions
 * use actually up, and does it work end to end?
 *
 *   * `cardBrowserStatus()` — what Settings → Browser shows: configured or not,
 *     the two endpoints, "running" from a cheap MCP handshake (no browser is
 *     launched), and the LAST smoke test with its time and result.
 *   * `runCardBrowserSmoke()` — the real check: open a page in one isolated
 *     browser context of the card-browser container and read its title. That
 *     exercises the whole path a reviewer or bot takes (MCP → Playwright →
 *     sandboxed Chromium → egress guard). The result is stored in
 *     `settings.card_browser_last_check` (JSON, no secret: a URL, a title, an
 *     error text) so Settings can show "last check".
 *
 * Callers: install/verify.sh (POST /api/internal/install/browser-smoke, prints
 * PASS/FAIL), Settings → Browser (GET / POST /api/admin/card-browser), and a
 * host-only timer (`startCardBrowserHealthTimer`, every 30 minutes + once soon
 * after boot) so "last check" stays fresh without anyone clicking.
 */
import { getDb } from '../db/index.js'
import { readSetting } from '../lib/settings.js'
import { resolveBrowserPolicy } from '../lib/browser-policy.js'
import { cardBrowserServiceUrl, pingCardBrowser, remoteCardBrowserPageTitle } from '../lib/card-browser-service.js'
import { lastSavedLoginsSync, syncSavedLogins, type SavedLoginsSync } from './card-browser-saved-logins.js'
import { PLAYWRIGHT_MCP_VERSION, PLAYWRIGHT_VERSION, CHROMIUM_VERSION } from '../lib/browser-pins.js'

export const CARD_BROWSER_LAST_CHECK_KEY = 'card_browser_last_check'
export const CARD_BROWSER_SMOKE_URL_ENV = 'CARD_BROWSER_SMOKE_URL'
const SMOKE_TIMEOUT_MS = 45_000
const PING_TIMEOUT_MS = 4_000
const TIMER_MS = 30 * 60_000
const FIRST_RUN_MS = 90_000
const SAVED_LOGINS_SYNC_MS = 60_000

export interface CardBrowserCheck {
  ok: boolean
  at: string
  url: string
  final_url: string | null
  title: string | null
  error: string | null
  ms: number
}

export interface CardBrowserStatus {
  configured: boolean
  endpoints: { review: string | null; chat: string | null }
  running: boolean | null
  running_error: string | null
  last_check: CardBrowserCheck | null
  pins: { playwright: string; playwright_mcp: string; chromium: string }
  /** Saved logins handed to the browser (obj 902618): per endpoint, cookie counts only. */
  saved_logins: { at: string; results: SavedLoginsSync[] } | null
  /** Where to fix a problem, in words a person can act on. */
  hint: string | null
}

/**
 * The page the smoke test opens. `CARD_BROWSER_SMOKE_URL` wins. Otherwise this
 * install's own app over loopback (the review endpoint forwards `localhost` to
 * the app container) when loopback is allowed, else the install's public URL.
 */
export function smokeTargetUrl(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = (env[CARD_BROWSER_SMOKE_URL_ENV] || '').trim()
  if (explicit) return explicit
  const policy = resolveBrowserPolicy(env)
  if (policy.allowLoopback) return `http://localhost:${env.PORT || '3002'}/`
  const domain = (env.OK_DOMAIN || '').trim()
  return domain && domain !== 'localhost' ? `https://${domain}/` : `http://localhost:${env.PORT || '3002'}/`
}

export function readLastCheck(): CardBrowserCheck | null {
  let raw: string | null = null
  try { raw = readSetting(getDb(), CARD_BROWSER_LAST_CHECK_KEY) } catch { return null }
  if (!raw) return null
  try {
    const v = JSON.parse(raw) as CardBrowserCheck
    return v && typeof v.ok === 'boolean' && typeof v.at === 'string' ? v : null
  } catch {
    return null
  }
}

function writeLastCheck(check: CardBrowserCheck): void {
  try {
    getDb()
      .prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(CARD_BROWSER_LAST_CHECK_KEY, JSON.stringify(check))
  } catch (err) {
    console.warn('[card-browser] could not record the smoke test result:', (err as Error).message)
  }
}

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>

/** Open a page, read its title, record the result. Never throws. */
export async function runCardBrowserSmoke(opts: { env?: NodeJS.ProcessEnv; fetchImpl?: FetchLike; timeoutMs?: number } = {}): Promise<CardBrowserCheck> {
  const env = opts.env ?? process.env
  const url = smokeTargetUrl(env)
  const endpoint = cardBrowserServiceUrl('review', env)
  const t0 = Date.now()
  let check: CardBrowserCheck
  if (!endpoint) {
    check = { ok: false, at: new Date().toISOString(), url, final_url: null, title: null, error: 'CARD_BROWSER_SERVICE_URL is not set: this install has no card-browser container wired to the app', ms: 0 }
  } else {
    try {
      const r = await remoteCardBrowserPageTitle(endpoint, url, { timeoutMs: opts.timeoutMs ?? SMOKE_TIMEOUT_MS }, opts.fetchImpl)
      const ok = r.title.trim().length > 0
      check = {
        ok,
        at: new Date().toISOString(),
        url,
        final_url: r.finalUrl,
        title: r.title || null,
        error: ok ? null : 'the page opened but had no title',
        ms: Date.now() - t0,
      }
    } catch (err) {
      check = { ok: false, at: new Date().toISOString(), url, final_url: null, title: null, error: (err as Error).message.slice(0, 500), ms: Date.now() - t0 }
    }
  }
  writeLastCheck(check)
  return check
}

export async function cardBrowserStatus(opts: { env?: NodeJS.ProcessEnv; fetchImpl?: FetchLike } = {}): Promise<CardBrowserStatus> {
  const env = opts.env ?? process.env
  const review = cardBrowserServiceUrl('review', env)
  const chat = cardBrowserServiceUrl('chat', env)
  let running: boolean | null = null
  let runningError: string | null = null
  if (review) {
    try {
      await pingCardBrowser(review, PING_TIMEOUT_MS, opts.fetchImpl)
      running = true
    } catch (err) {
      running = false
      runningError = (err as Error).message.slice(0, 300)
    }
  }
  const last = readLastCheck()
  let hint: string | null = null
  if (!review) hint = 'This install has no card-browser container wired to the app. Re-run install/update.sh on the server; it builds and starts it.'
  else if (running === false) hint = 'The card-browser container does not answer. On the server: docker logs ok-card-browser, then re-run install/update.sh.'
  else if (last && !last.ok) hint = 'The last smoke test failed. Press Check now; if it still fails, run install/verify.sh on the server.'
  return {
    configured: !!review,
    endpoints: { review, chat },
    running,
    running_error: runningError,
    last_check: last,
    pins: { playwright: PLAYWRIGHT_VERSION, playwright_mcp: PLAYWRIGHT_MCP_VERSION, chromium: CHROMIUM_VERSION },
    saved_logins: lastSavedLoginsSync(),
    hint,
  }
}

let timer: NodeJS.Timeout | null = null
let syncTimer: NodeJS.Timeout | null = null

/**
 * Host only: keep "last check" fresh, and hand the saved logins to the browser
 * at boot and every minute (a restarted browser container gets them back within
 * a minute). A no-op when no card-browser container is configured.
 */
export function startCardBrowserHealthTimer(env: NodeJS.ProcessEnv = process.env): void {
  if (timer || !cardBrowserServiceUrl('review', env)) return
  const sync = () => { void syncSavedLogins({ env }).then((rs) => {
    for (const r of rs) {
      if (r.result === 'pushed') console.log(`[card-browser] saved logins pushed to the ${r.endpoint} browser (${r.cookies ?? 0} cookie(s))`)
    }
  }).catch(() => { /* recorded in lastSavedLoginsSync */ }) }
  sync()
  syncTimer = setInterval(sync, SAVED_LOGINS_SYNC_MS)
  syncTimer.unref()
  const tick = () => { void runCardBrowserSmoke({ env }).then((c) => {
    if (!c.ok) console.warn(`[card-browser] smoke test FAILED (${c.url}): ${c.error}`)
  }) }
  setTimeout(tick, FIRST_RUN_MS).unref()
  timer = setInterval(tick, TIMER_MS)
  timer.unref()
}
