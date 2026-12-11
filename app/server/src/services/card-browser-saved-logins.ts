/**
 * Saved browser logins for the card browser (obj 902618).
 *
 * The card-browser container has NO volume (obj 901742: no data dir, nothing
 * that outlives it), so it cannot keep a login across a restart by itself. The
 * logins live HERE, in the app's data volume:
 *
 *   <data dir>/card-browser/review/storage-state.json   reviewer / design arena
 *   <data dir>/card-browser/chat/storage-state.json     chat bots
 *
 * Each is a Playwright storage state (cookies + local storage) that every
 * isolated browser session of that endpoint starts from. The data volume is
 * kept by restarts, reboots, rebuilds and install/update.sh, and it is in the
 * nightly backup, so a saved login survives all of them.
 *
 * `syncSavedLogins()` hands them to the container over the internal network
 * (control port 8939, `card-browser-server.ts`): it asks what each endpoint
 * started from (a hash only) and pushes the file when it differs, e.g. right
 * after the browser container restarted. It runs at boot and every minute on
 * the host (`startCardBrowserHealthTimer`).
 *
 * Files are created EMPTY when missing and NEVER overwritten here. A file that
 * is not a storage state (or not a regular file) is left alone and not pushed.
 */
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { cardBrowserServiceUrl } from '../lib/card-browser-service.js'

export const SAVED_LOGINS_ENDPOINTS = ['review', 'chat'] as const
export type SavedLoginsEndpoint = (typeof SAVED_LOGINS_ENDPOINTS)[number]
export const SAVED_LOGINS_EMPTY = '{"cookies":[],"origins":[]}\n'
const MAX_BYTES = 1024 * 1024
const CONTROL_PORT = 8939
const TIMEOUT_MS = 5_000

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>

/** `CARD_BROWSER_SAVED_LOGINS_DIR`, else `<DB_PATH's folder>/card-browser`. */
export function savedLoginsDir(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = (env.CARD_BROWSER_SAVED_LOGINS_DIR || '').trim()
  if (explicit) return path.resolve(explicit)
  const dataDir = env.DB_PATH ? path.dirname(path.resolve(env.DB_PATH)) : path.resolve('data')
  return path.join(dataDir, 'card-browser')
}

/**
 * The control URL: the review endpoint's host on port 8939. Deliberately not
 * configurable on its own, so the logins only ever go to the same container
 * the app already uses as its browser.
 */
export function savedLoginsControlUrl(env: NodeJS.ProcessEnv = process.env): string | null {
  const review = cardBrowserServiceUrl('review', env)
  if (!review) return null
  try {
    const u = new URL(review)
    return `${u.protocol}//${u.hostname}:${CONTROL_PORT}`
  } catch {
    return null
  }
}

export interface SavedLoginsFile { path: string; text: string | null; sha256: string | null; created: boolean; warning: string | null }

/** Read (or create empty) one endpoint's file. Never overwrites, never throws. */
export function readSavedLogins(name: SavedLoginsEndpoint, env: NodeJS.ProcessEnv = process.env): SavedLoginsFile {
  const dir = path.join(savedLoginsDir(env), name)
  const file = path.join(dir, 'storage-state.json')
  let created = false
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    try {
      fs.writeFileSync(file, SAVED_LOGINS_EMPTY, { flag: 'wx', mode: 0o600 })
      created = true
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
    }
    const st = fs.lstatSync(file)
    if (!st.isFile()) return { path: file, text: null, sha256: null, created, warning: `${file} is not a regular file; not used` }
    if (st.size > MAX_BYTES) return { path: file, text: null, sha256: null, created, warning: `${file} is larger than 1 MB; not used` }
    const text = fs.readFileSync(file, 'utf8')
    const v = JSON.parse(text) as { cookies?: unknown; origins?: unknown }
    if (!v || !Array.isArray(v.cookies) || !Array.isArray(v.origins)) {
      return { path: file, text: null, sha256: null, created, warning: `${file} is not a Playwright storage state ({cookies:[], origins:[]}); left untouched, not used` }
    }
    return { path: file, text, sha256: crypto.createHash('sha256').update(text, 'utf8').digest('hex'), created, warning: null }
  } catch (err) {
    return { path: file, text: null, sha256: null, created, warning: `saved logins at ${file} unusable: ${(err as Error).message.slice(0, 200)}` }
  }
}

export interface SavedLoginsSync {
  endpoint: SavedLoginsEndpoint
  /** in_sync = the browser already started from this file; pushed = sent now. */
  result: 'in_sync' | 'pushed' | 'skipped' | 'error'
  /** Cookies in the app's file (a count, never a value). */
  cookies: number | null
  detail: string | null
}

let lastSync: { at: string; results: SavedLoginsSync[] } | null = null
export function lastSavedLoginsSync(): { at: string; results: SavedLoginsSync[] } | null { return lastSync }

async function call(fetchImpl: FetchLike, url: string, init: RequestInit = {}): Promise<Response> {
  const ctl = new AbortController()
  const t = setTimeout(() => ctl.abort(), TIMEOUT_MS)
  try {
    return await fetchImpl(url, { ...init, signal: ctl.signal })
  } finally {
    clearTimeout(t)
  }
}

/** Push each endpoint's saved logins to the card browser when it started from something else. */
export async function syncSavedLogins(opts: { env?: NodeJS.ProcessEnv; fetchImpl?: FetchLike } = {}): Promise<SavedLoginsSync[]> {
  const env = opts.env ?? process.env
  const fetchImpl = opts.fetchImpl ?? fetch
  const base = savedLoginsControlUrl(env)
  const results: SavedLoginsSync[] = []
  let remote: Record<string, { sha256?: string; from_app?: boolean }> = {}
  let remoteError: string | null = null
  if (base) {
    try {
      const r = await call(fetchImpl, `${base}/saved-logins`)
      if (!r.ok) throw new Error(`HTTP ${r.status}`)
      remote = ((await r.json()) as { endpoints?: typeof remote }).endpoints ?? {}
    } catch (err) {
      remoteError = (err as Error).message.slice(0, 200)
    }
  }
  for (const endpoint of SAVED_LOGINS_ENDPOINTS) {
    const f = readSavedLogins(endpoint, env)
    const cookies = f.text ? (JSON.parse(f.text) as { cookies: unknown[] }).cookies.length : null
    if (!f.text || !f.sha256) { results.push({ endpoint, result: 'skipped', cookies, detail: f.warning }); continue }
    if (!base) { results.push({ endpoint, result: 'skipped', cookies, detail: 'no card-browser container configured' }); continue }
    if (remoteError) { results.push({ endpoint, result: 'error', cookies, detail: remoteError }); continue }
    const r = remote[endpoint]
    if (!r) { results.push({ endpoint, result: 'skipped', cookies, detail: 'the card browser does not serve this endpoint' }); continue }
    if (r.sha256 === f.sha256 && r.from_app) { results.push({ endpoint, result: 'in_sync', cookies, detail: null }); continue }
    try {
      const put = await call(fetchImpl, `${base}/saved-logins/${endpoint}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: f.text })
      if (!put.ok) throw new Error(`HTTP ${put.status}`)
      results.push({ endpoint, result: 'pushed', cookies, detail: null })
    } catch (err) {
      results.push({ endpoint, result: 'error', cookies, detail: (err as Error).message.slice(0, 200) })
    }
  }
  lastSync = { at: new Date().toISOString(), results }
  return results
}
