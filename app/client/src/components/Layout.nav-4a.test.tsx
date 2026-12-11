// @vitest-environment jsdom
/**
 * obj 900495 (Sprint 4a) — there is no "More" section. obj 900686 made the
 * account dropdown one flat list: Settings for everyone, System / Agents for
 * global admins, no Archive (the board has its own Archive button). The 390px
 * bottom bar is ≤5 tabs.
 *
 * obj 902359 — on desktop that dropdown is gone: Settings, System and Agent setup
 * are sidebar rows (the last two under Admin), and the sidebar's person menu
 * holds only Log out. The phone keeps its avatar menu unchanged.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { flushSync } from 'react-dom'
import { Layout } from './Layout'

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

const admin: TestUser = { id: 1, username: 'operator', role: 'admin', workspaces: [] }
const member: TestUser = { id: 2, username: 'casey', role: 'member', workspaces: [{ role: 'member', workspace: 'a' }] }

describe('Layout — Sprint 4a navigation', () => {
  let host: HTMLElement
  let root: Root
  beforeEach(() => { host = document.createElement('div'); document.body.appendChild(host); root = createRoot(host) })
  afterEach(() => { flushSync(() => root.unmount()); host.remove() })

  const mount = (u: TestUser) => {
    auth.user = u
    flushSync(() => root.render(<Layout selectedWorkspaces={[]} onWorkspacesChange={() => {}}><div>page</div></Layout>))
  }
  const openAccountMenu = (which: 0 | 1 = 0) => {
    const btn = host.querySelectorAll('button[aria-label="Account menu"]')[which] as HTMLButtonElement
    flushSync(() => btn.click())
    return host.querySelector('[role="menu"]') as HTMLElement
  }
  const menuHrefs = (menu: HTMLElement) => Array.from(menu.querySelectorAll('a')).map(a => a.getAttribute('href'))

  it('has no "More" entry anywhere in the chrome, desktop or mobile', () => {
    mount(admin)
    const labels = Array.from(host.querySelectorAll('a, button')).map(e => (e.textContent ?? '').trim())
    expect(labels).not.toContain('More')
    expect(host.querySelector('a[href="/dashboard"]')).toBeNull()
    expect(host.querySelector('a[href="/agent-templates"]')).toBeNull()
  })

  it('desktop person menu (sidebar foot) is the person and Log out only: its pages are sidebar rows now', () => {
    mount(admin)
    const trigger = host.querySelectorAll('button[aria-label="Account menu"]')[0] as HTMLElement
    expect(trigger.closest('nav[aria-label="Primary"]')).not.toBeNull()
    const menu = openAccountMenu()
    expect(menuHrefs(menu)).toEqual([])
    expect(menu.textContent).toContain('Log out')
    expect(menu.textContent).not.toContain('Archive')
  })

  it('the desktop top bar keeps only the page title: no avatar, bell, theme or workspace there', () => {
    mount(admin)
    const bar = host.querySelector('[data-testid="desktop-top-bar"]') as HTMLElement
    expect(bar.querySelector('[data-testid="top-bar-title"]')?.textContent).toBe('Board')
    expect(bar.querySelectorAll('button, a')).toHaveLength(0)
  })

  it('an admin phone avatar menu: Settings, System, Agents, Automations, then Log out (no Archive, no Admin heading)', () => {
    mount(admin)
    const menu = openAccountMenu(1)
    expect(menuHrefs(menu)).toEqual(['/settings', '/system', '/agents'])
    expect(menu.textContent).not.toContain('Archive')
    expect(menu.textContent).not.toContain('Admin')
    expect(menu.textContent).toContain('Log out')
  })

  it('a member phone menu has Settings only — no Archive, no admin rows', () => {
    mount(member)
    const menu = openAccountMenu(1)
    expect(menuHrefs(menu)).toEqual(['/settings'])
    expect(menu.textContent).toContain('Log out')
    expect(menu.textContent).not.toContain('Admin')
  })

  it('the mobile avatar opens the same menu, plus Automations for an admin (obj 902311)', () => {
    mount(admin)
    const menu = openAccountMenu(1)
    expect(menuHrefs(menu)).toEqual(['/settings', '/system', '/agents'])
    expect(menu.textContent).toContain('Automations')
  })

  it("a member's phone menu has no Automations row", () => {
    mount(member)
    const menu = openAccountMenu(1)
    expect(menu.textContent).not.toContain('Automations')
  })

  // obj 902311 (Calm, Figma 32:1282): Needs you, Agents, Board, (Loops), Memory.
  it('mobile bottom bar is Needs you, Agents, Board, Memory (at most 5 tabs) and has no overflow button', () => {
    mount(admin)
    const bar = host.querySelectorAll('nav[aria-label="Primary"]')[1] as HTMLElement
    const links = Array.from(bar.querySelectorAll('a'))
    expect(links.map(a => a.getAttribute('href'))).toEqual(['/needs-you', '/chat', '/', '/knowledge'])
    expect(links.map(a => (a.textContent ?? '').trim())).toEqual(['Needs you', 'Agents', 'Board', 'Memory'])
    expect(bar.querySelector('button')).toBeNull()
  })

  // obj 902311 (Calm, Figma 32:356) — Context is called Memory now (URL unchanged); old labels stay gone.
  it('the desktop sidebar reads Needs you, Agents, Board, Memory, Automations, Settings, then Admin: System, Agent setup', () => {
    mount(admin)
    const bars = Array.from(host.querySelectorAll('nav[aria-label="Primary"]')) as HTMLElement[]
    expect(bars.length).toBe(2)
    // Only the nav rows (the sidebar also carries the brand link and the usage chip).
    const links = Array.from(bars[0].querySelectorAll('li > a'))
    expect(links.map(a => a.getAttribute('href'))).toEqual(['/needs-you', '/chat', '/', '/knowledge', '/jobs', '/settings', '/system', '/agents'])
    expect(links.map(a => (a.textContent ?? '').trim())).toEqual(['Needs you', 'Agents', 'Board', 'Memory', 'Automations', 'Settings', 'System', 'Agent setup'])
    const admin_ = bars[0].querySelector('[role="group"][aria-label="Admin"]') as HTMLElement
    expect(Array.from(admin_.querySelectorAll('a')).map(a => a.getAttribute('href'))).toEqual(['/system', '/agents'])
    expect(bars[0].textContent).not.toMatch(/Knowledge|Jobs|Context/)
  })

  it("a member's sidebar has no Automations and no Admin rows", () => {
    mount(member)
    const bar = host.querySelectorAll('nav[aria-label="Primary"]')[0] as HTMLElement
    expect(bar.querySelector('a[href="/jobs"]')).toBeNull()
    expect(bar.querySelector('a[href="/system"]')).toBeNull()
    expect(bar.querySelector('a[href="/agents"]')).toBeNull()
    expect(bar.querySelector('[role="group"][aria-label="Admin"]')).toBeNull()
    expect(bar.querySelector('a[href="/settings"]')).not.toBeNull()
  })

  it('the sidebar carries the theme switch and Log out: one navigation surface', () => {
    mount(admin)
    const bar = host.querySelectorAll('nav[aria-label="Primary"]')[0] as HTMLElement
    expect(bar.querySelector('[data-testid="sidebar-theme"]')?.getAttribute('aria-label')).toBe('Switch to light mode')
    expect(bar.querySelector('button[aria-label="Account menu"]')).not.toBeNull()
  })

  it('sidebar text is the lighter grey and its lines are plain grey (Operator, comment 10)', () => {
    mount(admin)
    const bar = host.querySelectorAll('nav[aria-label="Primary"]')[0] as HTMLElement
    expect(bar.className).toContain('bg-sidebar')
    expect(bar.className).toContain('border-line-default')
    const idle = bar.querySelector('a[href="/chat"]') as HTMLElement
    expect(idle.className).toContain('text-secondary')
    expect(idle.className.split(/\s+/)).not.toContain('text-primary')
  })

  it('Escape closes the account menu', () => {
    mount(admin)
    openAccountMenu()
    flushSync(() => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })))
    expect(host.querySelector('[role="menu"]')).toBeNull()
  })
})
