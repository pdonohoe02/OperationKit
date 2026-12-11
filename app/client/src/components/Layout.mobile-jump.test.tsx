// @vitest-environment jsdom
/**
 * obj 901869 (mobile parity): the phone has no ⌘K and no room for the centre
 * "Jump to page" button, so the mobile avatar menu opens the same palette.
 * The desktop menu stays as it was (it has the centre button).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { flushSync } from 'react-dom'
import { Layout } from './Layout'

const palette = vi.hoisted(() => ({ labels: [] as string[], keywords: {} as Record<string, string[]> }))
const auth = vi.hoisted(() => ({ user: { id: 1, username: 'operator', role: 'admin', workspaces: [] as { role: string; workspace: string }[] } }))

vi.mock('../context/AuthContext', () => ({ useAuth: () => ({ user: auth.user, logout: vi.fn() }) }))
vi.mock('../context/nav', () => ({ useNavigate: () => vi.fn() }))
vi.mock('../preview/BoardShell', () => ({ useBoardTheme: () => ({ theme: 'light', toggleTheme: vi.fn() }) }))
vi.mock('../hooks/useWorkspaces', () => ({
  useWorkspaces: () => ({ workspaces: [], slugs: [], labelOf: (s: string) => s, shortOf: (s: string) => s, loading: false }),
}))
vi.mock('./lazy-overlays', () => ({
  CommandPalette: (p: { open: boolean; items: Array<{ label: string; keywords?: string[] }> }) => {
    palette.labels = p.items.map(i => i.label)
    palette.keywords = Object.fromEntries(p.items.map(i => [i.label, i.keywords ?? []]))
    return p.open ? <div data-testid="palette-open" /> : null
  },
}))
vi.mock('./AlertBell', () => ({ AlertBell: () => null }))
vi.mock('./UsageChip', () => ({ UsageChip: () => null }))
vi.mock('./decisions/NeedsYouBadge', () => ({ NeedsYouBadge: () => null, useNeedsYouCount: () => ({ count: 0, refresh: async () => {} }) }))

describe('Layout — phone "Jump to page or card"', () => {
  let host: HTMLElement
  let root: Root
  beforeEach(() => {
    host = document.createElement('div'); document.body.appendChild(host); root = createRoot(host)
    flushSync(() => root.render(<Layout selectedWorkspaces={[]} onWorkspacesChange={() => {}}><div>page</div></Layout>))
  })
  afterEach(() => { flushSync(() => root.unmount()); host.remove() })

  const openMenu = (which: 0 | 1) => {
    const btn = host.querySelectorAll('button[aria-label="Account menu"]')[which] as HTMLButtonElement
    flushSync(() => btn.click())
    return host.querySelector('[role="menu"]') as HTMLElement
  }
  const jumpRow = (menu: HTMLElement) =>
    Array.from(menu.querySelectorAll('[role="menuitem"]')).find(e => (e.textContent ?? '').includes('Jump to page or card')) as HTMLElement | undefined

  it('the mobile avatar menu has the row and it opens the palette', async () => {
    const menu = openMenu(1)
    const row = jumpRow(menu)
    expect(row).toBeTruthy()
    expect(host.querySelector('[data-testid="palette-open"]')).toBeNull()
    flushSync(() => row!.click())
    await new Promise(r => requestAnimationFrame(() => r(null)))
    await new Promise(r => setTimeout(r, 0))
    expect(host.querySelector('[data-testid="palette-open"]')).not.toBeNull()
  })

  it('the desktop avatar menu does not repeat the centre button', () => {
    const menu = openMenu(0)
    expect(jumpRow(menu)).toBeUndefined()
  })

  it('the palette reaches Setup, Full Auto, usage and Agents (also by its old name "bots") by name', () => {
    expect(palette.labels).toContain('Setup')
    expect(palette.keywords['Setup']).toEqual(expect.arrayContaining(['onboarding', 'checklist']))
    expect(palette.labels).toContain('Full Auto')
    expect(palette.keywords['System']).toEqual(expect.arrayContaining(['usage']))
    // obj 902547: the Running work strip left the Agents page, so "running work" no longer points there.
    expect(palette.keywords['Agents']).toEqual(expect.arrayContaining(['bots']))
  })
})
