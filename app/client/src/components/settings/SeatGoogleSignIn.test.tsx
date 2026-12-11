// @vitest-environment jsdom
//
// Google AI (Antigravity) seats, obj 901948: the Settings → Seats group, the
// paste-the-code sign-in, and the picker helpers that keep Gemini 4 Neon a
// card-only model. Fake data only.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { flushSync } from 'react-dom'
import { createRoot, type Root } from 'react-dom/client'
import type { ModelRow } from '@operationkit/shared'
import { SettingsSeats, modelsNote, type SeatSummary } from './SettingsSeats'
import { SeatDeviceLogin } from './SeatDeviceLogin'
import { modelOptionGroups, providerForModel } from '../../lib/model-options'

async function flush() {
  for (let i = 0; i < 6; i++) {
    await Promise.resolve()
    await new Promise(r => setTimeout(r, 0))
    flushSync(() => {})
    await Promise.resolve()
  }
}

const { store, apiMock, ApiErrorMock } = vi.hoisted(() => {
  class ApiErrorMock extends Error {
    constructor(public status: number, public body: unknown, message: string) {
      super(message)
    }
  }
  const store = { seats: [] as unknown[] }
  const apiMock = {
    get: vi.fn((url: string) => {
      if (url === '/admin/seats') return Promise.resolve({ seats: structuredClone(store.seats), kinds: ['claude', 'codex', 'grok', 'antigravity'], provisioning: null })
      if (url.startsWith('/admin/seats/failover/')) return Promise.resolve({ workspace: 'main', enabled: false, order: ['claude', 'codex', 'grok'] })
      if (url === '/secrets?scopeType=global') return Promise.resolve([])
      if (url === '/models/all') return Promise.resolve({ models: [] })
      return Promise.resolve(null)
    }),
    post: vi.fn(),
    put: vi.fn(),
    patch: vi.fn(),
    del: vi.fn(),
  }
  return { store, apiMock, ApiErrorMock }
})

vi.mock('../../lib/api', () => ({ api: apiMock, ApiError: ApiErrorMock }))
vi.mock('../../hooks/useWorkspaces', () => ({
  useWorkspaces: () => ({ slugs: ['main'], labelOf: (s: string) => s.toUpperCase() }),
}))
vi.mock('../../components/ui', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('../../components/ui')
  return { ...actual, useConfirm: () => ({ confirm: vi.fn(async () => true), confirmDialog: null }) }
})

const setValue = (el: HTMLInputElement, v: string) => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, v)
  el.dispatchEvent(new Event('input', { bubbles: true }))
}

const GOOGLE_URL = 'https://accounts.google.com/o/oauth2/auth?client_id=x.apps.googleusercontent.com&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&state=s1'

function googleSeat(over: Partial<SeatSummary> = {}): SeatSummary {
  return {
    id: 's9', label: 'Operator Ultra', kind: 'antigravity', priority: 1, enabled: true, health: 'healthy', available: true,
    cooldownUntil: null, consecutiveFailures: 0,
    credential: { kind: 'cli_login', last4: null, addedAt: null, expiresAt: null, expiry: null },
    sessions: { active: 0, today: 0 }, usageToday: { tokens: 0, cost: 0 },
    ...over,
  }
}

let root: Root
let container: HTMLDivElement
beforeEach(() => {
  for (const fn of [apiMock.post, apiMock.put, apiMock.patch, apiMock.del]) fn.mockReset()
  store.seats = []
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})
afterEach(() => {
  flushSync(() => root.unmount())
  container.remove()
})

describe('Settings → Seats: Google AI group', () => {
  it('lists a Google AI section that says Neon stays hidden until a seat is signed in', async () => {
    flushSync(() => root.render(<SettingsSeats />))
    await flush()
    const section = container.querySelector('section[aria-labelledby="seats-antigravity"]') as HTMLElement
    expect(section).toBeTruthy()
    expect(section.textContent).toContain('Google AI')
    expect(section.textContent).toContain('Gemini 4 Neon stays hidden until one is signed in')
  })

  it('Add Google AI seat creates an antigravity seat with no token and starts the code sign-in', async () => {
    apiMock.post.mockImplementation((url: string) => {
      if (url === '/admin/seats') return Promise.resolve({ ok: true, seat: googleSeat({ credential: { kind: 'cli_login', last4: null, addedAt: null, expiresAt: null, expiry: null, usable: false } as SeatSummary['credential'] }) })
      if (url.endsWith('/login/start')) return Promise.resolve({ ok: true, flow: 'code', url: GOOGLE_URL })
      return Promise.resolve({ ok: true, pending: true })
    })
    flushSync(() => root.render(<SettingsSeats />))
    await flush()
    const section = container.querySelector('section[aria-labelledby="seats-antigravity"]') as HTMLElement
    const add = Array.from(section.querySelectorAll('button')).find(b => b.textContent?.includes('Add Google AI seat')) as HTMLButtonElement
    add.click()
    await flush()
    const addCall = apiMock.post.mock.calls.find(c => c[0] === '/admin/seats')!
    expect(addCall[1]).toMatchObject({ kind: 'antigravity' })
    expect(addCall[1]).not.toHaveProperty('credential')
    expect(apiMock.post).toHaveBeenCalledWith('/admin/seats/s9/login/start', undefined, { timeoutMs: 60_000 })
    expect(section.textContent).toContain('Google then shows a code')
    expect((section.querySelector('a') as HTMLAnchorElement).href).toBe(GOOGLE_URL)
  })
})

describe('SeatDeviceLogin: code flow', () => {
  it('sends the pasted code to /login/code and reports the Neon models on success', async () => {
    const onSuccess = vi.fn()
    apiMock.post.mockImplementation((url: string) => {
      if (url.endsWith('/login/start')) return Promise.resolve({ ok: true, flow: 'code', url: GOOGLE_URL })
      if (url.endsWith('/login/code')) return Promise.resolve({ ok: true, success: true, seat: googleSeat(), models: { listed: ['gemini-4-neon-high'], added: [], disabled: [] } })
      return Promise.resolve({ ok: true, pending: true })
    })
    flushSync(() => root.render(<SeatDeviceLogin seatId="s9" engine="Google AI" onSuccess={onSuccess} onCancel={() => {}} />))
    await flush()
    const input = container.querySelector('[data-testid="seat-auth-code"]') as HTMLInputElement
    expect(input.type).toBe('password')
    // No device user code is shown for Google.
    expect(container.querySelector('[data-testid="seat-user-code"]')).toBeNull()
    setValue(input, '4/0AanFakeCode')
    await flush()
    ;(Array.from(container.querySelectorAll('button')).find(b => b.textContent === 'Finish sign-in') as HTMLButtonElement).click()
    await flush()
    expect(apiMock.post).toHaveBeenCalledWith('/admin/seats/s9/login/code', { code: '4/0AanFakeCode' }, { timeoutMs: 60_000 })
    expect(onSuccess).toHaveBeenCalledWith(expect.objectContaining({ id: 's9' }), { listed: ['gemini-4-neon-high'], added: [], disabled: [] })
  })

  it('shows Google rejecting the code and clears the field', async () => {
    apiMock.post.mockImplementation((url: string) => {
      if (url.endsWith('/login/start')) return Promise.resolve({ ok: true, flow: 'code', url: GOOGLE_URL })
      if (url.endsWith('/login/code')) return Promise.resolve({ ok: false, error: 'Google did not accept that code: invalid_grant. Start the sign-in again.' })
      return Promise.resolve({ ok: true, pending: true })
    })
    flushSync(() => root.render(<SeatDeviceLogin seatId="s9" engine="Google AI" onSuccess={vi.fn()} onCancel={() => {}} />))
    await flush()
    const input = container.querySelector('[data-testid="seat-auth-code"]') as HTMLInputElement
    setValue(input, 'bad')
    await flush()
    ;(Array.from(container.querySelectorAll('button')).find(b => b.textContent === 'Finish sign-in') as HTMLButtonElement).click()
    await flush()
    expect(container.textContent).toContain('invalid_grant')
    expect((container.querySelector('[data-testid="seat-auth-code"]') as HTMLInputElement).value).toBe('')
  })
})

describe('picker helpers', () => {
  const row = (id: string, engine: ModelRow['engine']): ModelRow => ({ id, label: id, engine, enabled: true, is_default: false, is_planner: false, sort_order: 1 })

  it('Neon gets its own Google group, after the other providers', () => {
    const groups = modelOptionGroups([row('gemini-4-neon-high', 'antigravity'), row('claude-opus-5-5', 'claude')])
    expect(groups.map(g => g.engine)).toEqual(['claude', 'antigravity'])
    expect(groups[1].label).toContain('Google')
  })

  it('picking Neon for a bot switches its chat provider to gemini (obj 902680)', () => {
    expect(providerForModel('antigravity', 'claude')).toBe('gemini')
    expect(providerForModel('antigravity', 'xai')).toBe('gemini')
    expect(providerForModel('antigravity', 'gemini')).toBeNull()
    expect(providerForModel('grok', 'claude')).toBe('xai')
  })

  it('the sign-in notice says whether Neon reached the picker', () => {
    expect(modelsNote({ listed: ['gemini-4-neon-high', 'gemini-4-neon-xhigh'] })).toContain('Gemini 4 Neon is now in the model picker')
    expect(modelsNote({ listed: ['gemini-3.8-flash-high'] })).toContain('no Gemini 4 Neon')
    expect(modelsNote({ listed: [], error: 'x' })).toContain('use Test to try again')
    expect(modelsNote(undefined)).toBe('')
  })
})
