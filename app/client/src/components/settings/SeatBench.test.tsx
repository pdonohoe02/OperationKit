// @vitest-environment jsdom
//
// Benched Claude seat (obj 902607, client issue #15): the seat card shows why it
// is benched and until when, and an ADMIN gets "Check now" (live probe,
// POST /admin/accounts/:id/recheck) and "Clear cooldown" (confirm, then
// POST /admin/accounts/:id/clear-bench). Fake data only.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { flushSync } from 'react-dom'
import { createRoot, type Root } from 'react-dom/client'
import { SeatPool, recheckNotice, benchLine, isBenchedSeat, type SeatSummary } from './SettingsSeats'

async function flush() {
  for (let i = 0; i < 6; i++) {
    await Promise.resolve()
    await new Promise(r => setTimeout(r, 0))
    flushSync(() => {})
    await Promise.resolve()
  }
}

const RESET = '2099-01-02T15:00:00.000Z'

function seat(over: Partial<SeatSummary> = {}): SeatSummary {
  return {
    id: 'seat-1',
    label: 'Seat 1',
    kind: 'claude',
    priority: 1,
    enabled: true,
    health: 'cooling_down',
    available: false,
    cooldownUntil: RESET,
    cooldownReason: 'limit',
    consecutiveFailures: 1,
    credential: { kind: 'setup_token', last4: 'ab12', addedAt: '2026-01-02T00:00:00Z', expiresAt: null, expiry: null, usable: true },
    sessions: { active: 0, today: 3 },
    usageToday: { tokens: 1000, cost: 0 },
    ...over,
  }
}

const { store, apiMock, auth, confirmMock } = vi.hoisted(() => {
  const store = { seats: [] as unknown[] }
  const apiMock = {
    get: vi.fn((url: string) => {
      if (url === '/admin/seats') return Promise.resolve({ seats: structuredClone(store.seats) })
      return Promise.resolve(null)
    }),
    post: vi.fn(),
    put: vi.fn(),
    patch: vi.fn(),
    del: vi.fn(),
  }
  const auth = { role: 'admin' as string | null }
  const confirmMock = vi.fn(async (_opts: Record<string, unknown>) => true)
  return { store, apiMock, auth, confirmMock }
})

vi.mock('../../lib/api', () => ({ api: apiMock, ApiError: class extends Error {} }))
vi.mock('../../hooks/useWorkspaces', () => ({ useWorkspaces: () => ({ slugs: ['main'], labelOf: (s: string) => s }) }))
vi.mock('../../context/AuthContext', () => ({
  useOptionalAuthUser: () => (auth.role ? { id: 1, username: 'u', role: auth.role } : null),
}))
vi.mock('../../components/ui', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('../../components/ui')
  return { ...actual, useConfirm: () => ({ confirm: confirmMock, confirmDialog: null }) }
})

describe('benched seat: Check now / Clear cooldown', () => {
  let root: Root
  let container: HTMLDivElement

  beforeEach(() => {
    apiMock.post.mockReset()
    confirmMock.mockReset()
    confirmMock.mockResolvedValue(true)
    auth.role = 'admin'
    store.seats = [seat(), seat({ id: 'seat-2', label: 'Seat 2', health: 'healthy', available: true, cooldownUntil: null, cooldownReason: null })]
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })
  afterEach(() => {
    flushSync(() => root.unmount())
    container.remove()
  })

  async function render() {
    flushSync(() => root.render(<SeatPool />))
    await flush()
  }
  const q = (sel: string) => container.querySelector(sel) as HTMLElement | null
  const click = async (el: HTMLElement | null) => { el!.click(); await flush() }

  it('shows the bench reason and reset time, and the two buttons only on the benched seat', async () => {
    await render()
    const bench = q('[data-testid="seat-bench-seat-1"]')
    expect(bench?.textContent).toContain('usage limit')
    expect(bench?.textContent).toContain('Benched until')
    expect(q('[data-testid="seat-recheck-seat-1"]')?.textContent).toBe('Check now')
    expect(q('[data-testid="seat-clear-bench-seat-1"]')?.textContent).toBe('Clear cooldown')
    expect(q('[data-testid="seat-bench-seat-2"]')).toBeNull()
    expect(q('[data-testid="seat-recheck-seat-2"]')).toBeNull()
  })

  it('a non-admin sees the bench but no buttons', async () => {
    auth.role = 'member'
    await render()
    expect(q('[data-testid="seat-bench-seat-1"]')).not.toBeNull()
    expect(q('[data-testid="seat-recheck-seat-1"]')).toBeNull()
    expect(q('[data-testid="seat-clear-bench-seat-1"]')).toBeNull()
  })

  it('Check now calls the recheck route and shows the result', async () => {
    apiMock.post.mockResolvedValueOnce({ ok: true, stillLimited: false, cleared: true })
    await render()
    store.seats = [seat({ health: 'healthy', available: true, cooldownUntil: null, cooldownReason: null })]
    await click(q('[data-testid="seat-recheck-seat-1"]'))
    expect(apiMock.post).toHaveBeenCalledTimes(1)
    expect(apiMock.post.mock.calls[0][0]).toBe('/admin/accounts/seat-1/recheck')
    expect(container.textContent).toContain('Seat 1 passed the check and is back in rotation.')
    // The seat was re-read: the bench block is gone.
    expect(q('[data-testid="seat-bench-seat-1"]')).toBeNull()
  })

  it('Check now on a seat still at its limit says so and keeps the bench', async () => {
    apiMock.post.mockResolvedValueOnce({ ok: true, stillLimited: true, resetsAt: RESET })
    await render()
    await click(q('[data-testid="seat-recheck-seat-1"]'))
    expect(container.textContent).toContain('Seat 1 is still at its usage limit; it resets')
    expect(q('[data-testid="seat-bench-seat-1"]')).not.toBeNull()
  })

  it('Clear cooldown asks first, then calls clear-bench', async () => {
    apiMock.post.mockResolvedValueOnce({ ok: true })
    await render()
    await click(q('[data-testid="seat-clear-bench-seat-1"]'))
    expect(confirmMock).toHaveBeenCalledTimes(1)
    expect(confirmMock.mock.calls[0][0]).toMatchObject({ confirmLabel: 'Clear cooldown' })
    expect(apiMock.post).toHaveBeenCalledWith('/admin/accounts/seat-1/clear-bench')
    expect(container.textContent).toContain('Cooldown cleared. Seat 1 is back in rotation.')
  })

  it('Clear cooldown cancelled at the confirm sends nothing', async () => {
    confirmMock.mockResolvedValueOnce(false)
    await render()
    await click(q('[data-testid="seat-clear-bench-seat-1"]'))
    expect(apiMock.post).not.toHaveBeenCalled()
  })
})

describe('bench helpers', () => {
  it('isBenchedSeat is for cooling-down Claude seats only', () => {
    expect(isBenchedSeat({ kind: 'claude', health: 'cooling_down' })).toBe(true)
    expect(isBenchedSeat({ kind: 'claude', health: 'healthy' })).toBe(false)
    expect(isBenchedSeat({ kind: 'codex', health: 'cooling_down' })).toBe(false)
  })
  it('benchLine names the reason', () => {
    expect(benchLine({ cooldownUntil: null, cooldownReason: 'empty_turn' })).toContain('empty')
    expect(benchLine({ cooldownUntil: null, cooldownReason: 'limit' })).toContain('usage limit')
  })
  it('recheckNotice covers every probe outcome', () => {
    expect(recheckNotice('S', { ok: true, needsReconnect: true }).text).toContain('Reconnect')
    expect(recheckNotice('S', { ok: false, stillLimited: true, inconclusive: true, error: 'timeout' }).text).toContain('inconclusive (timeout)')
    expect(recheckNotice('S', { ok: true, probed: false, note: 'Not benched' }).text).toBe('S: Not benched.')
  })
})
