/* obj 902575 — the bot header in a narrow chat pane (a foldable's outer screen, ~300px
   beside its nav rail; ~470px beside the agent list on an unfolded foldable).

   Operator's screenshot: "< Back", the "OK" avatar, the name squeezed to ONE letter
   ("O" for Operation Kit Dev), a "Full access · operationkit" pill and "…". In a
   pane below 480px Back is now the chevron alone, Full access is its shield icon, and the
   name block never gets narrower than ~10 letters; a longer name ends in an
   ellipsis and a tap (or the title) shows all of it.

   The rules are CSS container queries on the PANE width (index.css). jsdom does no
   layout and no container queries, so the classes and the CSS rules are asserted; real-browser screenshots at 350×720, 390×844 and 1024×720 are in
   tests/smoke/calm-902575-duo-layouts/. */
import { describe, it, expect, afterEach } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { flushSync } from 'react-dom'
import { ConversationHeader, CHIPS_INLINE_PX, NARROW_HEADER_PX, type ConversationHeaderProps } from './ConversationHeader'
import type { ChatAgentInfo } from './types'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const agent = {
  slug: 'operation-kit-dev', name: 'Operation Kit Dev', description: '', avatar: 'OK', colour: 'green',
  knowledge_folders: [], tools: [], model: null, provider: null, version: null, author: 'Operation Kit', source: 'file',
  answered_by: { id: 'demo', model: 'scripted' },
  full_access: { workspaces: [{ workspace: 'operationkit', expires_at: null }] },
} as unknown as ChatAgentInfo

const noop = () => {}
const props = (over: Partial<ConversationHeaderProps> = {}): ConversationHeaderProps => ({
  agent, compact: false, sheetOpen: false, listCollapsed: false, onToggleList: noop, onBack: noop,
  needsYou: 1, readyForReview: 0, needsOpen: false, onToggleNeeds: noop, workOpen: false, workLabel: '2 loops · 5 runs',
  loopsOn: true, onPanel: noop, hasToolCatalog: true,
  spokenSupported: false, spokenOn: false, onToggleSpoken: noop, infoOpen: false, onToggleInfo: noop,
  threads: [], onOpenSide: noop, canClear: true, onClear: noop, ...over,
})

let root: Root
let host: HTMLDivElement
function mount(p: ConversationHeaderProps) {
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  flushSync(() => root.render(<ConversationHeader {...p} />))
}
afterEach(() => { if (!host) return; flushSync(() => root.unmount()); host.remove(); host = undefined as unknown as HTMLDivElement })
const q = (sel: string) => host.querySelector(sel) as HTMLElement | null
const cls = (el: Element | null) => (el?.className ?? '').toString().split(/\s+/)

describe('bot header below 420px (obj 902575)', () => {
  it('the rules are container queries on the chat pane (480px / 640px), in index.css', () => {
    expect(NARROW_HEADER_PX).toBe(480)
    expect(CHIPS_INLINE_PX).toBe(640)
    const css = readFileSync(resolve(process.cwd(), 'src/index.css'), 'utf8') // vitest runs in app/client
    expect(css).toMatch(/\.bot-header-box \{ container: bot-header \/ inline-size; \}/)
    const block = (px: number) => {
      const head = `@container bot-header (max-width: ${px - 1}.98px) {`
      expect(css).toContain(head)
      return css.slice(css.indexOf(head) + head.length)
    }
    expect(block(NARROW_HEADER_PX)).toMatch(/^[^}]*\.bot-header-back-label \{[^}]*clip: rect\(0, 0, 0, 0\)/)
    expect(block(NARROW_HEADER_PX)).toMatch(/\.bot-header-access-full \{ display: none; \}\s*\.bot-header-access-icon \{ display: inline-flex; \}/)
    expect(block(CHIPS_INLINE_PX)).toMatch(/^[^@]*\.bot-header-chips \{ order: 9999; flex-basis: 100%;/)
    mount(props())
    expect(q('[data-testid="bot-header"]')!.parentElement!.className).toContain('bot-header-box')
  })

  it('Back is the chevron alone in a narrow pane, still named for screen readers', () => {
    mount(props())
    const back = q('[data-testid="bots-back"]')!
    expect(back.getAttribute('aria-label')).toBe('Back to all agents')
    expect(back.querySelector('svg')).not.toBeNull()
    expect(cls(q('[data-testid="bots-back-label"]'))).toContain('bot-header-back-label')
  })

  it('Full access: the pill in a wide pane, only its shield (with the full sentence as its name) in a narrow one', () => {
    mount(props())
    const badges = host.querySelectorAll('[data-full-access-badge]')
    expect(badges).toHaveLength(2)
    const pill = badges[0] as HTMLElement
    expect(pill.textContent).toContain('Full access · operationkit')
    expect(cls(pill)).toContain('bot-header-access-full')
    const icon = q('[data-testid="bot-header-access-icon"]')!
    expect(icon.getAttribute('role')).toBe('img')
    expect(icon.getAttribute('aria-label')).toBe('Full access in operationkit')
    expect(cls(icon)).toContain('bot-header-access-icon')
    expect(icon.textContent).toBe('')
  })

  it('no Full access: neither the pill nor the shield', () => {
    mount(props({ agent: { ...agent, full_access: { workspaces: [] } } as unknown as ChatAgentInfo }))
    expect(host.querySelectorAll('[data-full-access-badge]')).toHaveLength(0)
    expect(q('[data-testid="bot-header-access-icon"]')).toBeNull()
  })

  it('the name has priority: a minimum width, an ellipsis, never cut to one letter, the whole name on tap and in the title', () => {
    mount(props())
    const block = q('[data-testid="bot-header-name"]')!
    expect(cls(block)).toEqual(expect.arrayContaining(['flex-1', 'min-w-[6.5rem]']))
    const title = q('[data-testid="bot-header-title"]') as HTMLButtonElement
    expect(title.closest('h2')).not.toBeNull()
    expect(title.textContent).toBe('Operation Kit Dev')
    expect(title.getAttribute('title')).toBe('Operation Kit Dev')
    expect(cls(title)).toContain('truncate')
    expect(title.getAttribute('aria-expanded')).toBe('false')
    flushSync(() => title.click())
    expect(title.getAttribute('aria-expanded')).toBe('true')
    expect(cls(title)).not.toContain('truncate')
    expect(cls(title)).toEqual(expect.arrayContaining(['whitespace-normal', 'break-words']))
    flushSync(() => title.click())
    expect(cls(title)).toContain('truncate')
  })

  it('the chips carry the class that gives them their own row in a narrow pane; More stays in the header', () => {
    mount(props())
    const chips = q('[data-testid="bot-header-chips"]')!
    expect(cls(chips)).toContain('bot-header-chips')
    expect(chips.textContent).toContain('1 needs you')
    expect(chips.textContent).toContain('2 loops · 5 runs')
    expect(chips.querySelector('[data-full-access-badge]')).toBeNull()
    expect(q('[data-testid="bot-header-more"]')).not.toBeNull()
  })

  it('Back and the list toggle follow the `split:` breakpoint (list beside chat at 1024×720 landscape)', () => {
    mount(props())
    expect(cls(q('[data-testid="bots-back"]'))).toContain('split:hidden')
    expect(cls(q('[data-testid="bots-list-toggle"]'))).toEqual(expect.arrayContaining(['hidden', 'split:inline-flex']))
  })
})
