// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { flushSync } from 'react-dom'
import { createRoot, type Root } from 'react-dom/client'
import { isAutoPaused, useRoutines } from './useRoutines'

async function flush() {
  for (let i = 0; i < 4; i++) {
    await Promise.resolve()
    await new Promise(r => setTimeout(r, 0))
    flushSync(() => {})
    await Promise.resolve()
  }
}

const { apiMock, ApiErrorMock } = vi.hoisted(() => {
  class ApiErrorMock extends Error {
    constructor(public status: number, public body: unknown, message: string) {
      super(message)
    }
  }
  const apiMock = {
    get: vi.fn(),
    post: vi.fn(),
    put: vi.fn(),
    patch: vi.fn(),
    del: vi.fn(),
  }
  return { apiMock, ApiErrorMock }
})

vi.mock('../lib/api', () => ({ api: apiMock, ApiError: ApiErrorMock }))

describe('useRoutines (lib/api.ts migration)', () => {
  let root: Root
  let container: HTMLDivElement

  beforeEach(() => {
    for (const fn of Object.values(apiMock)) fn.mockReset()
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(() => {
    flushSync(() => root.unmount())
    container.remove()
  })

  it('loads routines and the routine clock zone; never asks for strategies (obj 902559)', async () => {
    apiMock.get.mockImplementation((path: string) => {
      if (path === '/admin/routines') return Promise.resolve({ routines_enabled: true, routine_clock_tz: 'UTC', routines: [{ id: 1, name: 'nightly' }] })
      return Promise.reject(new Error(`unexpected ${path}`))
    })

    let state: ReturnType<typeof useRoutines> | null = null
    function Harness() {
      state = useRoutines()
      return null
    }
    flushSync(() => root.render(<Harness />))
    await flush()

    expect(state!.loading).toBe(false)
    expect(state!.error).toBeNull()
    expect(state!.routinesEnabled).toBe(true)
    expect(state!.routines).toHaveLength(1)
    expect(state!.routineClockTz).toBe('UTC')
    expect(apiMock.get).not.toHaveBeenCalledWith('/admin/strategies')
  })

  it('runNow handles success, 409 guard-block ApiError, and network failure without throwing', async () => {
    apiMock.get.mockResolvedValue({ routines_enabled: true, routines: [], strategies: [] })

    let state: ReturnType<typeof useRoutines> | null = null
    function Harness() {
      state = useRoutines()
      return null
    }
    flushSync(() => root.render(<Harness />))
    await flush()

    apiMock.post.mockResolvedValueOnce({ ok: true, objective_id: 99 })
    expect(await state!.runNow(5)).toEqual({ ok: true, reason: undefined, objective_id: 99 })
    expect(apiMock.post).toHaveBeenCalledWith('/admin/routines/5/run-now')

    apiMock.post.mockRejectedValueOnce(new ApiErrorMock(409, { ok: false, reason: 'queue_depth_reached' }, 'Request failed: 409'))
    expect(await state!.runNow(5)).toEqual({ ok: false, reason: 'queue_depth_reached', objective_id: undefined })

    apiMock.post.mockRejectedValueOnce(new Error('network down'))
    expect(await state!.runNow(5)).toEqual({ ok: false, reason: 'network down' })
  })

  it('createStrategyJob and resume use api.post and return structured errors', async () => {
    apiMock.get.mockResolvedValue({ routines_enabled: true, routines: [], strategies: [] })

    let state: ReturnType<typeof useRoutines> | null = null
    function Harness() {
      state = useRoutines()
      return null
    }
    flushSync(() => root.render(<Harness />))
    await flush()

    apiMock.post.mockResolvedValueOnce({ strategy: { id: 1 }, routine: { id: 2 } })
    expect(await state!.createStrategyJob({
      workspace: 'main',
      job_title: 'Audit',
      job_prompt: 'Run audit',
      cadence: 'daily',
    })).toEqual({ ok: true })
    expect(apiMock.post).toHaveBeenCalledWith('/admin/strategy-jobs', expect.objectContaining({ workspace: 'main' }))

    apiMock.post.mockRejectedValueOnce(new ApiErrorMock(400, { error: 'workspace required' }, 'workspace required'))
    expect(await state!.createStrategyJob({
      workspace: '',
      job_title: 'Audit',
      job_prompt: 'Run audit',
      cadence: 'daily',
    })).toEqual({ ok: false, error: 'workspace required' })

    apiMock.post.mockResolvedValueOnce({ ok: true })
    expect(await state!.resume(12)).toEqual({ ok: true })
    expect(apiMock.post).toHaveBeenCalledWith('/admin/routines/12/resume')

    apiMock.post.mockRejectedValueOnce(new ApiErrorMock(404, { error: 'Routine not found' }, 'Routine not found'))
    expect(await state!.resume(12)).toEqual({ ok: false, error: 'Routine not found' })
  })

  it('isAutoPaused distinguishes auto-paused routines from manually disabled ones', () => {
    expect(isAutoPaused({ enabled: false, auto_paused_at: '2026-12-01T00:00:00Z' })).toBe(true)
    expect(isAutoPaused({ enabled: false, auto_paused_at: null })).toBe(false)
    expect(isAutoPaused({ enabled: true, auto_paused_at: '2026-12-01T00:00:00Z' })).toBe(false)
  })
})
