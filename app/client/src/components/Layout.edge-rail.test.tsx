// @vitest-environment jsdom
/**
 * obj 902575 — on a foldable's outer screen with a camera strip down one side
 * (folded iPhone Duo, ~350px, strip on the right), the phone nav is a slim rail
 * in that strip and the bottom bar goes away, so the page gets the height. A
 * regular phone (no side insets) keeps the bottom bar. Insets come from the
 * native shell's `ok-native-resize` event here, as they do in the app.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { flushSync } from 'react-dom'
import { Layout } from './Layout'
import { resetNativeInsetsForTest } from '../lib/edgeRail'

type TestUser = { id: number; username: string; role: string; workspaces: { role: string; workspace: string }[] }
const auth = vi.hoisted(() => ({ user: null as TestUser | null }))

vi.mock('../context/AuthContext', () => ({ useAuth: () => ({ user: auth.user, logout: vi.fn() }) }))
vi.mock('../context/nav', () => ({ useNavigate: () => vi.fn() }))
vi.mock('../preview/BoardShell', () => ({ useBoardTheme: () => ({ theme: 'dark', toggleTheme: vi.fn() }) }))
vi.mock('../hooks/useWorkspaces', () => ({
  useWorkspaces: () => ({ workspaces: [], slugs: [], labelOf: (s: string) => s, shortOf: (s: string) => s, loading: false }),
}))
vi.mock('./CommandPalette', () => ({ CommandPalette: () => null }))
vi.mock('./AlertBell', () => ({ AlertBell: () => null }))
vi.mock('./decisions/NeedsYouBadge', () => ({ useNeedsYouCount: () => ({ count: 3 }) }))

const admin: TestUser = { id: 1, username: 'operator', role: 'admin', workspaces: [] }
const native = (w: number, h: number, right: number, left = 0) =>
  window.dispatchEvent(new CustomEvent('ok-native-resize', { detail: { width: w, height: h, top: 0, right, bottom: 20, left } }))

describe('Layout — phone nav in the camera strip (obj 902575)', () => {
  let host: HTMLElement
  let root: Root
  const width0 = window.innerWidth
  const setWidth = (w: number) => Object.defineProperty(window, 'innerWidth', { configurable: true, value: w })
  beforeEach(() => { host = document.createElement('div'); document.body.appendChild(host); root = createRoot(host) })
  afterEach(() => {
    flushSync(() => root.unmount())
    host.remove()
    resetNativeInsetsForTest()
    setWidth(width0)
  })

  const mount = () => {
    auth.user = admin
    flushSync(() => root.render(<Layout selectedWorkspaces={[]} onWorkspacesChange={() => {}}><div>page</div></Layout>))
  }
  const shell = () => host.querySelector('[data-scroll-mode]') as HTMLElement
  const rail = () => host.querySelector('[data-testid="edge-rail"]') as HTMLElement | null
  const phoneTabs = () => Array.from(host.querySelectorAll('nav[aria-label="Primary"]')).find(n => n.className.includes('bottom-0') && !n.hasAttribute('data-testid'))
  const main = () => host.querySelector('main') as HTMLElement

  it('folded, 350px with a strip on the right: the nav is a right rail, no bottom bar, no bottom padding', () => {
    setWidth(350)
    native(350, 720, 44)
    mount()
    const r = rail()!
    expect(r).not.toBeNull()
    expect(r.getAttribute('data-side')).toBe('right')
    expect(r.style.width).toBe('52px')
    expect(r.style.right).toBe('0px')
    expect(phoneTabs()).toBeUndefined()
    expect(main().className).not.toContain('pb-[calc(3.5rem')
    expect(shell().getAttribute('data-phone-nav')).toBe('rail-right')
    expect(shell().style.paddingRight).toBe('52px')
    // Same five places as the bottom bar, each with its full name; Needs you carries its count.
    // (Feed is there only while loops are on; this test leaves loops off.)
    const hrefs = Array.from(r.querySelectorAll('a')).map(a => a.getAttribute('href'))
    expect(hrefs).toEqual(['/needs-you', '/chat', '/', '/knowledge'])
    const needs = r.querySelector('a[href="/needs-you"]')!
    expect(needs.getAttribute('aria-label')).toBe('Needs you, 3 decisions waiting')
    expect(needs.getAttribute('title')).toBe('Needs you')
    expect(needs.textContent).toContain('3')
  })

  it('a regular phone (390px, no side insets) keeps its bottom bar', () => {
    setWidth(390)
    native(390, 844, 0)
    mount()
    expect(rail()).toBeNull()
    expect(phoneTabs()).toBeDefined()
    expect(main().className).toContain('pb-[calc(3.5rem')
    expect(shell().hasAttribute('data-phone-nav')).toBe(false)
  })

  it('unfolding (1024px) drops the rail: the sidebar is the nav there', () => {
    setWidth(350)
    native(350, 720, 44)
    mount()
    expect(rail()).not.toBeNull()
    setWidth(1024)
    flushSync(() => native(1024, 720, 0))
    expect(rail()).toBeNull()
  })
})
