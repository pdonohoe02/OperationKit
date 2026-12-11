/**
 * obj 902604 (client issue #7) — where phone alerts get their Telegram login.
 * Order: env / Settings → Secrets, then OK_TELEGRAM_ENV_FILE, then the legacy file
 * only if it exists. Temp files and injected env only; fetch is mocked, so no
 * Telegram message leaves the test, and no log line may carry the token.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import {
  envFileValue,
  resolveTelegramCreds,
  scrubSecret,
  telegramStatus,
  type TelegramResolveDeps,
} from './telegram-config.js'

const TOKEN_ENV = '111111:env-token-AAAA'
const TOKEN_SECRET = '222222:secret-token-BBBB'
const TOKEN_FILE = '333333:file-token-CCCC'
const TOKEN_LEGACY = '444444:legacy-token-DDDD'

let dir: string
let envFile: string
let legacyFile: string
const missing = () => path.join(dir, 'does-not-exist.env')

beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-telegram-test-'))
  envFile = path.join(dir, 'telegram.env')
  legacyFile = path.join(dir, 'legacy.env')
  fs.writeFileSync(envFile, `# alerts\nexport TELEGRAM_BOT_TOKEN="${TOKEN_FILE}"\nTELEGRAM_CHAT_ID=-100200300\n`)
  fs.writeFileSync(legacyFile, `TELEGRAM_BOT_TOKEN=${TOKEN_LEGACY}\nTELEGRAM_USER_ID=42\n`)
})
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }))

function deps(over: Partial<TelegramResolveDeps> & { secrets?: Record<string, string> } = {}): TelegramResolveDeps {
  const secrets = over.secrets ?? {}
  return {
    env: over.env ?? {},
    readSecret: n => secrets[n] ?? null,
    hasSecret: n => n in secrets,
    legacyPath: over.legacyPath ?? missing(),
    ...(over.readFile ? { readFile: over.readFile } : {}),
  }
}

describe('credential order', () => {
  it('1. the environment wins over everything else', () => {
    const d = deps({
      env: { TELEGRAM_BOT_TOKEN: TOKEN_ENV, TELEGRAM_USER_ID: '7', OK_TELEGRAM_ENV_FILE: envFile },
      secrets: { TELEGRAM_BOT_TOKEN: TOKEN_SECRET, TELEGRAM_USER_ID: '8' },
      legacyPath: legacyFile,
    })
    expect(resolveTelegramCreds(d)).toEqual({ token: TOKEN_ENV, chatId: '7', source: 'env' })
    expect(telegramStatus(d)).toMatchObject({ configured: true, source: 'env', chat_id_name: 'TELEGRAM_USER_ID', problems: [] })
  })

  it('TELEGRAM_CHAT_ID works in place of TELEGRAM_USER_ID', () => {
    expect(resolveTelegramCreds(deps({ env: { TELEGRAM_BOT_TOKEN: TOKEN_ENV, TELEGRAM_CHAT_ID: '-99' } }))).toEqual({
      token: TOKEN_ENV, chatId: '-99', source: 'env',
    })
  })

  it('2. Settings → Secrets (global) when the environment has none', () => {
    const d = deps({ env: { OK_TELEGRAM_ENV_FILE: envFile }, secrets: { TELEGRAM_BOT_TOKEN: TOKEN_SECRET, TELEGRAM_USER_ID: '8' }, legacyPath: legacyFile })
    expect(resolveTelegramCreds(d)).toEqual({ token: TOKEN_SECRET, chatId: '8', source: 'secrets' })
    expect(telegramStatus(d)).toMatchObject({ configured: true, source: 'secrets', source_label: 'Settings → Secrets (TELEGRAM_BOT_TOKEN)' })
  })

  it('status never decrypts a secret (presence only)', () => {
    const readSecret = vi.fn(() => 'x')
    const st = telegramStatus({ env: {}, readSecret, hasSecret: () => true, legacyPath: missing() })
    expect(st.configured).toBe(true)
    expect(readSecret).not.toHaveBeenCalled()
  })

  it('3. the file named by OK_TELEGRAM_ENV_FILE', () => {
    const d = deps({ env: { OK_TELEGRAM_ENV_FILE: envFile }, legacyPath: legacyFile })
    expect(resolveTelegramCreds(d)).toEqual({ token: TOKEN_FILE, chatId: '-100200300', source: 'env_file' })
    expect(telegramStatus(d)).toMatchObject({ source: 'env_file', env_file_set: true, chat_id_name: 'TELEGRAM_CHAT_ID' })
  })

  it('4. the legacy file only when it exists', () => {
    expect(resolveTelegramCreds(deps({ legacyPath: legacyFile }))).toEqual({ token: TOKEN_LEGACY, chatId: '42', source: 'legacy_file' })
    expect(resolveTelegramCreds(deps())).toBeNull()
    expect(telegramStatus(deps())).toMatchObject({ configured: false, source: null, problems: ['No Telegram login is set up.'] })
  })

  it('a half-set tier is reported and the next tier is tried', () => {
    const d = deps({ env: { TELEGRAM_BOT_TOKEN: TOKEN_ENV }, legacyPath: legacyFile })
    // token alone in env: legacy file (both values) still wins as a whole tier
    expect(resolveTelegramCreds(d)?.source).toBe('legacy_file')
    const none = telegramStatus(deps({ env: { TELEGRAM_BOT_TOKEN: TOKEN_ENV } }))
    expect(none.configured).toBe(false)
    expect(none.problems[0]).toMatch(/TELEGRAM_USER_ID/)
  })

  it('an unreadable OK_TELEGRAM_ENV_FILE is a problem, never a crash', () => {
    const st = telegramStatus(deps({ env: { OK_TELEGRAM_ENV_FILE: missing() } }))
    expect(st.configured).toBe(false)
    expect(st.problems).toContain('OK_TELEGRAM_ENV_FILE is set but the server cannot read that file.')
  })

  it('the status view carries no token, chat id or file path', () => {
    const st = JSON.stringify([
      telegramStatus(deps({ env: { TELEGRAM_BOT_TOKEN: TOKEN_ENV, TELEGRAM_USER_ID: '7' } })),
      telegramStatus(deps({ env: { OK_TELEGRAM_ENV_FILE: envFile } })),
      telegramStatus(deps({ legacyPath: legacyFile })),
    ])
    for (const leak of [TOKEN_ENV, TOKEN_FILE, TOKEN_LEGACY, '-100200300', dir]) expect(st).not.toContain(leak)
  })
})

describe('helpers', () => {
  it('envFileValue reads KEY=value, quotes and export', () => {
    expect(envFileValue('A=1\nexport B="two"\nC = \'3\'\n', 'B')).toBe('two')
    expect(envFileValue('A=1\nC = \'3\'\n', 'C')).toBe('3')
    expect(envFileValue('XA=1', 'A')).toBeNull()
  })
  it('scrubSecret removes every copy of the token', () => {
    expect(scrubSecret(`x ${TOKEN_ENV} y ${TOKEN_ENV}`, TOKEN_ENV)).toBe('x [redacted] y [redacted]')
  })
})

describe('sendTelegram (fetch mocked, token never logged)', () => {
  const saved = { ...process.env }
  afterEach(() => {
    process.env = { ...saved }
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  async function load() {
    process.env.TELEGRAM_BOT_TOKEN = TOKEN_ENV
    process.env.TELEGRAM_USER_ID = '7'
    return import('./notifier.js')
  }

  it('posts to the Bot API with the resolved chat id', async () => {
    const { sendTelegramDetailed } = await load()
    const fetchMock = vi.fn(async () => new Response('{"ok":true}', { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    const r = await sendTelegramDetailed('hello')
    expect(r).toEqual({ ok: true, source: 'env' })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe(`https://api.telegram.org/bot${TOKEN_ENV}/sendMessage`)
    expect(JSON.parse(String(init.body))).toEqual({ chat_id: '7', text: 'hello' })
  })

  it('a failure echoing the token is scrubbed from logs and from the result', async () => {
    const { sendTelegramDetailed } = await load()
    const lines: string[] = []
    for (const m of ['log', 'warn', 'error', 'info'] as const) {
      vi.spyOn(console, m).mockImplementation((...a: unknown[]) => { lines.push(a.map(String).join(' ')) })
    }
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error(`connect failed for /bot${TOKEN_ENV}/sendMessage`) }))
    const r1 = await sendTelegramDetailed('x')
    vi.stubGlobal('fetch', vi.fn(async () => new Response(`bad token ${TOKEN_ENV}`, { status: 401 })))
    const r2 = await sendTelegramDetailed('x')
    expect(r1.ok).toBe(false)
    expect(r2.ok).toBe(false)
    expect(lines.length).toBeGreaterThan(0)
    expect(JSON.stringify([lines, r1, r2])).not.toContain(TOKEN_ENV)
  })

  it('with no login it sends nothing and says so', async () => {
    const { sendTelegram } = await import('./notifier.js')
    delete process.env.TELEGRAM_BOT_TOKEN
    delete process.env.TELEGRAM_USER_ID
    delete process.env.TELEGRAM_CHAT_ID
    delete process.env.OK_TELEGRAM_ENV_FILE
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    // The legacy file may exist on the operator host; only assert when it does not.
    const { LEGACY_TELEGRAM_ENV_PATH } = await import('./telegram-config.js')
    if (fs.existsSync(LEGACY_TELEGRAM_ENV_PATH)) return
    expect(await sendTelegram('x')).toBe(false)
    expect(fetchMock).not.toHaveBeenCalled()
  })
})
