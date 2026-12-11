/**
 * Where phone alerts (Telegram) get their login (obj 902604, client issue #7).
 *
 * Before this, sendTelegram() read TELEGRAM_BOT_TOKEN + TELEGRAM_USER_ID from ONE
 * hardcoded file on the original operator's machine, so every other install got no
 * phone alert at all. Now the credentials resolve in this order, first match wins:
 *
 *   1. `env`         TELEGRAM_BOT_TOKEN + TELEGRAM_USER_ID (or TELEGRAM_CHAT_ID) in the
 *                    server environment. Settings → Secrets (global scope) are hydrated
 *                    into the environment at boot, so a stored secret lands here.
 *   2. `secrets`     the same names in Settings → Secrets (global scope), read now, so a
 *                    secret saved after boot works without a restart.
 *   3. `env_file`    the KEY=value file named by OK_TELEGRAM_ENV_FILE.
 *   4. `legacy_file` the old assistant .env under PROJECTS_DIR, ONLY when that file
 *                    exists, so the install that always used it keeps working unchanged.
 *
 * A tier counts only when it supplies BOTH the token and the chat id; a half-set
 * tier is reported as a problem and the next tier is tried.
 *
 * Values never leave this module except to the send call: the status view carries
 * source NAMES only (env var / secret names, never a path or a value).
 */
import fs from 'fs'
import path from 'path'
import { PROJECTS_DIR } from '../config.js'

export const TELEGRAM_TOKEN_KEY = 'TELEGRAM_BOT_TOKEN'
/** Chat id names, in the order they are tried. */
export const TELEGRAM_CHAT_KEYS = ['TELEGRAM_USER_ID', 'TELEGRAM_CHAT_ID'] as const
export const TELEGRAM_ENV_FILE_VAR = 'OK_TELEGRAM_ENV_FILE'

/** The pre-902604 location. Used only if it exists on this machine. */
export const LEGACY_TELEGRAM_ENV_PATH = path.join(PROJECTS_DIR, 'example-assistant', '.env')

export type TelegramSource = 'env' | 'secrets' | 'env_file' | 'legacy_file'

export interface TelegramCreds {
  token: string
  chatId: string
  source: TelegramSource
}

export interface TelegramStatus {
  configured: boolean
  source: TelegramSource | null
  /** Human label naming WHERE the login came from, by name only. */
  source_label: string | null
  /** Which chat-id name was used (TELEGRAM_USER_ID / TELEGRAM_CHAT_ID). */
  chat_id_name: string | null
  /** Is OK_TELEGRAM_ENV_FILE set (the name only; never its value). */
  env_file_set: boolean
  /** Things a person should fix, in plain words. Empty when configured. */
  problems: string[]
}

export interface TelegramResolveDeps {
  env?: NodeJS.ProcessEnv
  /** Global Settings → Secrets value by name, or null. */
  readSecret?: (name: string) => string | null
  /** Is a global secret with this name stored (no decrypt). */
  hasSecret?: (name: string) => boolean
  readFile?: (p: string) => string | null
  legacyPath?: string
}

export const SOURCE_LABEL: Record<TelegramSource, string> = {
  env: 'Server environment (TELEGRAM_BOT_TOKEN)',
  secrets: 'Settings → Secrets (TELEGRAM_BOT_TOKEN)',
  env_file: 'File named by OK_TELEGRAM_ENV_FILE',
  legacy_file: 'Legacy assistant .env file (older installs only)',
}

function clean(v: string | null | undefined): string | null {
  if (typeof v !== 'string') return null
  const t = v.trim().replace(/^["']|["']$/g, '').trim()
  return t ? t : null
}

/** Parse one KEY=value from a .env-style text. */
export function envFileValue(content: string, key: string): string | null {
  for (const line of content.split(/\r?\n/)) {
    const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/)
    if (m && m[1] === key) return clean(m[2])
  }
  return null
}

function defaultReadFile(p: string): string | null {
  try {
    return fs.readFileSync(p, 'utf-8')
  } catch {
    return null
  }
}

async function loadStore() {
  return import('./secrets-store.js')
}
let storeMod: Awaited<ReturnType<typeof loadStore>> | null = null
void loadStore().then(m => { storeMod = m }).catch(() => { /* no store in this process */ })

function defaultReadSecret(name: string): string | null {
  try {
    return storeMod ? storeMod.getSecretValue({ scopeType: 'global' }, name, null, 'server') : null
  } catch {
    return null
  }
}

function defaultHasSecret(name: string): boolean {
  try {
    return !!storeMod?.getSecret({ scopeType: 'global' }, name)
  } catch {
    return false
  }
}

interface Pair { token: string | null; chatId: string | null; chatName: string | null }

function fromLookup(get: (k: string) => string | null): Pair {
  const token = get(TELEGRAM_TOKEN_KEY)
  for (const k of TELEGRAM_CHAT_KEYS) {
    const v = get(k)
    if (v) return { token, chatId: v, chatName: k }
  }
  return { token, chatId: null, chatName: null }
}

function half(p: Pair): boolean {
  return (!!p.token) !== (!!p.chatId)
}

interface Resolution { creds: (TelegramCreds & { chatName: string }) | null; problems: string[]; envFileSet: boolean }

function resolve(deps: TelegramResolveDeps, withValues: boolean): Resolution {
  const env = deps.env ?? process.env
  const readFile = deps.readFile ?? defaultReadFile
  const problems: string[] = []

  // 1. environment
  const fromEnv = fromLookup(k => clean(env[k]))
  if (fromEnv.token && fromEnv.chatId) {
    return { creds: { token: fromEnv.token, chatId: fromEnv.chatId, source: 'env', chatName: fromEnv.chatName! }, problems, envFileSet: !!clean(env[TELEGRAM_ENV_FILE_VAR]) }
  }

  // 2. Settings → Secrets (global). Status checks presence only (no decrypt, no audit row).
  const readSecret = deps.readSecret ?? defaultReadSecret
  const hasSecret = deps.hasSecret ?? defaultHasSecret
  const secretGet = (k: string): string | null => {
    const e = clean(env[k])
    if (e) return e
    if (withValues) return clean(readSecret(k))
    return hasSecret(k) ? 'present' : null
  }
  const fromStore = fromLookup(secretGet)
  if (fromStore.token && fromStore.chatId) {
    const source: TelegramSource = 'secrets'
    return { creds: { token: fromStore.token, chatId: fromStore.chatId, source, chatName: fromStore.chatName! }, problems, envFileSet: !!clean(env[TELEGRAM_ENV_FILE_VAR]) }
  }
  if (half(fromStore)) {
    problems.push(
      fromStore.token
        ? 'TELEGRAM_BOT_TOKEN is set but TELEGRAM_USER_ID / TELEGRAM_CHAT_ID is not.'
        : 'TELEGRAM_USER_ID / TELEGRAM_CHAT_ID is set but TELEGRAM_BOT_TOKEN is not.',
    )
  }

  // 3. OK_TELEGRAM_ENV_FILE
  const filePath = clean(env[TELEGRAM_ENV_FILE_VAR])
  if (filePath) {
    const content = readFile(filePath)
    if (content == null) {
      problems.push('OK_TELEGRAM_ENV_FILE is set but the server cannot read that file.')
    } else {
      const p = fromLookup(k => envFileValue(content, k))
      if (p.token && p.chatId) {
        return { creds: { token: p.token, chatId: p.chatId, source: 'env_file', chatName: p.chatName! }, problems: [], envFileSet: true }
      }
      problems.push('The file named by OK_TELEGRAM_ENV_FILE needs both TELEGRAM_BOT_TOKEN and TELEGRAM_USER_ID (or TELEGRAM_CHAT_ID).')
    }
  }

  // 4. legacy file, only if it exists
  const legacy = deps.legacyPath ?? LEGACY_TELEGRAM_ENV_PATH
  const legacyContent = readFile(legacy)
  if (legacyContent != null) {
    const p = fromLookup(k => envFileValue(legacyContent, k))
    if (p.token && p.chatId) {
      return { creds: { token: p.token, chatId: p.chatId, source: 'legacy_file', chatName: p.chatName! }, problems: [], envFileSet: !!filePath }
    }
  }

  return { creds: null, problems, envFileSet: !!filePath }
}

/** The credentials to send with, or null. SERVER-ONLY: never log or return the result. */
export function resolveTelegramCreds(deps: TelegramResolveDeps = {}): TelegramCreds | null {
  const r = resolve(deps, true)
  return r.creds ? { token: r.creds.token, chatId: r.creds.chatId, source: r.creds.source } : null
}

/** Names-only view for Settings → Notifications. Never decrypts a secret. */
export function telegramStatus(deps: TelegramResolveDeps = {}): TelegramStatus {
  const r = resolve(deps, false)
  return {
    configured: !!r.creds,
    source: r.creds?.source ?? null,
    source_label: r.creds ? SOURCE_LABEL[r.creds.source] : null,
    chat_id_name: r.creds?.chatName ?? null,
    env_file_set: r.envFileSet,
    problems: r.creds ? [] : r.problems.length ? r.problems : ['No Telegram login is set up.'],
  }
}

/** Replace every occurrence of a secret in a string (for log lines and errors). */
export function scrubSecret(text: string, secret: string | null | undefined): string {
  if (!secret) return text
  return text.split(secret).join('[redacted]')
}
