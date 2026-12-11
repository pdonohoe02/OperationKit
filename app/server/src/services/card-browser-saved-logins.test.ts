// obj 902618 — saved browser logins live in the APP's data folder and are
// handed to the secret-free card-browser container (which has no volume).
import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  SAVED_LOGINS_EMPTY,
  readSavedLogins,
  savedLoginsControlUrl,
  savedLoginsDir,
  syncSavedLogins,
} from './card-browser-saved-logins.js'

const tmpEnv = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-saved-'))
  return {
    dir,
    env: {
      DB_PATH: path.join(dir, 'command-center.db'),
      CARD_BROWSER_SERVICE_URL: 'http://card-browser:8931/mcp',
    } as NodeJS.ProcessEnv,
  }
}

const COOKIE = JSON.stringify({ cookies: [{ name: 'sid', value: 'v', domain: 'a.example', path: '/' }], origins: [] })

describe('where the saved logins live', () => {
  it('next to the database (the app data volume), or CARD_BROWSER_SAVED_LOGINS_DIR', () => {
    expect(savedLoginsDir({ DB_PATH: '/app/data/command-center.db' } as NodeJS.ProcessEnv)).toBe('/app/data/card-browser')
    expect(savedLoginsDir({ CARD_BROWSER_SAVED_LOGINS_DIR: '/x/y' } as NodeJS.ProcessEnv)).toBe('/x/y')
  })

  it('the control URL is the review browser host on port 8939, and none without a browser container', () => {
    expect(savedLoginsControlUrl({ CARD_BROWSER_SERVICE_URL: 'http://card-browser:8931/mcp' } as NodeJS.ProcessEnv)).toBe('http://card-browser:8939')
    expect(savedLoginsControlUrl({} as NodeJS.ProcessEnv)).toBeNull()
  })
})

describe('readSavedLogins', () => {
  it('creates an empty file once, owner-only, and NEVER overwrites an existing one', () => {
    const { env } = tmpEnv()
    const first = readSavedLogins('review', env)
    expect(first.created).toBe(true)
    expect(first.text).toBe(SAVED_LOGINS_EMPTY)
    expect(fs.statSync(first.path).mode & 0o777).toBe(0o600)
    fs.writeFileSync(first.path, COOKIE)
    const again = readSavedLogins('review', env)
    expect(again.created).toBe(false)
    expect(again.text).toBe(COOKIE)
  })

  it('a broken file is left alone and not used', () => {
    const { env } = tmpEnv()
    const f = readSavedLogins('chat', env)
    fs.writeFileSync(f.path, 'not json')
    const r = readSavedLogins('chat', env)
    expect(r.text).toBeNull()
    expect(r.warning).toBeTruthy()
    expect(fs.readFileSync(f.path, 'utf8')).toBe('not json')
  })
})

describe('syncSavedLogins', () => {
  it('pushes a file the browser did not start from, and leaves an in-sync one alone', async () => {
    const { env } = tmpEnv()
    fs.mkdirSync(path.join(savedLoginsDir(env), 'review'), { recursive: true })
    fs.writeFileSync(path.join(savedLoginsDir(env), 'review', 'storage-state.json'), COOKIE)
    const chat = readSavedLogins('chat', env)
    const crypto = await import('node:crypto')
    const chatSha = crypto.createHash('sha256').update(chat.text!, 'utf8').digest('hex')
    const calls: Array<{ url: string; method: string; body?: string }> = []
    const fetchImpl = async (url: string, init?: RequestInit) => {
      calls.push({ url, method: init?.method ?? 'GET', body: init?.body as string | undefined })
      if (!init?.method) {
        return new Response(JSON.stringify({ endpoints: { review: { sha256: 'old', from_app: false }, chat: { sha256: chatSha, from_app: true } } }))
      }
      return new Response('{"ok":true}')
    }
    const rs = await syncSavedLogins({ env, fetchImpl })
    expect(rs.map((r) => [r.endpoint, r.result, r.cookies])).toEqual([['review', 'pushed', 1], ['chat', 'in_sync', 0]])
    expect(calls.filter((c) => c.method === 'PUT')).toEqual([{ url: 'http://card-browser:8939/saved-logins/review', method: 'PUT', body: COOKIE }])
    // never a cookie value in the result
    expect(JSON.stringify(rs)).not.toContain('"v"')
  })

  it('a browser that does not answer is an error per endpoint, never a throw', async () => {
    const { env } = tmpEnv()
    const rs = await syncSavedLogins({ env, fetchImpl: async () => { throw new Error('ECONNREFUSED') } })
    expect(rs.map((r) => r.result)).toEqual(['error', 'error'])
  })

  it('no browser container configured = skipped, nothing sent', async () => {
    const { dir } = tmpEnv()
    let called = false
    const rs = await syncSavedLogins({ env: { DB_PATH: path.join(dir, 'db') } as NodeJS.ProcessEnv, fetchImpl: async () => { called = true; return new Response('{}') } })
    expect(called).toBe(false)
    expect(rs.map((r) => r.result)).toEqual(['skipped', 'skipped'])
  })
})
