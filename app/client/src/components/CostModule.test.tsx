/**
 * obj 902560: the System page's Estimated cost card showed "Something went
 * wrong. Try again" while the tiles above it loaded. The route itself answers
 * 200; the card fetched ONCE, so a single failed request (a deploy's backend
 * restart, a proxy 502) stayed on screen for good, and the message hid the
 * status. These tests pin the recovery.
 */
// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'

const getMock = vi.fn()
vi.mock('../lib/api', async () => {
  const actual = await vi.importActual<typeof import('../lib/api')>('../lib/api')
  return { ...actual, api: { get: (...a: unknown[]) => getMock(...a) } }
})

import { ApiError } from '../lib/api'
import { CostModule, COST_RETRY_DELAYS_MS, COST_REFRESH_MS } from './CostModule'

// Shaped like the live answer for Eastern 2026-12-07 (the day Operator reported it).
const TODAY_RESP = {
  start: '2026-12-07',
  end: '2026-12-07',
  tz: 'America/New_York',
  today: '2026-12-07',
  totals: { cost_usd: 106.1441, tokens: 284_328_269, sessions: 34 },
  all_time_usd: 41234.5,
  by_account: [
    { account_id: 'a', cost_usd: 60.12, tokens: 150_000_000, sessions: 20 },
    { account_id: 'unknown', cost_usd: 46.02, tokens: 134_328_269, sessions: 14 },
  ],
}

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let root: Root
let host: HTMLDivElement

function render(node: React.ReactElement) {
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  act(() => { root.render(node) })
}

async function flush() {
  await act(async () => { for (let i = 0; i < 5; i++) await Promise.resolve() })
}

const text = () => host.textContent ?? ''
const has = (t: string | RegExp) => (typeof t === 'string' ? text().includes(t) : t.test(text()))
function button(name: string): HTMLButtonElement {
  const b = Array.from(host.querySelectorAll('button')).find(x => x.textContent?.trim() === name)
  if (!b) throw new Error(`no button ${name}`)
  return b
}

beforeEach(() => {
  vi.useFakeTimers()
  getMock.mockReset()
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
  vi.useRealTimers()
})

describe('CostModule (System → Estimated cost)', () => {
  it('renders the formatted cost for a successful range answer, not the error', async () => {
    getMock.mockResolvedValue(TODAY_RESP)
    render(<CostModule />)
    await flush()
    expect(getMock).toHaveBeenCalledWith(expect.stringMatching(/^\/costs\/range\?tz=.+&start=\d{4}-\d{2}-\d{2}&end=\d{4}-\d{2}-\d{2}$/))
    expect(has('$106.14')).toBe(true)
    expect(has(/284\.3M tokens · 34 sessions/)).toBe(true)
    expect(has('Untracked')).toBe(true)
        expect(has(/Something went wrong/)).toBe(false)
  })

  it('recovers on its own when the first request hits a restart (502), instead of sticking on the error', async () => {
    getMock
      .mockRejectedValueOnce(new ApiError(502, null, 'Request failed: 502'))
      .mockResolvedValue(TODAY_RESP)
    render(<CostModule />)
    await flush()
    // Still retrying: no error shown yet.
    expect(has(/Something went wrong/)).toBe(false)
    await act(async () => { vi.advanceTimersByTime(COST_RETRY_DELAYS_MS[0]) })
    await flush()
    expect(getMock).toHaveBeenCalledTimes(2)
    expect(has('$106.14')).toBe(true)
    expect(has(/Something went wrong/)).toBe(false)
  })

  it('also retries a network failure ("Failed to fetch")', async () => {
    getMock.mockRejectedValueOnce(new TypeError('Failed to fetch')).mockResolvedValue(TODAY_RESP)
    render(<CostModule />)
    await flush()
    await act(async () => { vi.advanceTimersByTime(COST_RETRY_DELAYS_MS[0]) })
    await flush()
    expect(has('$106.14')).toBe(true)
  })

  it('after the retries run out, shows a clear status sentence and a working Try again', async () => {
    getMock.mockRejectedValue(new ApiError(500, null, 'Request failed: 500'))
    render(<CostModule />)
    await flush()
    for (const ms of COST_RETRY_DELAYS_MS) {
      await act(async () => { vi.advanceTimersByTime(ms) })
      await flush()
    }
    expect(getMock).toHaveBeenCalledTimes(COST_RETRY_DELAYS_MS.length + 1)
    // The status is no longer hidden behind the vaguest sentence.
    expect(has('Something went wrong on our side. Try again in a moment.')).toBe(true)
    // A failed load never claims there was no spend.
    expect(has('No spend recorded')).toBe(false)

    getMock.mockReset()
    getMock.mockResolvedValue(TODAY_RESP)
    act(() => { button('Try again').click() })
    await flush()
    expect(has('$106.14')).toBe(true)
    expect(has(/on our side/)).toBe(false)
  })

  it('does not retry a refusal (403): it says so at once', async () => {
    getMock.mockRejectedValue(new ApiError(403, { error: 'Admin access required' }, 'Admin access required'))
    render(<CostModule />)
    await flush()
    expect(getMock).toHaveBeenCalledTimes(1)
    expect(has('You do not have access to this.')).toBe(true)
  })

  it('refreshes every minute and keeps the last numbers when a refresh fails', async () => {
    getMock.mockResolvedValueOnce(TODAY_RESP)
    render(<CostModule />)
    await flush()
    expect(has('$106.14')).toBe(true)

    getMock.mockRejectedValue(new ApiError(503, null, 'Request failed: 503'))
    await act(async () => { vi.advanceTimersByTime(COST_REFRESH_MS) })
    await flush()
    for (const ms of COST_RETRY_DELAYS_MS) {
      await act(async () => { vi.advanceTimersByTime(ms) })
      await flush()
    }
    expect(has('$106.14')).toBe(true)
    expect(has(/Showing the last numbers loaded/)).toBe(true)
  })
})
