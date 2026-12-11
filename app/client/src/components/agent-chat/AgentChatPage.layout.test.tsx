import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter, Routes, Route, useLocation, type Location } from 'react-router-dom'
import { resetLoopsEnabledForTest } from '../loops/loops-api'
import { emptyWorkView, openHeaderMenu, pickHeaderMenuItem } from './botHeaderTestUtils'

/* obj 902441 — the bot chat view, reimagined.

   Operator (2026-12-06) on Bots › Operation Kit Dev: two tab rows under the header
   (Chat / Loops / Runs / Setup, then Main / Card wakes / side threads) made the
   chat feel like a control panel, and the header said "1 needs you" while a
   pill said "4 need you". Now:
     - the header is the ONLY control strip: Back, the bot, its access badge,
       ONE Needs-you chip, a "N loops · N runs" Work chip, and a ⋯ menu (Settings,
       read aloud / Mute, How to use, side threads, Clear; Bot messages left
       the menu in obj 902560);
     - the conversation fills the rest, composer at the bottom;
     - card wakes fold into one quiet row; side threads are inline links;
     - Loops + Runs are one Work panel: a drawer from 1280px, a full-screen sheet
       with Back below it (the Feed pattern of PR #1052);
     - old links (?tab=loops|runs|setup|card-wakes, ?thread_id=) still land.
   jsdom does no layout, so widths are asserted through the classes that decide
   them, and the phone / Duo / tablet case through the drill-in media query. */

vi.mock('../../context/AuthContext', () => ({
  useAuth: () => ({ user: { id: 2, username: 'jordan', role: 'admin' }, loading: false }),
}))

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = false
Element.prototype.scrollTo = function scrollTo() {}

async function until(ok: () => boolean, max = 300) {
  for (let i = 0; i < max && !ok(); i++) await new Promise(r => setTimeout(r, 0))
  expect(ok(), 'rendered').toBe(true)
}
const settle = async (n = 20) => { for (let i = 0; i < n; i++) await new Promise(r => setTimeout(r, 0)) }

const BOT = {
  slug: 'alpha', name: 'Alpha', description: 'Alpha does things.', avatar: 'AL', colour: 'green',
  knowledge_folders: [], tools: ['search'], model: null, provider: null,
  version: '1.0.0', author: 'Operation Kit', source: 'file', answered_by: { id: 'demo', model: 'scripted' },
}
const at = (m: number) => `2026-12-06 10:${String(m).padStart(2, '0')}:00`
const message = (id: number, role: string, content: string, meta: Record<string, unknown> | null = null) => ({
  id, role, content, provider: role === 'assistant' ? 'demo' : null, model: null, tool_name: null, meta, created_at: at(id),
})
const MAIN = {
  messages: [
    message(1, 'user', 'What happened overnight?'),
    message(2, 'assistant', 'Closed out card #10.', { kind: 'card_wake_reply', objective_id: 10 }),
    message(3, 'assistant', 'Closed out card #11.', { kind: 'card_wake_reply', objective_id: 11 }),
    message(4, 'error', 'Card wake for #12 failed.', { kind: 'card_wake_failed', ok: false }),
    message(5, 'assistant', 'Here is the summary.'),
  ],
  drafts: [], cards: [],
}
const THREADS = {
  threads: [
    { id: 55, title: 'Card wakes', pinned: true, archived: false, last_active_at: at(4), created_at: '2026-11-01 00:00:00', updated_at: at(4), message_count: 4987 },
    { id: 56, title: 'Research', pinned: false, archived: false, last_active_at: at(30), created_at: at(1), updated_at: at(30), message_count: 3 },
  ],
  max_open: 5,
}
const LANES: Record<string, unknown> = {
  '55': { messages: [message(40, 'assistant', 'wake lane: handled card #10')], drafts: [], cards: [] },
  '56': { messages: [message(41, 'user', 'research lane text')], drafts: [], cards: [] },
}
// Operator's numbers: 4 cards in Needs you, 3 of them only waiting for a review sign-off.
const STATUS = {
  bots: { alpha: { slug: 'alpha', state: 'waiting', line: 'Needs you on #12', focus_id: 12, counts: { running: 2, review: 3, queued: 1, done: 0, needs_you: 4, review_only: 3 } } },
  needs_you_total: 4,
  review_only_total: 3,
}
const SUMMARY = {
  workspace: null, counts: { needs_you: 1, stuck: 0, working: 2, review: 1, closed: 0, dropped: 0 }, needs_person: 2, active: 4, truncated: false,
  by_owner: { alpha: { active: 4, needs_you: 1, review: 1, closed: 0 } },
}

let root: Root
let host: HTMLDivElement
let where: Location
let drill = false
let calls: string[] = []
let workView: ReturnType<typeof emptyWorkView> = emptyWorkView('alpha')

function Probe() {
  where = useLocation()
  return null
}

async function mount(path: string) {
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  const { AgentChatPage } = await import('./AgentChatPage')
  root.render(
    <MemoryRouter initialEntries={[path]}>
      <Probe />
      <Routes>
        <Route path="/chat" element={<AgentChatPage />} />
        <Route path="/chat/:slug" element={<AgentChatPage />} />
      </Routes>
    </MemoryRouter>,
  )
  await until(() => !!host.querySelector('section[aria-label="Conversation with Alpha"]'))
  await settle()
}

const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { 'Content-Type': 'application/json' } })
const q = <T extends Element = HTMLElement>(sel: string) => host.querySelector<T>(sel)
const cls = (el: Element | null) => (el?.getAttribute('class') ?? '').split(/\s+/)
const section = () => q('section[aria-label="Conversation with Alpha"]')!
const header = () => q('[data-testid="bot-header"]')!
const workPanel = () => q('[data-testid="bot-work-panel"]')
const sidePane = () => q('[data-testid="reply-thread-panel"][data-kind="side"]')

beforeEach(() => {
  drill = false
  calls = []
  workView = emptyWorkView('alpha')
  resetLoopsEnabledForTest()
  vi.stubGlobal('WebSocket', class { close() {} send() {} readyState = 0 })
  vi.stubGlobal('matchMedia', (query: string) => ({
    media: query,
    // Phone, iPhone Duo and tablet widths are all below 1280px: the drill-in query.
    matches: /max-width:\s*1279px/.test(query) ? drill : false,
    addEventListener() {}, removeEventListener() {},
  }))
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    calls.push(url)
    if (url === '/api/agent-chat/agents') {
      return json({
        agents: [BOT], demo: false, providers: { demo: true }, default_provider: null,
        tool_catalog: [{ name: 'search', label: 'Search', description: 'Search notes.', group: 'knowledge' }],
        model_suggestions: { demo: ['scripted'] }, web: { available: false, backends: [] },
      })
    }
    if (url === '/api/agent-chat/bot-status') return json(STATUS)
    if (url === '/api/loops/status') return json({ enabled: true })
    if (url.startsWith('/api/loops/summary')) return json(SUMMARY)
    if (url.startsWith('/api/loops?')) return json({ loops: [], next_before: null })
    if (url.endsWith('/threads')) return json(THREADS)
    if (url.endsWith('/work')) return json(workView)
    if (url.includes('/agents/alpha/activity')) {
      return json({ slug: 'alpha', high_agency: false, workspaces: ['ops'], summary: { since: at(0), wakes: 0, shipped: [], spent_usd: 0, next: { next_wake_at: null, queued: [], needs_you: 0 } }, entries: [], items: [] })
    }
    const lane = url.match(/\/messages\?thread_id=(\d+)$/)
    if (lane) return json(LANES[lane[1]] ?? { messages: [], drafts: [], cards: [] })
    if (url.endsWith('/agents/alpha/messages')) return json(MAIN)
    return json({})
  }))
})

afterEach(() => {
  root.unmount()
  host.remove()
  vi.unstubAllGlobals()
})

describe('one header strip, chat fills the screen', () => {
  it('has no tab rows: no view tabs, no lane strip, no tablist anywhere in the conversation', async () => {
    await mount('/chat/alpha')
    expect(q('[data-testid="bot-view-tabs"]')).toBeNull()
    expect(q('[data-testid="lane-strip"]')).toBeNull()
    expect(section().querySelector('[role="tablist"]')).toBeNull()
    expect(section().textContent).not.toContain('+ Side thread')
    // Header → conversation directly: the message list and the composer are the rest of the page.
    const column = q('[data-testid="chat-column"]')!
    expect(column.firstElementChild?.getAttribute('data-testid')).toBe('chat-message-list')
    expect(column.lastElementChild?.tagName).toBe('FORM')
    expect(column.lastElementChild?.querySelector('#agent-chat-input')).not.toBeNull()
  })

  it('the header holds Back, the bot, ONE Needs-you chip, the Work chip and the ⋯ menu', async () => {
    await mount('/chat/alpha')
    const h = header()
    expect(h.querySelector('[data-testid="bots-back"]')).not.toBeNull()
    expect(h.querySelector('h2')!.textContent).toBe('Alpha')
    expect(q('[data-testid="bot-needs-you-chip"]')!.textContent).toBe('1 needs you')
    expect(q('[data-testid="bot-work-chip"]')!.textContent).toBe('4 loops · 6 runs')
    // One Needs-you count on the screen: the old "N need you" pill and the loop subtitle are gone.
    expect(h.textContent!.match(/needs? you/g)).toHaveLength(1)
    expect(q('[data-testid="bot-header-loops"]')).toBeNull()
    // The ⋯ menu holds the rest.
    const items = await openHeaderMenu(host)
    expect(items).toEqual(expect.arrayContaining(['Settings', 'How to use Alpha', 'Clear conversation']))
    // obj 902560: "Setup" is now "Settings", and the bot-to-bot threads are not in the menu.
    for (const gone of ['Setup', 'Bot messages', 'Agent messages', 'Hide agent messages']) expect(items).not.toContain(gone)
    // Side threads are reachable from it too.
    expect(items.some(i => i.startsWith('Card wakes'))).toBe(true)
    expect(items.some(i => i.startsWith('Research'))).toBe(true)
  })

  it('the Needs-you chip counts cards that need you (4 minus 3 review sign-offs), opens what needs you, and "All runs" opens Runs', async () => {
    await mount('/chat/alpha')
    const chip = q<HTMLButtonElement>('[data-testid="bot-needs-you-chip"]')!
    expect(chip.getAttribute('title')).toBe('3 more ready for your review')
    expect(chip.getAttribute('aria-expanded')).toBe('false')
    // obj 902452: the chip opens the answerable Needs-you panel above the chat.
    chip.click()
    await until(() => !!q('[data-testid="bot-needs-you-panel"]'))
    expect(chip.getAttribute('aria-expanded')).toBe('true')
    expect(q('[data-testid="chat-message-list"]')).not.toBeNull()
    const allRuns = [...q('[data-testid="bot-needs-you-panel"]')!.querySelectorAll('button')].find(b => b.textContent === 'All runs')!
    allRuns.click()
    await until(() => !!workPanel() && !q('[data-testid="bot-needs-you-panel"]'))
    expect(where.search).toBe('?view=work')
    expect(workPanel()!.getAttribute('data-view')).toBe('work')
    expect(q('[data-testid="work-panel-summary"]')!.textContent).toBe('1 needs you · 3 ready for review')
  })

  it('in Runs, a card there only for its sign-off reads "Ready for your sign-off", not "Needs a decision"', async () => {
    const card = (id: number, review_only: boolean, review_stage: string) => ({
      id, title: `Card ${id}`, status: 'review', workspace: 'ops', group: 'review', pr_url: null, spent_usd: 1, ceiling_usd: 10,
      ceiling_source: 'default:normal', ceiling_is_default: true, needs_you: ['decision'], review_stage, review_only, is_wake: false, updated_at: at(5),
    })
    workView = { ...emptyWorkView('alpha'), groups: { running: [], review: [card(70, true, 'sign_off'), card(71, false, 'review_escalated')], queued: [], done: [] } } as typeof workView
    await mount('/chat/alpha?view=work')
    await until(() => !!q('[data-card="70"]'))
    expect(q('[data-card="70"]')!.textContent).toContain('Ready for your sign-off')
    expect(q('[data-card="70"]')!.textContent).not.toContain('Needs a decision')
    expect(cls(q('[data-card="70"]'))).not.toContain('border-status-human/40')
    expect(q('[data-card="71"]')!.textContent).toContain('Needs a decision')
  })

  it('a bot with nothing needing you shows no Needs-you chip', async () => {
    STATUS.bots.alpha.counts.review_only = 4
    try {
      await mount('/chat/alpha')
      expect(q('[data-testid="bot-needs-you-chip"]')).toBeNull()
      expect(q('[data-testid="bot-work-chip"]')).not.toBeNull()
    } finally {
      STATUS.bots.alpha.counts.review_only = 3
    }
  })
})

describe('card wakes are one quiet row in the timeline', () => {
  it('folds consecutive card wakes into "Alpha handled N card wakes", which expands in place; nothing is deleted', async () => {
    await mount('/chat/alpha')
    const folded = q('[data-testid="folded-card-wakes"]')!
    expect(folded.getAttribute('data-count')).toBe('3')
    expect(folded.textContent).toContain('Alpha handled 3 card wakes')
    expect(folded.textContent).toContain('1 failed')
    // Collapsed: the wakes' own text is not in the conversation.
    const list = q('[data-testid="chat-message-list"]')!
    expect(list.textContent).not.toContain('Closed out card #10.')
    expect(list.textContent).toContain('What happened overnight?')
    expect(list.textContent).toContain('Here is the summary.')
    const toggle = folded.querySelector<HTMLButtonElement>('button[aria-expanded]')!
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    toggle.click()
    await until(() => !!q('[data-testid="folded-card-wakes-list"]'))
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    const shown = q('[data-testid="folded-card-wakes-list"]')!.textContent
    expect(shown).toContain('Closed out card #10.')
    expect(shown).toContain('Closed out card #11.')
    expect(shown).toContain('Card wake for #12 failed.')
    // No card-wake request deletes or rewrites anything.
    expect(calls.every(u => !/DELETE/.test(u))).toBe(true)
  })

  it('"Open the Card wakes thread" opens the full thread in the pane', async () => {
    await mount('/chat/alpha')
    const open = [...q('[data-testid="folded-card-wakes"]')!.querySelectorAll('button')].find(b => b.textContent === 'Open the Card wakes thread')!
    open.click()
    await until(() => !!sidePane() && sidePane()!.textContent!.includes('wake lane: handled card #10'))
    expect(where.search).toBe('?thread=55')
    expect(sidePane()!.textContent).toContain('Card wakes')
  })
})

describe('side threads are inline "N replies" links that open the thread pane', () => {
  it('shows each side thread inline with its reply count; a desktop pane sits beside the chat', async () => {
    await mount('/chat/alpha')
    const research = q('[data-testid="side-thread-link"][data-thread="56"]')!
    expect(research.textContent).toContain('Research')
    expect(research.textContent).toContain('3 replies')
    expect(q('[data-testid="side-thread-link"][data-thread="55"]')!.textContent).toContain('4987 replies')
    ;(research as HTMLButtonElement).click()
    await until(() => !!sidePane())
    expect(cls(sidePane())).toEqual(expect.arrayContaining(['xl:static', 'xl:w-[400px]']))
    expect(cls(q('[data-testid="chat-column"]'))).not.toContain('invisible')
  })

  it('phone / Duo: the pane is full screen with Back, and the chat underneath is hidden but kept', async () => {
    drill = true
    await mount('/chat/alpha')
    ;(q('[data-testid="side-thread-link"][data-thread="56"]') as HTMLButtonElement).click()
    await until(() => !!sidePane())
    expect(cls(sidePane())).toEqual(expect.arrayContaining(['absolute', 'inset-0']))
    expect(cls(header())).toContain('invisible')
    expect(cls(q('[data-testid="chat-column"]'))).toContain('invisible')
    expect(q('#agent-chat-input')).not.toBeNull()
    ;(sidePane()!.querySelector('[data-testid="thread-pane-back"]') as HTMLButtonElement).click()
    await until(() => !sidePane())
    expect(where.search).toBe('')
    expect(cls(header())).not.toContain('invisible')
  })
})

describe('the Work panel: Loops + Runs in one place', () => {
  it('desktop (1280px+): a drawer beside the chat, opened and closed by the Work chip', async () => {
    await mount('/chat/alpha')
    const chip = q<HTMLButtonElement>('[data-testid="bot-work-chip"]')!
    chip.click()
    await until(() => !!workPanel())
    expect(where.search).toBe('?view=loops')
    expect(chip.getAttribute('aria-expanded')).toBe('true')
    expect(cls(workPanel())).toEqual(expect.arrayContaining(['xl:static', 'xl:w-[440px]', 'xl:border-l']))
    expect([...workPanel()!.querySelectorAll('[role="radio"]')].map(r => (r.textContent ?? '').replace(/\d+$/, ''))).toEqual(['Loops', 'Runs', 'Activity'])
    // The conversation stays in view beside it.
    expect(cls(q('[data-testid="chat-column"]'))).not.toContain('invisible')
    expect(cls(header())).not.toContain('invisible')
    chip.click()
    await until(() => !workPanel())
    expect(where.search).toBe('')
  })

  it('phone, iPhone Duo and tablet (below 1280px): a full-screen sheet with Back', async () => {
    drill = true
    await mount('/chat/alpha')
    q<HTMLButtonElement>('[data-testid="bot-work-chip"]')!.click()
    await until(() => !!workPanel())
    expect(cls(workPanel())).toEqual(expect.arrayContaining(['absolute', 'inset-0', 'z-20']))
    const back = q<HTMLButtonElement>('[data-testid="work-panel-back"]')!
    expect(back.textContent).toContain('Back')
    expect(cls(back)).toContain('xl:hidden')
    // The chat is under the sheet, kept (draft and scroll) but hidden from view and focus.
    expect(cls(header())).toContain('invisible')
    expect(cls(q('[data-testid="chat-column"]'))).toContain('invisible')
    back.click()
    await until(() => !workPanel())
    expect(where.pathname).toBe('/chat/alpha')
    expect(where.search).toBe('')
    expect(cls(q('[data-testid="chat-column"]'))).not.toContain('invisible')
  })

  it('Settings opens from the ⋯ menu as its own panel with Back', async () => {
    await mount('/chat/alpha')
    await pickHeaderMenuItem(host, 'Settings')
    await until(() => !!q('[data-testid="bot-setup-panel"]'))
    expect(where.search).toBe('?view=setup')
    expect(q('[data-testid="bot-setup-panel"] h2')!.textContent).toBe('Settings · Alpha')
    // obj 902560: the settings are tabs, one per section; switching shows that section at once.
    const tabs = () => [...document.querySelectorAll<HTMLElement>('[data-testid="bot-setup-panel"] [role="tab"]')]
    const tabNamed = (l: string) => tabs().find(t => t.textContent === l)!
    const shown = () => [...document.querySelectorAll<HTMLElement>('[data-testid="bot-setup-panel"] [role="tabpanel"]')].filter(p => !p.hidden)
    expect(tabs().map(t => t.textContent)).toEqual(expect.arrayContaining(['Model and tools', 'High Agency', 'Card wakes']))
    expect(q('[data-testid="bot-setup-panel"]')!.textContent).not.toContain('Jump to')
    for (const [label, headingId] of [['High Agency', 'high-agency-title-alpha'], ['Card wakes', 'bot-card-wakes-title-alpha']]) {
      tabNamed(label).click()
      await until(() => tabNamed(label).getAttribute('aria-selected') === 'true')
      expect(shown()).toHaveLength(1)
      expect(shown()[0].getAttribute('aria-label')).toBe(label)
      expect(shown()[0].querySelector(`#${headingId}`)?.textContent).toBe(label)
      // The section's own controls are on screen.
      expect(shown()[0].querySelectorAll('button, input, [role="switch"], [role="combobox"]').length).toBeGreaterThan(0)
    }
    ;(q('[data-testid="setup-panel-back"]') as HTMLButtonElement).click()
    await until(() => !q('[data-testid="bot-setup-panel"]'))
    expect(where.search).toBe('')
  })
})

describe('old links still land in the right place', () => {
  const cases: Array<[string, string, () => boolean]> = [
    ['?tab=loops', '?view=loops', () => workPanel()?.getAttribute('data-view') === 'loops'],
    ['?tab=runs', '?view=work', () => workPanel()?.getAttribute('data-view') === 'work'],
    ['?view=work', '?view=work', () => workPanel()?.getAttribute('data-view') === 'work'],
    ['?view=activity', '?view=activity', () => workPanel()?.getAttribute('data-view') === 'activity'],
    ['?tab=setup', '?view=setup', () => !!q('[data-testid="bot-setup-panel"]')],
    ['?tab=card-wakes', '?thread=card-wakes', () => !!sidePane() && sidePane()!.textContent!.includes('wake lane: handled card #10')],
    ['?thread_id=56', '?thread=56', () => !!sidePane() && sidePane()!.textContent!.includes('research lane text')],
    ['?tab=chat', '', () => !workPanel() && !sidePane()],
  ]
  for (const [from, to, opened] of cases) {
    it(`/chat/alpha${from} opens the matching panel (URL becomes /chat/alpha${to})`, async () => {
      await mount(`/chat/alpha${from}`)
      await until(opened)
      await until(() => where.search === to)
    })
  }

  it('a card-wakes link for a bot with no Card wakes thread shows the chat and says so', async () => {
    const real = THREADS.threads
    THREADS.threads = [real[1]]
    try {
      await mount('/chat/alpha?tab=card-wakes')
      await until(() => where.search === '')
      expect(sidePane()).toBeNull()
      expect(host.textContent).toContain('Alpha has no Card wakes thread yet.')
    } finally {
      THREADS.threads = real
    }
  })
})
