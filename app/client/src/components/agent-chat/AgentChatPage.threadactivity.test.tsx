import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter, Routes, Route } from 'react-router-dom'

/* obj 902646 — a new reply in a "Reply in thread" thread shows as recent
   activity at the bottom of the main chat.

   The server suites prove the storage side (one pointer per thread, the
   thread's own read marker, Main's history and model context untouched). What
   only the page can get wrong is asserted here: the row is drawn at the BOTTOM
   of the conversation however far up the parent is, there is one row per
   thread and a newer reply moves it, clicking it opens that thread, opening the
   thread clears the unread mark and the sidebar badge, it updates when the
   server says a reply landed, and no thread message is ever drawn as a message
   of the main conversation. */

vi.mock('../../context/AuthContext', () => ({
  useAuth: () => ({ user: { id: 2, username: 'jordan', role: 'member' }, loading: false }),
}))

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = false
Element.prototype.scrollTo = function scrollTo() {}

async function settle(n = 14) {
  for (let i = 0; i < n; i++) await new Promise(r => setTimeout(r, 0))
}
const wait = (ms: number) => new Promise(r => setTimeout(r, ms))

const BOT = {
  slug: 'librarian', name: 'Librarian', description: 'Keeps the notes.', avatar: 'LI', colour: 'blue',
  knowledge_folders: [], tools: [], model: null, provider: null,
  version: null, author: 'Test', source: 'file', answered_by: { id: 'demo', model: 'scripted' },
}
const msg = (id: number, role: 'user' | 'assistant', content: string, meta: unknown = null) => ({
  id, role, content, provider: role === 'assistant' ? 'demo' : null, model: null, tool_name: null, meta, created_at: '2026-12-08 09:00:00',
})
type Msg = ReturnType<typeof msg>
interface Activity {
  thread_id: number; parent_message_id: number; parent_role: 'user' | 'assistant'; parent_preview: string
  reply_count: number; unread_count: number
  last_reply: { id: number; role: 'user' | 'assistant'; preview: string; created_at: string }
}
const activity = (threadId: number, parent: Msg, last: Msg, unread: number, replies: number): Activity => ({
  thread_id: threadId, parent_message_id: parent.id, parent_role: parent.role, parent_preview: parent.content,
  reply_count: replies, unread_count: unread,
  last_reply: { id: last.id, role: last.role, preview: last.content, created_at: '2026-12-08 09:41:00' },
})

let main: Msg[]
/** A parent message older than what the conversation has loaded. */
let olderParents: Msg[]
let threads: Record<number, { parentId: number; messages: Msg[]; unread: number }>
let calls: { url: string; method: string; body: string | null }[] = []
let root: Root
let host: HTMLDivElement

const parentOf = (id: number) => [...main, ...olderParents].find(m => m.id === id)
const activityNow = (): Activity[] =>
  Object.entries(threads)
    .filter(([, t]) => t.messages.length > 0)
    .map(([id, t]) => activity(Number(id), parentOf(t.parentId)!, t.messages[t.messages.length - 1], t.unread, t.messages.length))
    .sort((a, b) => a.last_reply.id - b.last_reply.id)
const sidebarNow = () => {
  const inThreads = Object.values(threads).reduce((n, t) => n + t.unread, 0)
  return {
    sections: [], max_pins: 12, max_sections: 20,
    bots: { librarian: { pinned: false, pin_position: 0, section_id: null, hidden: false, marked_unread: false, unread_count: inThreads, thread_unread_count: inThreads, unread: inThreads > 0, last_message: null } },
  }
}

function mount(path = '/chat/librarian') {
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

const panel = () => host.querySelector('[data-testid="reply-thread-panel"]') as HTMLElement | null
const mainList = () => host.querySelector('[data-testid="chat-message-list"]') as HTMLElement
const rows = () => [...mainList().querySelectorAll('[data-testid="thread-activity-row"]')] as HTMLButtonElement[]
const rowOf = (threadId: number) => rows().find(r => r.dataset.thread === String(threadId))
/** What the conversation draws, top to bottom: m<id> for a message, t<thread id> for an activity row. */
const order = () =>
  [...mainList().querySelectorAll('[data-testid="threadable-message"], [data-testid="thread-activity-row"]')].map(el =>
    el.getAttribute('data-testid') === 'threadable-message' ? `m${el.getAttribute('data-message-id')}` : `t${el.getAttribute('data-thread')}`,
  )
const badge = () => host.querySelector('[data-pending-badge]')

beforeEach(async () => {
  calls = []
  olderParents = []
  main = [msg(1, 'user', 'what is the status?'), msg(2, 'assistant', 'Decision: ship on Friday.'), msg(3, 'user', 'and the budget?'), msg(4, 'assistant', 'Budget is on track.')]
  // Thread 41 hangs off message 2, far up the chat; the bot replied in it after everything in Main.
  threads = { 41: { parentId: 2, messages: [msg(10, 'user', 'why Friday?'), msg(11, 'assistant', 'Because the release train leaves Friday.')], unread: 1 } }
  const { setChatCacheScope } = await import('./chat-cache')
  setChatCacheScope(`test-${Math.random()}`)
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET'
    calls.push({ url, method, body: typeof init?.body === 'string' ? init.body : null })
    const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { 'Content-Type': 'application/json' } })
    if (url === '/api/agent-chat/agents') return json({ agents: [BOT], demo: false, providers: { demo: true }, default_provider: null })
    if (url.startsWith('/api/agent-chat/sidebar')) return json(sidebarNow())
    const open = url.match(/\/messages\/(\d+)\/thread$/)
    if (open && method === 'POST') {
      const parent = parentOf(Number(open[1]))
      const found = Object.entries(threads).find(([, t]) => t.parentId === Number(open[1]))
      if (!parent || !found) return json({ error: 'Message not found' }, 404)
      return json({ thread: { id: Number(found[0]), title: 'Thread', pinned: false, archived: false, last_active_at: null, created_at: '', updated_at: '', message_count: found[1].messages.length, parent_message_id: parent.id }, parent, drafts: [], cards: [] })
    }
    const read = url.match(/\/threads\/(\d+)\/read$/)
    if (read && method === 'POST') {
      threads[Number(read[1])].unread = 0
      return json({ ok: true })
    }
    if (url.includes('/threads')) return json({ threads: [], max_open: 10 })
    if (url.includes('/messages')) {
      const lane = new URL(url, 'http://x').searchParams.get('thread_id')
      if (lane) return json({ messages: threads[Number(lane)]?.messages ?? [], drafts: [], cards: [], turn: { running: false, queued: 0 }, reply_threads: {} })
      const replyThreads = Object.fromEntries(activityNow().map(a => [a.parent_message_id, { thread_id: a.thread_id, reply_count: a.reply_count, last_reply_at: a.last_reply.created_at, unread_count: a.unread_count }]))
      return json({ messages: main, drafts: [], cards: [], turn: { running: false, queued: 0 }, reply_threads: replyThreads, thread_activity: activityNow() })
    }
    return json({})
  }))
})

afterEach(() => {
  root.unmount()
  host.remove()
  vi.unstubAllGlobals()
})

describe('a reply thread with a new reply is recent activity at the bottom of the main chat', () => {
  it('draws one row after the newest main message: who replied, a quote of the parent, the reply, the count and an unread mark', async () => {
    await mount()
    await settle()
    // The parent (message 2) is far up; the row is the LAST thing in the conversation.
    expect(order()).toEqual(['m1', 'm2', 'm3', 'm4', 't41'])
    const row = rowOf(41)!
    expect(row.textContent).toContain('Librarian replied in a thread')
    expect(row.querySelector('[data-testid="thread-activity-quote"]')!.textContent).toBe('Decision: ship on Friday.')
    expect(row.querySelector('[data-testid="thread-activity-snippet"]')!.textContent).toBe('Because the release train leaves Friday.')
    expect(row.textContent).toContain('2 replies')
    expect(row.dataset.unread).toBe('true')
    expect(row.querySelector('[data-testid="thread-activity-unread"]')!.textContent).toContain('1 new')
    expect(row.getAttribute('aria-label')).toContain('1 unread')
    // The "N replies" line under the parent stays, and carries the unread mark too.
    const parentRow = mainList().querySelector('[data-testid="threadable-message"][data-message-id="2"]')!
    expect(parentRow.querySelector('[data-testid="thread-replies-link"]')!.textContent).toContain('2 replies')
    expect(parentRow.querySelector('[data-testid="thread-replies-unread"]')).not.toBeNull()
  })

  it('is a pointer, not a copy: the thread’s messages are never drawn as messages of the main conversation', async () => {
    await mount()
    await settle()
    expect(mainList().querySelectorAll('[data-testid="threadable-message"]')).toHaveLength(4)
    for (const el of mainList().querySelectorAll('[data-testid="threadable-message"]')) {
      expect(el.textContent).not.toContain('Because the release train leaves Friday.')
      expect(el.textContent).not.toContain('why Friday?')
    }
    // Nothing was posted to the main conversation to make the row appear.
    expect(calls.some(c => c.method === 'POST' && c.url.endsWith('/messages'))).toBe(false)
  })

  it('clicking the row opens THAT thread; opening it clears the unread mark and the sidebar badge', async () => {
    await mount()
    await settle()
    expect(badge()?.textContent).toBe('1')
    // Opening the bot did not read the thread: the row is still unread after the page settled.
    expect(rowOf(41)!.dataset.unread).toBe('true')
    rowOf(41)!.click()
    await settle(30)
    expect(panel()).not.toBeNull()
    expect(panel()!.querySelector('[data-testid="reply-thread-parent"]')!.textContent).toContain('Decision: ship on Friday.')
    expect(panel()!.textContent).toContain('Because the release train leaves Friday.')
    expect(calls.some(c => c.method === 'POST' && c.url === '/api/agent-chat/agents/librarian/threads/41/read')).toBe(true)
    // The row stays (the thread is still the recent activity) but is no longer unread.
    expect(order()).toEqual(['m1', 'm2', 'm3', 'm4', 't41'])
    expect(rowOf(41)!.dataset.unread).toBeUndefined()
    expect(rowOf(41)!.querySelector('[data-testid="thread-activity-unread"]')).toBeNull()
    expect(rowOf(41)!.getAttribute('aria-current')).toBe('true')
    expect(badge()).toBeNull()
  })

  it('unread thread replies do not make the open bot re-read itself in a loop', async () => {
    await mount()
    await settle(40)
    const reads = calls.filter(c => c.method === 'POST' && c.url === '/api/agent-chat/sidebar/bots/librarian/read').length
    await settle(40)
    expect(calls.filter(c => c.method === 'POST' && c.url === '/api/agent-chat/sidebar/bots/librarian/read')).toHaveLength(reads)
    expect(badge()?.textContent).toBe('1')
  })

  it('updates live: a reply that lands while the chat is open moves that thread’s row to the bottom, one row per thread', async () => {
    // Two threads; thread 42 (on message 4) was the latest.
    threads[42] = { parentId: 4, messages: [msg(12, 'user', 'which line?'), msg(13, 'assistant', 'Line 4 of the sheet.')], unread: 0 }
    await mount()
    await settle()
    expect(order()).toEqual(['m1', 'm2', 'm3', 'm4', 't41', 't42'])

    // The bot answers again in thread 41 (a follow-up it set there); the server pings this person's tabs.
    threads[41].messages.push(msg(14, 'assistant', 'Update: the train moved to Thursday.'))
    threads[41].unread = 2
    const { dispatchServerMessage } = await import('../../hooks/useWebSocket')
    dispatchServerMessage({ type: 'agent_chat_unread', payload: { user_id: 2, agent_slug: 'librarian' } })
    await wait(600)
    await settle()
    expect(order()).toEqual(['m1', 'm2', 'm3', 'm4', 't42', 't41'])
    expect(rows()).toHaveLength(2)
    expect(rowOf(41)!.querySelector('[data-testid="thread-activity-snippet"]')!.textContent).toBe('Update: the train moved to Thursday.')
    expect(rowOf(41)!.textContent).toContain('3 replies')
    expect(rowOf(41)!.querySelector('[data-testid="thread-activity-unread"]')!.textContent).toContain('2 new')

    // A ping about another bot re-reads nothing here.
    const before = calls.length
    dispatchServerMessage({ type: 'agent_chat_unread', payload: { user_id: 2, agent_slug: 'someone-else' } })
    await wait(600)
    expect(calls.filter((c, i) => i >= before && c.url === '/api/agent-chat/agents/librarian/messages')).toHaveLength(0)
  })

  it('the person’s own latest reply reads "You replied", with no unread mark', async () => {
    threads[41].messages.push(msg(15, 'user', 'thanks, noted'))
    threads[41].unread = 0
    await mount()
    await settle()
    expect(rowOf(41)!.textContent).toContain('You replied in a thread')
    expect(rowOf(41)!.dataset.unread).toBeUndefined()
  })

  it('opens a thread whose parent is not among the messages on screen', async () => {
    // Message 900 is this person's, but not among the messages the conversation has loaded.
    olderParents = [msg(900, 'assistant', 'An old announcement.')]
    threads[43] = { parentId: 900, messages: [msg(16, 'assistant', 'A late reply on the old one.')], unread: 1 }
    await mount()
    await settle()
    expect(order()).toEqual(['m1', 'm2', 'm3', 'm4', 't41', 't43'])
    expect(rowOf(43)!.querySelector('[data-testid="thread-activity-quote"]')!.textContent).toBe('An old announcement.')
    rowOf(43)!.click()
    await settle(30)
    expect(calls.some(c => c.method === 'POST' && c.url === '/api/agent-chat/agents/librarian/messages/900/thread')).toBe(true)
    expect(panel()!.querySelector('[data-testid="reply-thread-parent"]')!.textContent).toContain('An old announcement.')
    expect(panel()!.textContent).toContain('A late reply on the old one.')
  })
})
