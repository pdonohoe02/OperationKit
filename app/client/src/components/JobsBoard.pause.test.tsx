import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { flushSync } from 'react-dom'
import type { RoutineSummary } from '../hooks/useRoutines'

/**
 * obj 902604 (client issue #6) — every scheduled-task row has Pause (when on) or
 * Turn on (when off), calling setEnabled(id, enabled). Mounted with createRoot,
 * hooks mocked so no server is needed.
 */

const resume = vi.fn(async (_id: number) => ({ ok: true }))
const setEnabled = vi.fn(async (_id: number, _on: boolean) => ({ ok: true }))

function routine(over: Partial<RoutineSummary>): RoutineSummary {
  return {
    id: 1,
    name: 'r',
    cron_expr: '0 * * * *',
    cadence: 'Hourly at :00',
    enabled: true,
    max_queue_depth: 1,
    last_run_at: null,
    next_run_at: null,
    created_at: '2026-10-01T00:00:00Z',
    title: 'Routine',
    workspace: 'example',
    agent_context: 'cto',
    project: null,
    category: 'general',
    pending: 0,
    strategy_objective_id: null,
    strategy_title: null,
    ...over,
  }
}

let routinesFixture: RoutineSummary[] = []

vi.mock('../hooks/useRoutines', async importOriginal => {
  const actual = await importOriginal<typeof import('../hooks/useRoutines')>()
  return {
    ...actual,
    useRoutines: () => ({
      routines: routinesFixture,
      routinesEnabled: true,
      strategies: [],
      loading: false,
      error: null,
      refresh: async () => {},
      runNow: async () => ({ ok: true }),
      createStrategyJob: async () => ({ ok: true }),
      resume,
      setEnabled,
    }),
  }
})
vi.mock('../hooks/useObjectives', () => ({
  useObjectives: () => ({
    objectives: [],
    loading: false,
    error: null,
    changeStatus: async () => {},
    connectionState: 'open',
  }),
}))
vi.mock('../hooks/useWorkspaces', () => ({
  useWorkspaces: () => ({ labelOf: (s: string) => s, workspaces: [{ slug: 'example', name: 'Example' }] }),
}))
vi.mock('./SessionViewer', () => ({ SessionViewer: () => null }))
vi.mock('../context/AuthContext', () => ({ useAuth: () => ({ user: { id: 1, username: 'operator', role: 'admin' } }) }))
vi.mock('./settings/QueueAutostartPanel', () => ({ QueueAutostartPanel: () => null }))
vi.mock('../hooks/useFlows', () => ({
  useFlows: () => ({ flows: [], runs: [], flowsEnabled: false, loading: false, error: null, refresh: async () => {}, runNow: async () => ({ ok: true }) }),
  useFlowDetail: () => ({ detail: null, error: null, loading: false, reload: async () => {} }),
  fetchFlowRun: async () => { throw new Error('not in this test') },
}))

const { JobsBoard } = await import('./JobsBoard')

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = false

async function settle() {
  for (let i = 0; i < 8; i++) await new Promise(r => setTimeout(r, 0))
}

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  setEnabled.mockClear()
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})
afterEach(() => {
  flushSync(() => root.unmount())
  container.remove()
})

async function mount() {
  window.history.replaceState(null, '', '/jobs?view=runs')
  flushSync(() => root.render(<JobsBoard workspace={'example' as never} />))
  await settle()
}

const button = (label: string) => container.querySelector(`button[aria-label="${label}"]`) as HTMLButtonElement | null

describe('JobsBoard — Pause / Turn on per scheduled task', () => {
  it('an enabled task shows Pause, a paused one Turn on; each calls setEnabled', async () => {
    routinesFixture = [
      routine({ id: 7, title: 'Docs breathe', enabled: true }),
      routine({ id: 9, title: 'Weekly digest', enabled: false }),
    ]
    await mount()

    const pause = button('Pause Docs breathe')
    expect(pause).not.toBeNull()
    expect(pause!.textContent).toContain('Pause')
    expect(button('Turn on Docs breathe')).toBeNull()

    const on = button('Turn on Weekly digest')
    expect(on).not.toBeNull()
    expect(on!.textContent).toContain('Turn on')

    pause!.click()
    await settle()
    expect(setEnabled).toHaveBeenCalledWith(7, false)

    on!.click()
    await settle()
    expect(setEnabled).toHaveBeenCalledWith(9, true)
  })
})

describe('useRoutines().setEnabled', () => {
  it('posts to /pause and /enable', async () => {
    const calls: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      calls.push(`${init?.method ?? 'GET'} ${url}`)
      const body = String(url).endsWith('/admin/routines') ? { routines: [], routines_enabled: true } : { ok: true }
      return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }))
    const actual = await vi.importActual<typeof import('../hooks/useRoutines')>('../hooks/useRoutines')
    let api: ReturnType<typeof actual.useRoutines> | null = null
    function Probe() { api = actual.useRoutines(); return null }
    flushSync(() => root.render(<Probe />))
    await settle()
    await api!.setEnabled(5, false)
    await api!.setEnabled(5, true)
    expect(calls).toContain('POST /api/admin/routines/5/pause')
    expect(calls).toContain('POST /api/admin/routines/5/enable')
    vi.unstubAllGlobals()
  })
})
