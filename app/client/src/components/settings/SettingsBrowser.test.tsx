// @vitest-environment jsdom
/**
 * Settings → Browser (obj 902618): running / not running, the last smoke test
 * (time, page, title or error), and "Check now".
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react'
import { SettingsBrowser, savedLoginsText, type CardBrowserStatusView } from './SettingsBrowser'

let status: CardBrowserStatusView
let checkReply: { status: number; body: unknown }
let calls: string[]
let host: HTMLElement
let root: Root

const pins = { playwright: '1.65.0', playwright_mcp: '0.0.85', chromium: '158.0.8127.18' }
const passed = { ok: true, at: '2026-12-08T10:00:00.000Z', url: 'http://localhost:3002/', final_url: 'http://localhost:3002/', title: 'Acme Ops', error: null, ms: 1234 }

beforeEach(() => {
  calls = []
  status = { configured: true, endpoints: { review: 'http://card-browser:8931/mcp', chat: 'http://card-browser:8932/mcp' }, running: true, running_error: null, last_check: null, pins, hint: null }
  checkReply = { status: 200, body: { check: passed, status: { ...status, last_check: passed } } }
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    calls.push(`${init?.method ?? 'GET'} ${url}`)
    if (url === '/api/admin/card-browser/check') return new Response(JSON.stringify(checkReply.body), { status: checkReply.status, headers: { 'Content-Type': 'application/json' } })
    return new Response(JSON.stringify(status), { status: 200, headers: { 'Content-Type': 'application/json' } })
  }))
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
  vi.unstubAllGlobals()
})

async function settle() {
  for (let i = 0; i < 8; i++) await act(async () => { await new Promise(r => setTimeout(r, 0)) })
}
const q = (id: string) => host.querySelector(`[data-testid="${id}"]`)
const checkButton = () => Array.from(host.querySelectorAll('button')).find(b => b.textContent?.includes('Check now'))!

describe('Settings → Browser', () => {
  it('shows Running and "Not checked yet", then Check now shows the page and its title', async () => {
    act(() => root.render(<SettingsBrowser />))
    await settle()
    expect(q('card-browser-state')!.textContent).toBe('Running')
    expect(q('card-browser-last-check')!.textContent).toContain('Not checked yet')
    await act(async () => { checkButton().click() })
    await settle()
    expect(calls).toContain('POST /api/admin/card-browser/check')
    const last = q('card-browser-last-check')!.textContent!
    expect(last).toContain('Passed')
    expect(last).toContain('http://localhost:3002/')
    expect(last).toContain('Acme Ops')
  })

  it('a failed check shows Failed with the reason, from the 502 body', async () => {
    const failed = { ...passed, ok: false, title: null, error: 'the card browser did not answer in time' }
    checkReply = { status: 502, body: { check: failed, status: { ...status, running: false, last_check: failed, hint: 'The card-browser container does not answer.' } } }
    act(() => root.render(<SettingsBrowser />))
    await settle()
    await act(async () => { checkButton().click() })
    await settle()
    expect(q('card-browser-state')!.textContent).toBe('Not running')
    expect(q('card-browser-last-check')!.textContent).toContain('Failed')
    expect(q('card-browser-last-check')!.textContent).toContain('did not answer in time')
    expect(host.textContent).toContain('The card-browser container does not answer.')
  })

  it('not set up: says so and Check now is disabled', async () => {
    status = { ...status, configured: false, running: null, endpoints: { review: null, chat: null }, hint: 'This install has no card-browser container wired to the app.' }
    act(() => root.render(<SettingsBrowser />))
    await settle()
    expect(q('card-browser-state')!.textContent).toBe('Not set up')
    expect(checkButton().disabled).toBe(true)
  })
})

describe('Saved logins row (obj 902618)', () => {
  it('cookie counts per endpoint, never a value', () => {
    expect(savedLoginsText(null)).toBe('Not handed to the browser yet')
    expect(savedLoginsText({ at: 'x', results: [
      { endpoint: 'review', result: 'in_sync', cookies: 1, detail: null },
      { endpoint: 'chat', result: 'error', cookies: 0, detail: 'ECONNREFUSED' },
    ] })).toBe('AI reviews: 1 cookie · chat bots: browser did not answer')
  })

  it('is shown on the page', async () => {
    status = { ...status, saved_logins: { at: 'x', results: [{ endpoint: 'chat', result: 'pushed', cookies: 3, detail: null }] } }
    act(() => root.render(<SettingsBrowser />))
    await settle()
    expect(q('card-browser-saved-logins')!.textContent).toBe('chat bots: 3 cookies')
  })
})
