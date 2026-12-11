import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter, Routes, Route } from 'react-router-dom'
import { openHeaderMenu } from './botHeaderTestUtils'

/* obj 902560 — no way into bot-to-bot threads from the agent chat.

   Operator (2026-12-07): the ⋯ menu's "Bot messages" item (later "Agent
   messages") only showed threads between this agent and other agents and was
   not useful. Its UI entry points are gone: the menu item, the "Open agent
   thread #N" links on chat rows, and the ?bot_thread=<id> deep link. The data
   and the API stay (the server suites cover them: services/agent-chat/
   bot-messaging.test.ts, routes/agent-chat-bot-messages.test.ts); only the
   screen stops offering them. What stays on screen: a relayed reply still says
   it came from an agent thread, not "Answered by unknown". */

vi.mock('../../context/AuthContext', () => ({
  useAuth: () => ({ user: { id: 1, username: 'operator', role: 'admin' }, loading: false }),
}))

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = false
Element.prototype.scrollTo = function scrollTo() {}

async function settle(n = 12) {
  for (let i = 0; i < n; i++) await new Promise(r => setTimeout(r, 0))
}

/** Wait for a rendered outcome instead of a fixed tick count: under CI load a
   navigation (setParams) can commit after a fixed settle() has run out. */
async function until(ok: () => boolean, max = 400) {
  for (let i = 0; i < max && !ok(); i++) await new Promise(r => setTimeout(r, 0))
  expect(ok(), 'rendered').toBe(true)
}

const bot = (slug: string, name: string) => ({
  slug, name, description: `${name} bot.`, avatar: name.slice(0, 2).toUpperCase(), colour: 'blue',
  knowledge_folders: [], tools: ['bot_messages'], model: null, provider: null,
  version: null, author: 'Test', source: 'file', answered_by: { id: 'demo', model: 'scripted' },
})

const MESSAGES = [
  { id: 1, role: 'user', content: 'Ask Beta about deploys', provider: null, model: null, tool_name: null, meta: null, created_at: '2026-11-15 09:00:00' },
  { id: 2, role: 'tool', content: 'Messaged Beta in ops (bot conversation #41)', provider: 'anthropic', model: 'm', tool_name: 'message_bot', meta: { ok: true, bot_conversation_id: 41 }, created_at: '2026-11-15 09:00:01' },
  { id: 3, role: 'assistant', content: 'I asked Beta.', provider: 'anthropic', model: 'm', tool_name: null, meta: { provider_label: 'Anthropic API' }, created_at: '2026-11-15 09:00:02' },
  { id: 4, role: 'assistant', content: '**Beta** replied (bot conversation #41):\n\nDeploys go out on Tuesdays.', provider: null, model: null, tool_name: null, meta: { kind: 'bot_reply', bot_conversation_id: 41, bot_message_id: 9 }, created_at: '2026-11-15 09:00:30' },
]

const CONVERSATION = {
  id: 41, workspace: 'ops', initiator_slug: 'alpha', recipient_slug: 'beta', subject: 'Deploy days',
  message_count: 1, last_message_at: '2026-11-15 09:00:30', created_at: '2026-11-15 09:00:01', updated_at: '2026-11-15 09:00:30',
}

const ENTRY = (over: Record<string, unknown>) => ({
  id: 1, kind: 'message', from_slug: 'alpha', to_slug: 'beta', body: '', tool_name: null, depth: 0, in_reply_to: null,
  sent_for: 'operator', status: 'none', attempts: 0, next_attempt_at: null, last_error: null, provider: null, model: null,
  created_at: '2026-11-15 09:00:01', delivered_at: null, ...over,
})

let calls: { url: string; method: string }[] = []
let root: Root
let host: HTMLDivElement

function mount(path = '/chat/alpha') {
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

const panel = () => host.querySelector('#bot-messages-panel')

beforeEach(() => {
  calls = []
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET'
    calls.push({ url, method })
    const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { 'Content-Type': 'application/json' } })
    if (url === '/api/agent-chat/agents') return json({ agents: [bot('alpha', 'Alpha'), bot('beta', 'Beta')], demo: false, providers: { demo: true }, default_provider: null })
    if (url.includes('/threads')) return json({ threads: [], max_open: 10 })
    if (url.includes('/messages')) return json({ messages: MESSAGES, drafts: [], cards: [] })
    if (url.startsWith('/api/agent-chat/bot-conversations/41')) {
      return json({
        conversation: CONVERSATION,
        messages: [
          ENTRY({ id: 7, body: 'What day do deploys go out?', status: 'delivered', delivered_at: '2026-11-15 09:00:30' }),
          ENTRY({ id: 8, kind: 'tool', from_slug: 'beta', to_slug: null, body: 'Searched knowledge for "deploy" (2 found)', tool_name: 'search', ok: true }),
          ENTRY({ id: 9, kind: 'reply', from_slug: 'beta', to_slug: 'alpha', body: 'Deploys go out on Tuesdays.', in_reply_to: 7 }),
        ],
      })
    }
    if (url.startsWith('/api/agent-chat/bot-conversations')) {
      return json({ conversations: [{ ...CONVERSATION, last_preview: 'Deploys go out on Tuesdays.', last_kind: 'reply', pending: 0, failed: 0 }] })
    }
    return json({})
  }))
})

afterEach(() => {
  root.unmount()
  host.remove()
  vi.unstubAllGlobals()
})

const BOT_MESSAGE_LABELS = /bot messages|agent messages|hide agent messages|open agent thread/i
const fetchedThreads = () => calls.some(c => c.url.includes('/api/agent-chat/bot-conversations'))

describe('Bot messages has no entry point in the agent chat (obj 902560)', () => {
  it('the ⋯ menu has no Bot messages / Agent messages item, and the rest of the menu is intact', async () => {
    await mount()
    await settle()
    const items = await openHeaderMenu(host)
    for (const gone of ['Bot messages', 'Agent messages', 'Hide agent messages']) expect(items).not.toContain(gone)
    expect(items.some(i => BOT_MESSAGE_LABELS.test(i))).toBe(false)
    expect(items).toEqual(expect.arrayContaining(['How to use Alpha', 'Clear conversation']))
  })

  it('no other control on the page opens it: no header button, no "Open agent thread" links on chat rows', async () => {
    await mount()
    await settle()
    const controls = [...host.querySelectorAll('button, a, [role="button"], [role="menuitem"]')]
    expect(controls.filter(c => BOT_MESSAGE_LABELS.test(`${c.textContent ?? ''} ${c.getAttribute('aria-label') ?? ''}`))).toEqual([])
    expect(panel()).toBeNull()
    // The rows that used to link (the message_bot tool line and the relayed reply) still render.
    const answeredBy = [...host.querySelectorAll('[data-testid="answered-by"]')].map(n => n.textContent ?? '')
    expect(answeredBy.some(t => t.includes('From an agent thread'))).toBe(true)
    expect(answeredBy.some(t => t.includes('Answered by unknown'))).toBe(false)
    expect(fetchedThreads()).toBe(false)
  })

  it('an old ?bot_thread=<id> link opens the chat, not the thread panel', async () => {
    await mount('/chat/alpha?bot_thread=41')
    await until(() => !!host.querySelector('#agent-chat-input'))
    await settle()
    expect(panel()).toBeNull()
    expect(fetchedThreads()).toBe(false)
  })
})
