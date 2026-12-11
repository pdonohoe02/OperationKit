// @vitest-environment jsdom
/**
 * obj 902359 — one collapsible left sidebar. Operator (2026-12-05): "move the full
 * menu to the left side navbar instead of having both. And then add a toggle to
 * open/close the navbar and when closed just have icons."
 *
 *  - The toggle is a real button (keyboard reachable) with aria-expanded.
 *  - Collapsed = icons only: labels stay for screen readers, counts stay visible.
 *  - The choice is saved per browser (localStorage) and read back on load.
 *  - With no saved choice: open on a wide window, icons below 1024px.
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
vi.mock('../preview/BoardShell', () => ({ useBoardTheme: () => ({ theme: 'light', toggleTheme: () => {} }) }))
vi.mock('../hooks/useWorkspaces', () => ({
  useWorkspaces: () => ({ workspaces: [{ slug: 'operationkit', name: 'Operationkit' }], slugs: ['operationkit'], labelOf: (s: string) => s, shortOf: (s: string) => s, loading: false }),
  invalidateWorkspacesCache: () => {},
}))
vi.mock('./CommandPalette', () => ({ CommandPalette: () => null }))
vi.mock('./AlertBell', () => ({ AlertBell: () => <button type="button" data-testid="bell">bell</button> }))
vi.mock('./UsageChip', () => ({ UsageChip: () => null }))

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = false

import { SIDEBAR_COLLAPSED_KEY } from '../hooks/useSidebarCollapsed'

let root: Root
let host: HTMLDivElement
async function settle(n = 8) {
  for (let i = 0; i < n; i++) await new Promise(r => setTimeout(r, 0))
  flushSync(() => {})
}
async function mount() {
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  const { Layout } = await import('./Layout')
  flushSync(() => root.render(<Layout selectedWorkspaces={['operationkit' as never]} onWorkspacesChange={() => {}}><div>page</div></Layout>))
  await settle()
}
const sidebar = () => host.querySelectorAll('nav[aria-label="Primary"]')[0] as HTMLElement
const toggle = () => sidebar().querySelector('[data-testid="sidebar-toggle"]') as HTMLButtonElement
const label = (href: string) => sidebar().querySelector(`li > a[href="${href}"] span.min-w-0`) as HTMLElement

const realWidth = window.innerWidth
beforeEach(() => {
  window.localStorage.clear()
  apiMock.get.mockReset()
  apiMock.get.mockImplementation(async (url: string) => (url === '/decisions/queue/count' || url.startsWith('/decisions/queue/count?') ? { count: 4 } : url === '/loops/status' ? { enabled: false } : {}))
  window.history.pushState({}, '', '/')
})
afterEach(() => {
  flushSync(() => root.unmount())
  host.remove()
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: realWidth })
})

describe('Layout — collapsible sidebar (obj 902359)', () => {
  it('starts open on a wide window, with labels and a keyboard-reachable Collapse button', async () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1440 })
    await mount()
    expect(sidebar().dataset.collapsed).toBe('false')
    expect(sidebar().className).toContain('w-60')
    const btn = toggle()
    expect(btn.tagName).toBe('BUTTON')
    expect(btn.getAttribute('type')).toBe('button')
    expect(btn.getAttribute('aria-label')).toBe('Collapse sidebar')
    expect(btn.getAttribute('aria-expanded')).toBe('true')
    expect(btn.tabIndex).toBe(0)
    expect(label('/knowledge').className).not.toContain('sr-only')
    expect(sidebar().querySelector('[data-testid="sidebar-workspace"]')).not.toBeNull()
  })

  it('collapses to icons: labels kept for screen readers, the Needs you count still shows, the width is freed', async () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1440 })
    await mount()
    flushSync(() => toggle().click())
    expect(sidebar().dataset.collapsed).toBe('true')
    expect(sidebar().className).toContain('w-14')
    expect(sidebar().className).not.toContain('w-60')
    expect(toggle().getAttribute('aria-label')).toBe('Expand sidebar')
    expect(toggle().getAttribute('aria-expanded')).toBe('false')
    expect(label('/knowledge').className).toContain('sr-only')
    const needs = sidebar().querySelector('a[href="/needs-you"]') as HTMLElement
    expect(needs.getAttribute('aria-label')).toBe('Needs you, 4 decisions waiting')
    expect(needs.querySelector('[data-testid="nav-count"]')?.textContent).toBe('4')
    // Admin rows, search, theme and the person are still reachable as icons.
    expect(sidebar().querySelector('a[href="/system"]')).not.toBeNull()
    expect(sidebar().querySelector('button[aria-label="Search"]')).not.toBeNull()
    expect(sidebar().querySelector('[data-testid="sidebar-theme"]')?.getAttribute('aria-label')).toBe('Switch to dark mode')
    expect(sidebar().querySelector('button[aria-label="Account menu"]')).not.toBeNull()
    expect(sidebar().querySelector('[data-testid="sidebar-workspace"] button')).not.toBeNull()
  })

  it('saves the choice in localStorage and reads it back on the next load', async () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1440 })
    await mount()
    flushSync(() => toggle().click())
    expect(window.localStorage.getItem(SIDEBAR_COLLAPSED_KEY)).toBe('1')
    flushSync(() => root.unmount())
    host.remove()
    await mount()
    expect(sidebar().dataset.collapsed).toBe('true')
    flushSync(() => toggle().click())
    expect(window.localStorage.getItem(SIDEBAR_COLLAPSED_KEY)).toBe('0')
    expect(sidebar().dataset.collapsed).toBe('false')
  })

  it('with no saved choice a narrow window starts as icons; a saved "open" wins over the width', async () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 800 })
    await mount()
    expect(sidebar().dataset.collapsed).toBe('true')
    flushSync(() => root.unmount())
    host.remove()
    window.localStorage.setItem(SIDEBAR_COLLAPSED_KEY, '0')
    await mount()
    expect(sidebar().dataset.collapsed).toBe('false')
  })
})
