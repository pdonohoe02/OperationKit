/**
 * obj 902550: the Settings tab row never shows a vertical scrollbar, and the
 * first switch to a tab is instant: its code is preloaded on idle / hover, the
 * clicked tab is selected at once, and a slow tab shows a skeleton under the
 * tabs instead of freezing the old one.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { lazy } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { flushSync } from 'react-dom'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { SettingsPage } from './SettingsPage'

vi.mock('../../context/AuthContext', () => ({
  useAuth: () => ({ user: { id: 1, username: 'operator', role: 'admin', workspaces: [] } }),
}))

const preload = vi.hoisted(() => ({
  loaded: new Set<string>(),
  tab: vi.fn((_key: string) => Promise.resolve()),
  idle: vi.fn((_keys: string[]) => () => {}),
}))
vi.mock('./settingsTabPreload', () => ({
  preloadSettingsTab: preload.tab,
  preloadSettingsTabsWhenIdle: preload.idle,
  isSettingsTabLoaded: (k: string) => preload.loaded.has(k),
}))

// A tab whose code never arrives: stands in for a chunk on a slow network.
const NeverLoads = lazy(() => new Promise<never>(() => {}))

describe('Settings tabs: no vertical scrollbar, instant first switch (obj 902550)', () => {
  let container: HTMLElement
  let root: Root

  beforeEach(() => {
    preload.tab.mockClear()
    preload.idle.mockClear()
    preload.loaded = new Set(['api-mcp', 'email'])
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(() => {
    flushSync(() => root.unmount())
    container.remove()
  })

  function mount(path: string) {
    flushSync(() => {
      root.render(
        <MemoryRouter initialEntries={[path]}>
          <Routes>
            <Route path="/settings" element={<SettingsPage />}>
              <Route path="api-mcp" element={<div>api-mcp-pane</div>} />
              <Route path="email" element={<div>email-pane</div>} />
              <Route path="branding" element={<NeverLoads />} />
            </Route>
          </Routes>
        </MemoryRouter>,
      )
    })
  }

  const tab = (label: string) =>
    Array.from(container.querySelectorAll<HTMLElement>('[role="tab"]')).find(t => t.textContent === label)!

  it('the tab row scrolls sideways only, with its scrollbar hidden', () => {
    mount('/settings/api-mcp')
    const list = container.querySelector('[role="tablist"]')!
    const cls = list.className.split(/\s+/)
    expect(cls).toContain('overflow-x-auto')
    expect(cls).toContain('overflow-y-hidden')
    expect(cls).toContain('[scrollbar-width:none]')
    expect(cls).toContain('[&::-webkit-scrollbar]:hidden')
    // The 1px negative margin that overflowed the row (and made it scroll up and down) is gone.
    for (const t of container.querySelectorAll('[role="tab"]')) expect(t.className).not.toMatch(/-mb-px/)
  })

  it('preloads every visible tab once the page is idle', () => {
    mount('/settings/api-mcp')
    expect(preload.idle).toHaveBeenCalledTimes(1)
    expect(preload.idle.mock.calls[0][0]).toEqual([
      'models', 'api-mcp', 'integrations', 'secrets', 'phone-app', 'workspaces', 'branding', 'email', 'notifications', 'browser', 'knowledge-search', 'full-auto',
    ])
  })

  it('preloads a tab as soon as it is hovered or focused', () => {
    mount('/settings/api-mcp')
    // jsdom has no PointerEvent; React derives onPointerEnter from a bubbling pointerover.
    flushSync(() => tab('Branding').dispatchEvent(new MouseEvent('pointerover', { bubbles: true, relatedTarget: document.body })))
    expect(preload.tab.mock.calls.map(c => c[0])).toContain('branding')
    flushSync(() => tab('Email').focus())
    const keys = preload.tab.mock.calls.map(c => c[0])
    expect(keys).toContain('branding')
    expect(keys).toContain('email')
  })

  it('switches straight to a tab whose code is loaded: no skeleton', async () => {
    mount('/settings/api-mcp')
    flushSync(() => tab('Email').click())
    await vi.waitFor(() => expect(container.textContent).toContain('email-pane'))
    expect(tab('Email').getAttribute('aria-selected')).toBe('true')
    expect(container.querySelector('[data-testid="settings-tab-skeleton"]')).toBeNull()
  })

  it('selects a tab whose code is still loading at once, with a skeleton under the tabs, never a frozen page', () => {
    mount('/settings/api-mcp')
    flushSync(() => tab('Branding').click())
    // Selected and skeleton drawn in the same frame, while the router still waits on the code.
    expect(tab('Branding').getAttribute('aria-selected')).toBe('true')
    expect(preload.tab).toHaveBeenCalledWith('branding')
    expect(container.querySelector('[data-testid="settings-tab-skeleton"]')).not.toBeNull()
    // The header and the tab row stay on screen.
    expect(container.textContent).toContain('Logo, colors, and name shown across the app.')
    expect(container.querySelector('[role="tablist"]')).not.toBeNull()
    expect(container.textContent).not.toContain('api-mcp-pane')
  })

  it('a deep link to a tab whose code is loading keeps the header and tabs, with a skeleton under them', () => {
    mount('/settings/branding')
    expect(container.querySelector('[role="tablist"]')).not.toBeNull()
    expect(tab('Branding').getAttribute('aria-selected')).toBe('true')
    expect(container.querySelector('[data-testid="settings-tab-skeleton"]')).not.toBeNull()
    expect(container.textContent).toContain('Logo, colors, and name shown across the app.')
  })

  it('drops the pending tab when the URL moves somewhere else before its code lands (e.g. Back)', async () => {
    mount('/settings/api-mcp')
    flushSync(() => tab('Branding').click())
    expect(container.querySelector('[data-testid="settings-tab-skeleton"]')).not.toBeNull()
    flushSync(() => tab('Email').click())
    await vi.waitFor(() => expect(container.textContent).toContain('email-pane'))
    expect(tab('Email').getAttribute('aria-selected')).toBe('true')
    expect(container.querySelector('[data-testid="settings-tab-skeleton"]')).toBeNull()
  })
})
