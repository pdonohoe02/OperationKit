import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter, Routes, Route } from 'react-router-dom'
import { openHeaderMenu, pickHeaderMenuItem } from './botHeaderTestUtils'

/* obj 900327, flipped by obj 902547 — the user-facing name is "agent" (it was
   "bot"), and the regressions that keep the rename from costing anything.

   Two things are asserted together on purpose, because the risk of a rename is
   exactly that one of them quietly moves:

   1. TERMINOLOGY. Every string a person reads on this page says agent/conversation,
      and says them with the right meaning: an AGENT is the durable identity (one
      agent file), a CONVERSATION is the message history with it. In particular
      nothing on this page offers to create either in place, because it creates
      neither — the one "New agent" button opens the existing create flow, and no
      control may be called "New conversation" (there is one per agent, implicit).
   2. NOTHING ELSE MOVED. Persisted history still renders, the /chat/:slug
      deeplink still resolves, and the /api/agent-chat/* routes are untouched. */

vi.mock('../../context/AuthContext', () => ({
  useAuth: () => ({ user: { id: 2, username: 'jordan', role: 'admin' }, loading: false }),
}))

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = false
Element.prototype.scrollTo = function scrollTo() {}

async function settle(n = 12) {
  for (let i = 0; i < n; i++) await new Promise(r => setTimeout(r, 0))
}
/** Poll for a condition, bounded: a click that navigates (setParams) can commit after a fixed tick count under CI load. */
async function until(ok: () => boolean, max = 400) {
  for (let i = 0; i < max && !ok(); i++) await new Promise(r => setTimeout(r, 0))
  expect(ok(), 'rendered').toBe(true)
}

const BOT = {
  slug: 'demo-assistant', name: 'Personal assistant (demo)', description: 'Inbox and calendar, drafts only.', avatar: 'PA', colour: 'green',
  knowledge_folders: ['demo/personal-assistant'], tools: ['email', 'calendar', 'read_file', 'create_objective'], model: null, provider: null,
  version: '1.0.0', author: 'Operation Kit', source: 'demo', answered_by: { id: 'demo', model: 'scripted' },
}

/** A conversation written BEFORE the rename. Shapes are the stored ones. */
const PERSISTED = {
  messages: [
    { id: 1, role: 'user', content: 'Reply to Priya', provider: null, model: null, tool_name: null, meta: null, created_at: '2026-10-31 09:00:00' },
    { id: 2, role: 'tool', content: 'Drafted email to priya@harbor-coffee.example', provider: 'demo', model: 'scripted', tool_name: 'email_create_draft', meta: { ok: true, draft_id: 7 }, created_at: '2026-10-31 09:00:01' },
    { id: 3, role: 'tool', content: 'Created card #41: Website quote', provider: 'demo', model: 'scripted', tool_name: 'create_objective', meta: { ok: true, objective_id: 41 }, created_at: '2026-10-31 09:00:02' },
    { id: 4, role: 'assistant', content: "I've drafted a reply to **Priya**.", provider: 'demo', model: 'scripted', tool_name: null, meta: { provider_label: 'Demo (no AI account)' }, created_at: '2026-10-31 09:00:03' },
    { id: 5, role: 'error', content: 'The calendar connector timed out.', provider: 'demo', model: 'scripted', tool_name: null, meta: { ok: false }, created_at: '2026-10-31 09:00:04' },
  ],
  drafts: [{ id: 7, kind: 'email', connector: 'demo', status: 'draft', payload: { to: 'priya@harbor-coffee.example', subject: 'Re: Thursday', body: 'Friday works.' } }],
  cards: [{ id: 41, title: 'Website quote', status: 'working', summary: null, pr_url: null, updated_at: '', url: '/o/41' }],
}

let calls: { url: string; method: string }[] = []
let roster: { agents: unknown[]; demo: boolean; providers: Record<string, boolean>; default_provider: string | null } = {
  agents: [BOT], demo: true, providers: { demo: true }, default_provider: null,
}
let rosterFailure: "none" | "offline" | "hang" = "none"
let root: Root
let host: HTMLDivElement

function mount(path: string) {
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  return import('./AgentChatPage').then(({ AgentChatPage }) => {
    root.render(
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="/chat" element={<AgentChatPage />} />
          <Route path="/chat/:slug" element={<AgentChatPage />} />
        </Routes>
      </MemoryRouter>,
    )
  })
}

const buttons = () => [...host.querySelectorAll('button')]
const byText = (t: string) => buttons().find(b => (b.textContent ?? '').trim() === t)
/** Everything a person can read: visible text plus the accessible names. */
const readable = () =>
  [
    host.textContent ?? '',
    ...[...host.querySelectorAll('[aria-label]')].map(e => e.getAttribute('aria-label') ?? ''),
    ...[...host.querySelectorAll('[placeholder]')].map(e => e.getAttribute('placeholder') ?? ''),
  ].join(' | ')

/** Drop agent data (its name and description), which is not page chrome. */
const stripData = (t: string) => t.replace(/Personal assistant \(demo\)/g, '').split(BOT.description).join('')

beforeEach(() => {
  calls = []
  rosterFailure = "none"
  roster = { agents: [BOT], demo: true, providers: { demo: true }, default_provider: null }
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET'
    calls.push({ url, method })
    const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { 'Content-Type': 'application/json' } })
    if (url === '/api/agent-chat/agents') {
      // A non-Error rejection (an offline/abort shape) is what makes the page
      // fall back to its OWN copy rather than echoing a server message.
      if (rosterFailure === 'offline') throw 'offline'
      if (rosterFailure === 'hang') return new Promise<Response>(() => {})
      return json(roster)
    }
    if (url.endsWith('/messages')) return json(method === 'DELETE' ? {} : PERSISTED)
    return json({})
  }))
})

afterEach(() => {
  root.unmount()
  host.remove()
  vi.unstubAllGlobals()
})

describe('agents terminology (obj 900327, 902547)', () => {
  it('titles the page and the list "Agents", not "Chat"/"Bots"', async () => {
    await mount('/chat')
    await settle()
    expect(host.querySelector('h1')?.textContent).toBe('Agents')
    expect(host.querySelector('nav[aria-label="Agents"]')).not.toBeNull()
    expect(host.querySelector('nav[aria-label="Bots"]')).toBeNull()
    expect(host.textContent).toContain('One ongoing conversation with each agent.')
  })

  it('calls an agent an agent everywhere a person can read, including accessible names', async () => {
    await mount('/chat/demo-assistant')
    await settle()
    const text = readable()
    expect(text).toContain('Conversation with Personal assistant (demo)')
    expect(text).toContain('Back to all agents')
    // No stray product-level "bot" wording left on the surface. (The word may
    // still appear inside an agent's own name/description, which is data, not chrome.)
    expect(/\bbots?\b/i.test(stripData(text))).toBe(false)
  })

  it('offers NO control that creates an agent or a conversation in place', async () => {
    await mount('/chat/demo-assistant')
    await settle()
    // obj 900866: the ONE exception is the sidebar's "New agent" button, and it
    // creates nothing here — it opens the existing create flow (proved in
    // BotSidebar.test.tsx). Every other control still must not claim to.
    const labels = buttons()
      .filter(b => (b.textContent ?? '').trim() !== 'New agent')
      .map(b => `${b.textContent ?? ''} ${b.getAttribute('aria-label') ?? ''}`)
    for (const l of labels) {
      expect(l).not.toMatch(/new (bot|agent)|add (bot|agent)|create (an? )?(bot|agent)/i)
      expect(l).not.toMatch(/new (conversation|thread|chat)/i)
    }
    expect(buttons().filter(b => (b.textContent ?? '').trim() === 'New agent')).toHaveLength(1)
  })

  it('names the Clear control after the conversation and promises the agent survives', async () => {
    await mount('/chat/demo-assistant')
    await settle()
    // obj 902441: Clear conversation is in the header's ⋯ menu.
    expect(await openHeaderMenu(host)).toContain('Clear conversation')
    await pickHeaderMenuItem(host, 'Clear conversation')
    await settle()
    const dialog = document.body.textContent ?? ''
    expect(dialog).toContain('Clear your conversation with Personal assistant (demo)?')
    expect(dialog).toContain('Personal assistant (demo) itself is not deleted')
    expect(dialog).not.toMatch(/delete (the )?(bot|agent)/i)
  })

  it('says "No agent called …" for an unknown slug — not "no bot"', async () => {
    await mount('/chat/not-a-real-one')
    await settle()
    expect(host.textContent).toContain('No agent called "not-a-real-one"')
    expect(host.textContent).toContain('it does not create a new agent')
  })

  it('labels the loading skeleton "Loading agents"', async () => {
    rosterFailure = 'hang'
    await mount('/chat')
    await settle(2)
    expect(host.querySelector('[aria-label="Loading agents"]')).not.toBeNull()
    expect(host.querySelector('[aria-label="Loading bots"]')).toBeNull()
  })

  it('an empty roster tells an admin what an agent actually is', async () => {
    roster = { agents: [], demo: false, providers: { demo: true }, default_provider: null }
    await mount('/chat')
    await settle()
    expect(host.textContent).toContain('No agents yet')
    expect(host.textContent).toContain('Tell it the outcome you want and it hands bigger jobs to the board')
    // obj 901763: the empty state never tells a new user to start by writing an agent file.
    expect(host.textContent).not.toMatch(/agent file|agents folder|skill/i)
    expect(byText('New agent')).toBeDefined()
    expect(byText('Turn on the demo bot')).toBeUndefined()
    expect(/\bbots?\b/i.test(readable())).toBe(false)
  })

  it('shows an agent-worded error when the roster cannot be loaded', async () => {
    rosterFailure = 'offline'
    await mount('/chat')
    await settle()
    expect(host.textContent).toContain('Could not load agents')
  })
})

describe('nothing else moved (obj 900327 regressions)', () => {
  it('renders a conversation persisted before the rename, unchanged', async () => {
    await mount('/chat/demo-assistant')
    await settle()
    // every stored role still renders
    expect(host.textContent).toContain('Reply to Priya')                       // user
    expect(host.textContent).toContain("I've drafted a reply to")              // assistant (markdown)
    expect(host.textContent).toContain('Drafted email to priya@harbor-coffee.example') // tool line
    expect(host.textContent).toContain('The calendar connector timed out.')    // error line
    expect(host.querySelector('[role="alert"]')).not.toBeNull()
    // the draft is still a draft, still gated on the person
    const draft = host.querySelector('section[aria-label="Email draft"]')!
    expect(draft.textContent).toContain('Draft — not sent')
    expect([...draft.querySelectorAll('button')].some(b => b.textContent === 'Send')).toBe(true)
    // the board card chip is still linked and live
    const link = host.querySelector('a[href="/o/41"]')!
    const chip = link.closest('[data-testid="chat-card-chip"]')!
    expect(chip.textContent).toContain('#41')
    expect(chip.textContent).toContain('In progress')
    // obj 901080: the number is a copy button, not part of the link
    expect(chip.querySelector('[data-testid="card-number"]')?.textContent).toBe('#41')
    // provenance line survives
    expect(host.querySelector('[data-testid="answered-by"]')?.textContent).toContain('Answered by Demo (no AI account)')
  })

  it('keeps the /chat/:slug deeplink and the /api/agent-chat/* routes exactly as they were', async () => {
    await mount('/chat/demo-assistant')
    await settle()
    expect(calls.map(c => c.url)).toContain('/api/agent-chat/agents')
    expect(calls.map(c => c.url)).toContain('/api/agent-chat/agents/demo-assistant/messages')
    // no renamed twin was introduced
    expect(calls.some(c => /\/api\/(bot|bots|bot-chat)\b/.test(c.url))).toBe(false)
  })

  it('clearing a conversation still DELETEs only the messages collection', async () => {
    await mount('/chat/demo-assistant')
    await settle()
    await pickHeaderMenuItem(host, 'Clear conversation')
    await settle()
    const confirmBtn = [...document.body.querySelectorAll('button')].find(b => b.textContent === 'Clear conversation' && !host.contains(b))
    expect(confirmBtn).toBeDefined()
    confirmBtn!.click()
    await settle()
    const dels = calls.filter(c => c.method === 'DELETE')
    expect(dels).toHaveLength(1)
    expect(dels[0].url).toBe('/api/agent-chat/agents/demo-assistant/messages')
  })
})

describe('agent settings on the agent page (obj 900671)', () => {
  const withCatalog = () => {
    roster = {
      ...roster,
      ...({
        tool_catalog: [
          { name: 'web_search', label: 'Web search', description: 'Search the public web.', group: 'web' },
          { name: 'web_fetch', label: 'Read web pages', description: 'Open one public page.', group: 'web' },
          { name: 'email', label: 'Email (drafts only)', description: 'Drafts.', group: 'connectors' },
        ],
        model_suggestions: { demo: ['scripted'] },
        web: { available: true, backends: ['firecrawl'] },
      } as object),
    }
  }

  it('Settings in the ⋯ menu opens the model and tool settings as its own panel with Back (obj 902315, 902441, 902560)', async () => {
    withCatalog()
    await mount('/chat/demo-assistant')
    await settle()
    const items = await openHeaderMenu(host)
    expect(items).toContain('Settings')
    expect(items).not.toContain('Setup')
    await pickHeaderMenuItem(host, 'Settings')
    await until(() => !!host.querySelector('[data-testid="bot-setup-panel"]'))
    await until(() => !!host.querySelector('section[aria-label="Settings for Personal assistant (demo)"]')?.textContent?.includes('Read web pages'))
    expect(host.querySelector('[data-testid="setup-panel-back"]')!.textContent).toContain('Back')
    // Settings has the page: the chat (and its composer) steps aside, still mounted.
    expect(host.querySelector('#agent-chat-input')!.closest('.invisible')).not.toBeNull()
    const panel = host.querySelector('section[aria-label="Settings for Personal assistant (demo)"]')
    expect(panel).not.toBeNull()
    expect(panel!.textContent).toContain('Default model')
    expect(panel!.textContent).toContain('All tools')
    expect(panel!.textContent).toContain('Web search')
    expect(panel!.textContent).toContain('Read web pages')
    // Still no product-level "bot" wording once the panel is open.
    expect(/\bbots?\b/i.test(stripData(readable()))).toBe(false)
  })

  it('an older server without a tool catalog shows no Settings item', async () => {
    await mount('/chat/demo-assistant')
    await settle()
    expect(byText('Settings')).toBeUndefined()
    const items = await openHeaderMenu(host)
    expect(items).not.toContain('Settings')
    expect(items).not.toContain('Setup')
  })
})
