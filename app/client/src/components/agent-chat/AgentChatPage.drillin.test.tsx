import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter, Routes, Route, useLocation, useNavigate, type Location } from 'react-router-dom'
import { emptyWorkView } from './botHeaderTestUtils'

/* obj 902375 — the Bots page drills in below 1280px.

   Operator (2026-12-05) on his phone, Surface Duo and iPad: with the left sidebar,
   the bot list beside the chat was three columns and too tight. Like a phone
   chat app, picking a bot now gives the chat the page and hides the list, with
   a clear Back; the URL names the bot (/chat/<slug>), so a link opens it and
   the browser's Back returns to the list. From 1280px (`xl:`) list and chat sit
   side by side, and the list can be hidden with one toggle (kept per browser).

   jsdom does no layout, so the widths are asserted through the classes that
   decide them: below xl a hidden pane carries `hidden` and no `xl:block`
   escape; the real-browser screenshots are in tests/smoke/drill-in/.

   obj 902575: the escape is now `split:` (lib/foldLayout.queries.ts
   LIST_SPLIT_QUERY): 1280px as before, or any landscape window from 840px
   (an unfolded foldable, an iPad on its side). */

vi.mock('../../context/AuthContext', () => ({
  useAuth: () => ({ user: { id: 2, username: 'jordan', role: 'admin' }, loading: false }),
}))

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = false
Element.prototype.scrollTo = function scrollTo() {}

async function until(ok: () => boolean, max = 300) {
  for (let i = 0; i < max && !ok(); i++) await new Promise(r => setTimeout(r, 0))
  expect(ok(), 'rendered').toBe(true)
}

const bot = (slug: string, name: string) => ({
  slug, name, description: `${name} does things.`, avatar: name.slice(0, 2).toUpperCase(), colour: 'green',
  knowledge_folders: [], tools: ['search'], model: null, provider: null,
  version: '1.0.0', author: 'Operation Kit', source: 'file', answered_by: { id: 'demo', model: 'scripted' },
})
const BOTS = [bot('alpha', 'Alpha'), bot('beta', 'Beta')]
const thread = (slug: string) => ({
  messages: [
    { id: 1, role: 'assistant', content: `Hello from ${slug}`, provider: 'demo', model: 'scripted', tool_name: null, meta: null, created_at: '2026-12-05 09:00:01' },
  ],
  drafts: [],
  cards: [],
})

let root: Root
let host: HTMLDivElement
let where: Location
let go: (delta: number) => void

function Probe() {
  where = useLocation()
  const navigate = useNavigate()
  go = d => { void navigate(d) }
  return null
}

async function mount(entries: string[], index = entries.length - 1) {
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  const { AgentChatPage } = await import('./AgentChatPage')
  root.render(
    <MemoryRouter initialEntries={entries} initialIndex={index}>
      <Probe />
      <Routes>
        <Route path="/chat" element={<AgentChatPage />} />
        <Route path="/chat/:slug" element={<AgentChatPage />} />
        <Route path="*" element={<p>elsewhere</p>} />
      </Routes>
    </MemoryRouter>,
  )
  await until(() => !!host.querySelector('[data-testid="chat-page"]'))
}

const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200, headers: { 'Content-Type': 'application/json' } })
const list = () => host.querySelector('[data-testid="bots-list"]') as HTMLElement
const detail = () => host.querySelector('[data-testid="bots-detail"]') as HTMLElement
const conversation = (name: string) => host.querySelector(`section[aria-label="Conversation with ${name}"]`)
const rowButton = (slug: string) => host.querySelector(`nav[aria-label="Agents"] li[data-bot="${slug}"] button`) as HTMLButtonElement
const back = () => host.querySelector('[data-testid="bots-back"]') as HTMLButtonElement
const toggle = () => host.querySelector('[data-testid="bots-list-toggle"]') as HTMLButtonElement
const cls = (el: Element) => el.className.split(/\s+/)
/** The pane is off screen below 1280px. */
const hiddenNarrow = (el: Element) => cls(el).includes('hidden')
/** The pane comes back from 1280px. */
const shownWide = (el: Element) => !cls(el).includes('hidden') || cls(el).includes('split:block')

beforeEach(() => {
  try { window.localStorage.clear() } catch { /* no storage */ }
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET'
    if (url === '/api/agent-chat/agents') return json({ agents: BOTS, demo: false, providers: { demo: true }, default_provider: null })
    const m = url.match(/^\/api\/agent-chat\/agents\/([^/]+)\/messages$/)
    if (m && method === 'GET') return json(thread(decodeURIComponent(m[1])))
    if (url.endsWith('/threads')) return json({ threads: [], max_open: 5 })
    const w = url.match(/^\/api\/agent-chat\/agents\/([^/]+)\/work$/)
    if (w) return json(emptyWorkView(w[1]))
    return json({})
  }))
})

afterEach(() => {
  root.unmount()
  host.remove()
  vi.unstubAllGlobals()
})

describe('Bots drill-in below 1280px (obj 902375)', () => {
  it('with no bot open the list has the page and the chat pane waits for the wide layout', async () => {
    await mount(['/chat'])
    expect(hiddenNarrow(list())).toBe(false)
    expect(hiddenNarrow(detail())).toBe(true)
    expect(shownWide(detail())).toBe(true)
  })

  it('picking a bot opens its chat full-width, hides the list and puts the bot in the URL', async () => {
    await mount(['/chat'])
    rowButton('beta').click()
    await until(() => !!conversation('Beta'))
    expect(where.pathname).toBe('/chat/beta')
    expect(hiddenNarrow(list())).toBe(true)
    expect(shownWide(list())).toBe(true)
    expect(hiddenNarrow(detail())).toBe(false)
    // A clear Back: the word, not only an arrow; gone from 1280px.
    expect(back().textContent?.trim()).toBe('Back')
    expect(back().getAttribute('aria-label')).toBe('Back to all agents')
    expect(cls(back())).toContain('split:hidden')
  })

  it('Back returns to the list by popping the entry the pick added', async () => {
    await mount(['/start', '/chat'], 1)
    rowButton('alpha').click()
    await until(() => !!conversation('Alpha'))
    back().click()
    await until(() => where.pathname === '/chat')
    await until(() => !hiddenNarrow(list()))
    expect(conversation('Alpha')).toBeNull()
    // Popped, not pushed: one more browser Back leaves the page.
    go(-1)
    await until(() => where.pathname === '/start')
  })

  it("the browser's Back from a chat returns to the list", async () => {
    await mount(['/chat'])
    rowButton('beta').click()
    await until(() => !!conversation('Beta'))
    go(-1)
    await until(() => where.pathname === '/chat')
    await until(() => !hiddenNarrow(list()))
    expect(hiddenNarrow(detail())).toBe(true)
  })

  it('a link to /chat/<slug> opens that chat; Back then shows the list without a new history entry', async () => {
    await mount(['/start', '/chat/alpha'], 1)
    await until(() => !!conversation('Alpha'))
    expect(hiddenNarrow(list())).toBe(true)
    back().click()
    await until(() => where.pathname === '/chat')
    await until(() => !hiddenNarrow(list()))
    go(-1)
    await until(() => where.pathname === '/start')
  })

  it('opening and closing the Work panel keeps Back meaning "the list" (obj 902441)', async () => {
    await mount(['/chat'])
    rowButton('alpha').click()
    await until(() => !!conversation('Alpha'))
    const chip = host.querySelector('[data-testid="bot-work-chip"]') as HTMLButtonElement
    expect(chip, 'Work chip').toBeTruthy()
    chip.click()
    await until(() => where.search.includes('view=') && !!host.querySelector('[data-testid="work-panel-back"]'))
    // The panel's own Back pops the entry it pushed: the chat, not the list.
    ;(host.querySelector('[data-testid="work-panel-back"]') as HTMLButtonElement).click()
    await until(() => where.pathname === '/chat/alpha' && where.search === '')
    back().click()
    await until(() => where.pathname === '/chat' && where.search === '')
  })

  it("the browser's Back closes an open Work panel and keeps the chat (obj 902441)", async () => {
    await mount(['/chat'])
    rowButton('alpha').click()
    await until(() => !!conversation('Alpha'))
    ;(host.querySelector('[data-testid="bot-work-chip"]') as HTMLButtonElement).click()
    await until(() => !!host.querySelector('[data-testid="bot-work-panel"]'))
    go(-1)
    await until(() => !host.querySelector('[data-testid="bot-work-panel"]'))
    expect(where.pathname).toBe('/chat/alpha')
  })
})

describe('Bots on a wide screen (1280px and up)', () => {
  it('Hide bot list hides the list beside the chat; Show bot list brings it back, and the choice is kept', async () => {
    await mount(['/chat/alpha'])
    await until(() => !!conversation('Alpha'))
    expect(cls(toggle())).toEqual(expect.arrayContaining(['hidden', 'split:inline-flex']))
    expect(toggle().getAttribute('aria-label')).toBe('Hide agent list')
    expect(shownWide(list())).toBe(true)
    toggle().click()
    await until(() => toggle().getAttribute('aria-label') === 'Show agent list')
    expect(shownWide(list())).toBe(false)
    expect(toggle().getAttribute('aria-expanded')).toBe('false')
    expect(window.localStorage.getItem('cc-bot-list-collapsed')).toBe('1')
    toggle().click()
    await until(() => toggle().getAttribute('aria-label') === 'Hide agent list')
    expect(shownWide(list())).toBe(true)
    expect(window.localStorage.getItem('cc-bot-list-collapsed')).toBe('0')
  })

  it('a hidden list stays hidden after a reload', async () => {
    window.localStorage.setItem('cc-bot-list-collapsed', '1')
    await mount(['/chat/alpha'])
    await until(() => !!conversation('Alpha'))
    expect(shownWide(list())).toBe(false)
    expect(toggle().getAttribute('aria-label')).toBe('Show agent list')
  })
})
