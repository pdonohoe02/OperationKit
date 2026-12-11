// @vitest-environment jsdom
/**
 * obj 902808: Layout keyboard viewport & scroll stability.
 *
 * - Container mode pins window scroll to (0, 0) while the phone keyboard is
 *   open AND restores (0, 0) after keyboard dismissal (fixing iOS Safari
 *   post-keyboard offset drift).
 * - Intentional pinch-zoom (visualViewport.scale > 1.02) is never fought by
 *   scrollTo(0, 0).
 * - Page-scroll mode never overrides shell height or window scroll.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { flushSync } from 'react-dom'
import { Layout } from './Layout'

const keyboardState = vi.hoisted(() => ({ current: { touch: true, open: false, height: null as number | null } }))

vi.mock('../hooks/useOnScreenKeyboard', async () => {
  const actual = await vi.importActual<typeof import('../hooks/useOnScreenKeyboard')>('../hooks/useOnScreenKeyboard')
  return { ...actual, useOnScreenKeyboard: () => keyboardState.current }
})
vi.mock('../context/AuthContext', () => ({ useAuth: () => ({ user: { id: 1, username: 'admin', role: 'admin', workspaces: [] }, logout: vi.fn() }) }))
vi.mock('../context/nav', () => ({ useNavigate: () => vi.fn() }))
vi.mock('../preview/BoardShell', () => ({ useBoardTheme: () => ({ theme: 'light', toggleTheme: vi.fn() }) }))
vi.mock('../hooks/useWorkspaces', () => ({
  useWorkspaces: () => ({ workspaces: [], slugs: [], labelOf: (s: string) => s, shortOf: (s: string) => s, loading: false, refresh: async () => {} }),
}))
vi.mock('./lazy-overlays', () => ({ CommandPalette: () => null }))
vi.mock('./AlertBell', () => ({ AlertBell: () => null }))
vi.mock('./UsageChip', () => ({ UsageChip: () => null }))
vi.mock('./decisions/NeedsYouBadge', () => ({ NeedsYouBadge: () => null, useNeedsYouCount: () => ({ count: 0, refresh: async () => {} }) }))
vi.mock('./decisions/NeedsYouLiveSocket', () => ({ NeedsYouLiveSocket: () => null }))
vi.mock('./loops/loops-api', () => ({ useLoopsSummary: () => ({ summary: null, enabled: false }) }))
vi.mock('../hooks/useAlertsFeed', () => ({ AlertsFeedProvider: ({ children }: { children: React.ReactNode }) => <>{children}</> }))
vi.mock('../hooks/useTodayUsage', () => ({ TodayUsageProvider: ({ children }: { children: React.ReactNode }) => <>{children}</> }))

describe('Layout — mobile keyboard viewport scroll reset & zoom safety (obj 902808)', () => {
  let host: HTMLElement
  let root: Root
  let scrollToSpy: ReturnType<typeof vi.fn>
  let vvState: { scale: number; offsetTop: number; offsetLeft: number; listeners: Map<string, Set<() => void>> }

  beforeEach(() => {
    keyboardState.current = { touch: true, open: false, height: null }
    scrollToSpy = vi.fn()
    Object.defineProperty(window, 'scrollTo', { value: scrollToSpy, configurable: true })
    Object.defineProperty(window, 'scrollY', { value: 0, configurable: true, writable: true })
    Object.defineProperty(window, 'scrollX', { value: 0, configurable: true, writable: true })
    vvState = { scale: 1, offsetTop: 0, offsetLeft: 0, listeners: new Map() }
    const vv = {
      get scale() { return vvState.scale },
      get offsetTop() { return vvState.offsetTop },
      get offsetLeft() { return vvState.offsetLeft },
      addEventListener: (t: string, l: () => void) => {
        if (!vvState.listeners.has(t)) vvState.listeners.set(t, new Set())
        vvState.listeners.get(t)!.add(l)
      },
      removeEventListener: (t: string, l: () => void) => { vvState.listeners.get(t)?.delete(l) },
    }
    Object.defineProperty(window, 'visualViewport', { value: vv, configurable: true })
    host = document.createElement('div')
    document.body.appendChild(host)
    root = createRoot(host)
  })

  afterEach(() => {
    flushSync(() => root.unmount())
    host.remove()
    vi.restoreAllMocks()
  })

  const renderLayout = (pageScroll = false) => {
    flushSync(() =>
      root.render(
        <Layout selectedWorkspaces={[]} onWorkspacesChange={() => {}} pageScroll={pageScroll}>
          <div>content</div>
        </Layout>,
      ),
    )
  }

  it('pins scroll while keyboard is open and resets residual iOS offset when keyboard closes', () => {
    keyboardState.current = { touch: true, open: true, height: 500 }
    vvState.offsetTop = 140
    renderLayout(false)
    expect(scrollToSpy).toHaveBeenCalledWith(0, 0)

    scrollToSpy.mockClear()
    // Keyboard dismisses while iOS leaves residual scrollY / offsetTop
    keyboardState.current = { touch: true, open: false, height: null }
    ;(window as unknown as { scrollY: number }).scrollY = 120
    vvState.offsetTop = 120
    renderLayout(false)
    expect(scrollToSpy).toHaveBeenCalledWith(0, 0)
  })

  it('does not fight intentional pinch-zoom (scale > 1.02) on keyboard open or close', () => {
    vvState.scale = 1.5
    vvState.offsetTop = 200
    keyboardState.current = { touch: true, open: true, height: 480 }
    renderLayout(false)
    expect(scrollToSpy).not.toHaveBeenCalled()

    keyboardState.current = { touch: true, open: false, height: null }
    renderLayout(false)
    expect(scrollToSpy).not.toHaveBeenCalled()
  })

  it('leaves pageScroll routes completely untouched', () => {
    keyboardState.current = { touch: true, open: true, height: 500 }
    vvState.offsetTop = 180
    renderLayout(true)
    expect(scrollToSpy).not.toHaveBeenCalled()
    const shell = host.querySelector('[data-scroll-mode="page"]') as HTMLElement
    expect(shell.style.height).toBe('')
  })
})
