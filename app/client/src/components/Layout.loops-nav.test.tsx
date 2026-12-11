// @vitest-environment jsdom
/**
 * obj 902222 (docs/design/LOOPS.md §9.1) — the Loops entry in the primary nav.
 * obj 902316 renamed it Feed; B1 obj 902846 relabelled it Loops (/feed, every loop, decisions pinned); /loops redirects there.
 *
 *  - It sits next to Bots and Board, on the desktop bar and the 390px bottom bar.
 *  - It shows ONLY while loops are on: GET /api/loops/summary answering
 *    403 loops_disabled (settings.loops_enabled off, the default) hides it.
 *  - Its badge = loops that need the person (needs_you + review = the summary's
 *    needs_person), "9+" past nine, and the link's label says the number.
 *  - The summary is scoped to the top bar's workspace when exactly one is picked.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { flushSync } from 'react-dom'

const { apiMock } = vi.hoisted(() => ({
  apiMock: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), del: vi.fn() },
}))
vi.mock('../lib/api', async () => {
  const real = await vi.importActual<typeof import('../lib/api')>('../lib/api')
  return { ...real, api: apiMock }
})
vi.mock('../context/AuthContext', () => ({
  useAuth: () => ({ user: { id: 1, username: 'operator', role: 'admin', workspaces: [] }, logout: () => {} }),
}))
vi.mock('../context/nav', () => ({ useNavigate: () => () => {} }))
vi.mock('../preview/BoardShell', () => ({ useBoardTheme: () => ({ theme: 'dark', toggleTheme: () => {} }) }))
vi.mock('../hooks/useWorkspaces', () => ({
  useWorkspaces: () => ({ workspaces: [], slugs: [], labelOf: (s: string) => s, shortOf: (s: string) => s, loading: false }),
  invalidateWorkspacesCache: () => {},
}))
vi.mock('./CommandPalette', () => ({ CommandPalette: () => null }))
vi.mock('./AlertBell', () => ({ AlertBell: () => null }))
vi.mock('./UsageChip', () => ({ UsageChip: () => null }))
vi.mock('./decisions/NeedsYouBadge', async () => {
  const real = await vi.importActual<typeof import('./decisions/NeedsYouBadge')>('./decisions/NeedsYouBadge')
  return { ...real, NeedsYouBadge: () => null }
})

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = false

import { ApiError } from '../lib/api'
import { resetLoopsEnabledForTest } from './loops/loops-api'

function summary(needs_you: number, review: number) {
  return {
    workspace: null,
    counts: { needs_you, stuck: 1, working: 3, review, closed: 4, dropped: 0 },
    needs_person: needs_you + review,
    active: needs_you + review + 4,
    truncated: false,
  }
}

let root: Root
let host: HTMLDivElement
async function settle(n = 8) {
  for (let i = 0; i < n; i++) await new Promise(r => setTimeout(r, 0))
  flushSync(() => {})
}

async function mount(selected: string[] = []) {
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  const { Layout } = await import('./Layout')
  flushSync(() => root.render(<Layout selectedWorkspaces={selected as never} onWorkspacesChange={() => {}}><div /></Layout>))
  await settle()
}

const bars = () => Array.from(host.querySelectorAll('nav[aria-label="Primary"]')) as HTMLElement[]
const loopsLinks = () => Array.from(host.querySelectorAll('nav[aria-label="Primary"] a[href="/feed"]')) as HTMLAnchorElement[]

beforeEach(() => {
  resetLoopsEnabledForTest()
  apiMock.get.mockReset()
  window.history.pushState({}, '', '/')
})
afterEach(() => {
  flushSync(() => root.unmount())
  host.remove()
})

/** The API with loops switched on: the status probe says so, the summary answers. */
function loopsOnAnswer(url: string, s: unknown): unknown {
  if (url === '/loops/status') return { enabled: true }
  return url.startsWith('/loops/summary') ? s : {}
}

describe('Layout — Loops nav entry and badge (obj 902222)', () => {
  it('is hidden while loops are switched off, and asks only the always-200 status route (no 403 on the page)', async () => {
    apiMock.get.mockImplementation(async (url: string) => {
      if (url === '/loops/status') return { enabled: false }
      if (url.startsWith('/loops')) throw new ApiError(403, { code: 'loops_disabled' }, 'off')
      return {}
    })
    await mount()
    expect(loopsLinks()).toHaveLength(0)
    const bottom = bars()[1]
    expect(Array.from(bottom.querySelectorAll('a')).map(a => a.getAttribute('href'))).toEqual(['/needs-you', '/chat', '/', '/knowledge'])
    // The CI e2e cleanliness check rejects any 403 on an ordinary page: nothing but the probe goes out.
    const loopCalls = apiMock.get.mock.calls.map(c => c[0] as string).filter(u => u.startsWith('/loops'))
    expect(loopCalls.length).toBeGreaterThan(0)
    expect(loopCalls.every(u => u === '/loops/status')).toBe(true)
  })

  it('stays hidden against a server with no status route (never guesses "on")', async () => {
    apiMock.get.mockImplementation(async (url: string) => {
      if (url.startsWith('/loops')) throw new ApiError(404, {}, 'not found')
      return {}
    })
    await mount()
    expect(loopsLinks()).toHaveLength(0)
    expect(apiMock.get.mock.calls.map(c => c[0])).not.toContain('/loops/summary')
  })

  it('stays hidden when the summary cannot be read for another reason (never guesses "on")', async () => {
    apiMock.get.mockImplementation(async () => { throw new ApiError(500, {}, 'boom') })
    await mount()
    expect(loopsLinks()).toHaveLength(0)
  })

  // obj 902311 (Calm, Figma 32:356): Needs you · Bots · Board · Loops · Memory.
  it('sits after Board and before Memory on both bars once loops are on', async () => {
    apiMock.get.mockImplementation(async (url: string) => loopsOnAnswer(url, summary(0, 0)))
    await mount()
    for (const bar of bars()) {
      const hrefs = Array.from(bar.querySelectorAll('a')).map(a => a.getAttribute('href'))
      const i = hrefs.indexOf('/feed')
      expect(i).toBeGreaterThan(-1)
      expect(hrefs[i - 1]).toBe('/')
      expect(hrefs[i + 1]).toBe('/knowledge')
    }
    expect(bars()[1].querySelectorAll('a')).toHaveLength(5)
    // No badge while nothing needs the person.
    expect(host.querySelector('[data-testid="nav-count"]')).toBeNull()
  })

  it('badge = needs you + waiting for review, and the link label says it', async () => {
    apiMock.get.mockImplementation(async (url: string) => loopsOnAnswer(url, summary(2, 1)))
    await mount()
    const counts = Array.from(host.querySelectorAll('[data-testid="nav-count"]')).map(e => e.textContent)
    expect(counts).toEqual(['3', '3'])
    for (const a of loopsLinks()) {
      expect(a.getAttribute('aria-label')).toBe('Loops, 3 need you')
      expect(a.textContent).toContain('Loops')
    }
  })

  it('the loops count is the quiet grey one ("99+" past 99); orange is only for Needs you', async () => {
    apiMock.get.mockImplementation(async (url: string) => loopsOnAnswer(url, summary(8, 4)))
    await mount()
    const c = host.querySelector('[data-testid="nav-count"]') as HTMLElement
    expect(c.textContent).toBe('12')
    expect(c.dataset.tone).toBe('neutral')
  })

  it('Needs you carries the ORANGE count of decisions waiting (Operator, comment 9)', async () => {
    apiMock.get.mockImplementation(async (url: string) => (url === '/decisions/queue/count' ? { count: 3 } : loopsOnAnswer(url, summary(0, 0))))
    await mount()
    const links = Array.from(host.querySelectorAll('nav[aria-label="Primary"] a[href="/needs-you"]')) as HTMLAnchorElement[]
    expect(links).toHaveLength(2)
    for (const a of links) {
      expect(a.getAttribute('aria-label')).toBe('Needs you, 3 decisions waiting')
      const c = a.querySelector('[data-testid="nav-count"]') as HTMLElement
      expect(c.textContent).toBe('3')
      expect(c.dataset.tone).toBe('needs')
    }
  })

  it('asks for the top bar\'s workspace when exactly one is picked, every workspace otherwise', async () => {
    apiMock.get.mockImplementation(async (url: string) => loopsOnAnswer(url, summary(1, 0)))
    await mount(['operationkit'])
    expect(apiMock.get.mock.calls.map(c => c[0])).toContain('/loops/summary?workspace=operationkit')
    flushSync(() => root.unmount())
    host.remove()
    apiMock.get.mockClear()
    await mount(['a', 'b'])
    expect(apiMock.get.mock.calls.map(c => c[0])).toContain('/loops/summary')
  })

  it.each(['/feed', '/loops', '/loops/12'])('lights up on %s (Loops, its old address and a loop\'s page)', async (path) => {
    apiMock.get.mockImplementation(async (url: string) => loopsOnAnswer(url, summary(0, 0)))
    window.history.pushState({}, '', path)
    await mount()
    expect(loopsLinks().length).toBeGreaterThan(0)
    for (const a of loopsLinks()) expect(a.getAttribute('aria-current')).toBe('page')
  })

  it('there is no separate Loops entry any more: one Loops link per bar', async () => {
    apiMock.get.mockImplementation(async (url: string) => loopsOnAnswer(url, summary(0, 0)))
    await mount()
    expect(host.querySelectorAll('nav[aria-label="Primary"] a[href="/loops"]')).toHaveLength(0)
    for (const bar of bars()) expect(bar.querySelectorAll('a[href="/feed"]')).toHaveLength(1)
  })

  it('L-27 A5+C4(A): scopes Needs you badge to active workspace and renders quiet violet Loops badge when only Ready to close loops exist', async () => {
    apiMock.get.mockImplementation(async (url: string) => {
      if (url === '/decisions/queue/count?workspace=operationkit') {
        return { count: 2, ids: [], blockers_count: 2, by_bot: { 'example-cto': 2 }, other: 0, bot_of: {} }
      }
      if (url.startsWith('/loops/summary')) {
        return {
          workspace: 'operationkit',
          counts: { needs_you: 0, stuck: 0, working: 1, review: 3, closed: 0, dropped: 0 },
          closable_review: 1,
          needs_person: 1,
          active: 4,
          truncated: false,
        }
      }
      return loopsOnAnswer(url, summary(0, 0))
    })
    await mount(['operationkit'])
    expect(apiMock.get.mock.calls.map(c => c[0])).toContain('/decisions/queue/count?workspace=operationkit')
    const needsLinks = Array.from(host.querySelectorAll('nav[aria-label="Primary"] a[href="/needs-you"]')) as HTMLAnchorElement[]
    for (const a of needsLinks) {
      expect(a.getAttribute('aria-label')).toBe('Needs you, 2 items waiting')
      const c = a.querySelector('[data-testid="nav-count"]') as HTMLElement
      expect(c.textContent).toBe('2')
      expect(c.dataset.tone).toBe('needs')
    }
    for (const a of loopsLinks()) {
      expect(a.getAttribute('aria-label')).toBe('Loops, 1 ready to close')
      const c = a.querySelector('[data-testid="nav-count"]') as HTMLElement
      expect(c.textContent).toBe('1')
      expect(c.dataset.tone).toBe('review')
    }
  })
})
