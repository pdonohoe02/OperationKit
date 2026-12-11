import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter, Routes, Route } from 'react-router-dom'

/* obj 902772 — unread-threads filter and reliable mobile long-press menu
   ('Reply in thread' + 'Copy'). Auto-threading top-level Main questions
   (obj 902772's original [c1]/[c2]) was REMOVED by obj 902802 (L-27 C1 Option
   A, approved by the owner in decision #457): a top-level question now lands
   inline in Main, same as before auto-threading existed.

   Covers acceptance criteria:
   - [c1] A top-level question in Main does not auto-thread; the reply lands inline, no self-unread
   - [c3] Visible Unread threads toggle filters to unread threads only and restores full feed when off
   - [c4] Mobile long-press consistently shows a menu with both 'Reply in thread' and 'Copy'
   - [c5] Existing manual 'Reply in thread' on older pre-change messages still works unchanged */

vi.mock('../../context/AuthContext', () => ({
  useAuth: () => ({ user: { id: 2, username: 'jordan', role: 'member' }, loading: false }),
}))

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = false
Element.prototype.scrollTo = function scrollTo() {}
if (typeof Element.prototype.animate !== 'function') {
  Element.prototype.animate = (() => ({ cancel() {}, finish() {}, pause() {}, play() {}, finished: Promise.resolve(), onfinish: null })) as unknown as typeof Element.prototype.animate
}
if (typeof globalThis.IntersectionObserver === 'undefined') {
  ;(globalThis as unknown as { IntersectionObserver: unknown }).IntersectionObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
}

async function settle(n = 16) {
  for (let i = 0; i < n; i++) await new Promise(r => setTimeout(r, 0))
}
const wait = (ms: number) => new Promise(r => setTimeout(r, ms))

const BOT = {
  slug: 'librarian', name: 'Librarian', description: 'Keeps the notes.', avatar: 'LI', colour: 'blue',
  knowledge_folders: [], tools: [], model: null, provider: null,
  version: null, author: 'Test', source: 'file', answered_by: { id: 'demo', model: 'scripted' },
}

const msg = (id: number, role: 'user' | 'assistant', content: string, meta: unknown = null) => ({
  id, role, content, provider: role === 'assistant' ? 'demo' : null, model: null, tool_name: null, meta, created_at: '2026-12-10 09:00:00',
})
type Msg = ReturnType<typeof msg>

interface ThreadStore {
  parentId: number
  messages: Msg[]
  unread: number
}

let main: Msg[]
let threads: Record<number, ThreadStore>
let nextMsgId: number
let nextThreadId: number
let calls: { url: string; method: string; body: string | null }[]
let root: Root
let host: HTMLDivElement
let isMobile = false

function stubMatchMedia() {
  vi.stubGlobal(
    'matchMedia',
    vi.fn((query: string) => ({
      matches: isMobile && (query.includes('max-width: 639px') || query.includes('hover: none') || query.includes('pointer: coarse')),
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    })),
  )
}

const parentOf = (id: number) => main.find(m => m.id === id)
const activityNow = () =>
  Object.entries(threads)
    .filter(([, t]) => t.messages.length > 0)
    .map(([id, t]) => {
      const parent = parentOf(t.parentId)!
      const last = t.messages[t.messages.length - 1]
      return {
        thread_id: Number(id),
        parent_message_id: parent.id,
        parent_role: parent.role,
        parent_preview: parent.content,
        reply_count: t.messages.length,
        unread_count: t.unread,
        last_reply: { id: last.id, role: last.role, preview: last.content, created_at: '2026-12-10 09:05:00' },
      }
    })
    .sort((a, b) => a.last_reply.id - b.last_reply.id)

const replyThreadsNow = () =>
  Object.fromEntries(
    activityNow().map(a => [
      a.parent_message_id,
      { thread_id: a.thread_id, reply_count: a.reply_count, last_reply_at: a.last_reply.created_at, unread_count: a.unread_count },
    ]),
  )

const sidebarNow = () => {
  const inThreads = Object.values(threads).reduce((n, t) => n + t.unread, 0)
  return {
    sections: [], max_pins: 12, max_sections: 20,
    bots: {
      librarian: {
        pinned: false, pin_position: 0, section_id: null, hidden: false, marked_unread: false,
        unread_count: inThreads, thread_unread_count: inThreads, unread: inThreads > 0, last_message: null,
      },
    },
  }
}

function typeInto(box: HTMLTextAreaElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')!.set!
  setter.call(box, value)
  box.dispatchEvent(new Event('input', { bubbles: true }))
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

const mainList = () => host.querySelector('[data-testid="chat-message-list"]') as HTMLElement
const panel = () => host.querySelector('[data-testid="reply-thread-panel"]') as HTMLElement | null
const composer = () => host.querySelector('textarea#agent-chat-input') as HTMLTextAreaElement
const toggleBtn = () => host.querySelector('[data-testid="unread-threads-toggle"]') as HTMLButtonElement
const rowForMsg = (id: number) => host.querySelector(`[data-testid="threadable-message"][data-message-id="${id}"]`) as HTMLElement
const activityRows = () => [...mainList().querySelectorAll('[data-testid="thread-activity-row"]')] as HTMLButtonElement[]
const actionMenu = () => document.body.querySelector('[data-testid="message-action-menu"]') as HTMLElement | null
const badge = () => host.querySelector('[data-pending-badge]')

beforeEach(async () => {
  isMobile = false
  stubMatchMedia()
  calls = []
  nextMsgId = 100
  nextThreadId = 60
  main = [
    msg(1, 'user', 'Earlier pre-change question'),
    msg(2, 'assistant', 'Earlier pre-change answer in main'),
  ]
  threads = {}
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
      const parentId = Number(open[1])
      const parent = parentOf(parentId)
      if (!parent) return json({ error: 'Message not found' }, 404)
      let found = Object.entries(threads).find(([, t]) => t.parentId === parentId)
      if (!found) {
        const tid = nextThreadId++
        threads[tid] = { parentId, messages: [], unread: 0 }
        found = [String(tid), threads[tid]]
      }
      return json({
        thread: { id: Number(found[0]), title: 'Thread', pinned: false, archived: false, last_active_at: null, created_at: '', updated_at: '', message_count: found[1].messages.length, parent_message_id: parentId },
        parent,
        drafts: [],
        cards: [],
      })
    }
    const read = url.match(/\/threads\/(\d+)\/read$/)
    if (read && method === 'POST') {
      const t = threads[Number(read[1])]
      if (t) t.unread = 0
      return json({ ok: true })
    }
    if (url.includes('/threads')) return json({ threads: [], max_open: 10 })
    if (url.includes('/messages')) {
      if (method === 'POST') {
        const body = JSON.parse(String(init?.body ?? '{}')) as { text: string; thread_id?: number; auto_thread?: boolean; client_msg_id?: string }
        if (body.thread_id) {
          const t = threads[body.thread_id]
          const u = msg(nextMsgId++, 'user', body.text, { client_msg_id: body.client_msg_id })
          const a = msg(nextMsgId++, 'assistant', `thread-reply: ${body.text}`)
          t.messages.push(u, a)
          return json({ messages: [u, a], drafts: [], cards: [], turn: { running: false, queued: 0 }, reply_threads: {} })
        }
        if (body.auto_thread) {
          const u = msg(nextMsgId++, 'user', body.text, { client_msg_id: body.client_msg_id })
          main.push(u)
          const tid = nextThreadId++
          const a = msg(nextMsgId++, 'assistant', `auto-answer: ${body.text}`)
          threads[tid] = { parentId: u.id, messages: [a], unread: 1 }
          return json({
            messages: [u],
            drafts: [],
            cards: [],
            turn: { running: false, queued: 0 },
            auto_thread: { thread_id: tid, parent_message_id: u.id },
            reply_threads: replyThreadsNow(),
            thread_activity: activityNow(),
          })
        }
        const u = msg(nextMsgId++, 'user', body.text)
        const a = msg(nextMsgId++, 'assistant', `main-answer: ${body.text}`)
        main.push(u, a)
        return json({ messages: [u, a], drafts: [], cards: [], turn: { running: false, queued: 0 }, reply_threads: replyThreadsNow(), thread_activity: activityNow() })
      }
      const lane = new URL(url, 'http://x').searchParams.get('thread_id')
      if (lane) return json({ messages: threads[Number(lane)]?.messages ?? [], drafts: [], cards: [], turn: { running: false, queued: 0 }, reply_threads: {} })
      return json({ messages: main, drafts: [], cards: [], turn: { running: false, queued: 0 }, reply_threads: replyThreadsNow(), thread_activity: activityNow() })
    }
    return json({})
  }))
})

afterEach(() => {
  root.unmount()
  host.remove()
  vi.unstubAllGlobals()
})

describe('top-level Main replies land inline by default, unread-threads filter, and mobile long-press menu', () => {
  it('[c1] typing a top-level question in Main does not auto-thread — the reply lands inline, with no self-unread badge (obj 902802)', async () => {
    await mount()
    await settle()

    const box = composer()
    typeInto(box, 'What is our Q3 pipeline?')
    await settle()
    box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    await settle(30)

    const post = calls.find(c => c.method === 'POST' && c.url.endsWith('/messages'))!
    const body = JSON.parse(post.body!) as { text: string; auto_thread?: boolean }
    expect(body.text).toBe('What is our Q3 pipeline?')
    expect(body.auto_thread).toBeUndefined()

    // Main feed shows both the question and the bot's reply as ordinary inline
    // messages — no thread was created, no "N replies" link, no activity row.
    expect(mainList().querySelectorAll('[data-testid="threadable-message"]')).toHaveLength(4)
    expect(rowForMsg(100).textContent).toContain('What is our Q3 pipeline?')
    expect(rowForMsg(100).querySelector('[data-testid="thread-replies-link"]')).toBeNull()
    expect(mainList().textContent).toContain('main-answer: What is our Q3 pipeline?')
    expect(activityRows()).toHaveLength(0)
    expect(badge()).toBeNull()
    expect(panel()).toBeNull()
  })

  it('[c3] Unread threads toggle filters to unread threads only when on, and restores full feed when off', async () => {
    // Seed one read thread (50) and one unread thread (51).
    threads[50] = { parentId: 1, messages: [msg(500, 'assistant', 'Already read reply')], unread: 0 }
    threads[51] = { parentId: 2, messages: [msg(501, 'assistant', 'Fresh unread reply')], unread: 1 }

    await mount()
    await settle()

    // Toggle is visible and shows unread count 1.
    const toggle = toggleBtn()
    expect(toggle).not.toBeNull()
    expect(toggle.getAttribute('aria-pressed')).toBe('false')
    expect(toggle.textContent).toContain('Unread threads')
    expect(toggle.querySelector('[data-testid="unread-threads-count"]')!.textContent).toBe('1')
    // Full feed shows both messages and both thread activity rows.
    expect(mainList().querySelectorAll('[data-testid="threadable-message"]')).toHaveLength(2)
    expect(activityRows()).toHaveLength(2)

    // Switch ON: only unread thread 51 shows; plain messages and read thread 50 are hidden.
    toggle.click()
    await settle()
    expect(toggle.getAttribute('aria-pressed')).toBe('true')
    expect(mainList().querySelector('[data-testid="unread-threads-view"]')).not.toBeNull()
    expect(mainList().querySelectorAll('[data-testid="threadable-message"]')).toHaveLength(0)
    expect(activityRows()).toHaveLength(1)
    expect(activityRows()[0].dataset.thread).toBe('51')
    expect(activityRows()[0].textContent).toContain('Fresh unread reply')

    // Opening that unread thread marks it read and shows the empty state.
    activityRows()[0].click()
    await settle(30)
    expect(panel()!.textContent).toContain('Fresh unread reply')
    expect(mainList().querySelector('[data-testid="unread-threads-empty"]')).not.toBeNull()

    // Switch OFF: full conversation returns.
    toggle.click()
    await settle()
    expect(toggle.getAttribute('aria-pressed')).toBe('false')
    expect(mainList().querySelectorAll('[data-testid="threadable-message"]')).toHaveLength(2)
    expect(activityRows()).toHaveLength(2)
  })

  it('[spec item 5] sending from Main while "Unread threads" is on exits the filter so the sent message and its reply are visible (obj 902802)', async () => {
    threads[50] = { parentId: 1, messages: [msg(500, 'assistant', 'Fresh unread reply')], unread: 1 }
    await mount()
    await settle()

    const toggle = toggleBtn()
    toggle.click()
    await settle()
    expect(toggle.getAttribute('aria-pressed')).toBe('true')
    expect(mainList().querySelector('[data-testid="unread-threads-view"]')).not.toBeNull()

    const box = composer()
    typeInto(box, 'Still here?')
    await settle()
    box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    await settle(30)

    // Sending exits the unread-only filter so the new question and its
    // inline reply are not silently hidden behind it.
    expect(toggle.getAttribute('aria-pressed')).toBe('false')
    expect(mainList().querySelector('[data-testid="unread-threads-view"]')).toBeNull()
    expect(mainList().textContent).toContain('Still here?')
    expect(mainList().textContent).toContain('main-answer: Still here?')
  })

  it('[c4] on mobile, long-pressing any message consistently shows a menu with both Reply in thread and Copy', async () => {
    isMobile = true
    stubMatchMedia()
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })

    await mount()
    await settle()

    // Long-press message 2 (assistant) via touchstart; hold past LONG_PRESS_MS (450ms).
    const m2 = rowForMsg(2)
    const touchEv = (type: string, x: number, y: number) => {
      const ev = new Event(type, { bubbles: true, cancelable: true })
      Object.defineProperty(ev, 'touches', { value: [{ clientX: x, clientY: y }] })
      return ev
    }
    m2.dispatchEvent(touchEv('touchstart', 120, 200))
    await wait(500)
    m2.dispatchEvent(new Event('touchend', { bubbles: true }))
    await settle()

    // Menu opens with BOTH distinct options: 'Reply in thread' and 'Copy'.
    const menu1 = actionMenu()
    expect(menu1).not.toBeNull()
    const replyItem1 = menu1!.querySelector('[data-testid="message-action-reply"]') as HTMLElement
    const copyItem1 = menu1!.querySelector('[data-testid="message-action-copy"]') as HTMLElement
    expect(replyItem1).not.toBeNull()
    expect(copyItem1).not.toBeNull()
    expect(replyItem1.textContent).toContain('Reply in thread')
    expect(copyItem1.textContent).toContain('Copy')

    // Picking Copy copies the message text and closes the menu without opening the thread panel.
    copyItem1.click()
    await settle()
    expect(writeText).toHaveBeenCalledWith('Earlier pre-change answer in main')
    expect(panel()).toBeNull()

    // A subsequent tap on a button inside that message (after the 400ms click-guard window) is never swallowed.
    await wait(420)
    const replyInlineBtn = [...m2.querySelectorAll('button')].find(b => (b.textContent ?? '').includes('Reply in thread'))!
    expect(replyInlineBtn).toBeDefined()
    replyInlineBtn.click()
    await settle(25)
    expect(panel()).not.toBeNull()
    const closeBtn = panel()!.querySelector('button[aria-label="Close thread"]') as HTMLButtonElement | null
    closeBtn?.click()
    await settle(15)

    // Long-press message 1 (user) — menu consistently shows BOTH options again.
    const m1 = rowForMsg(1)
    m1.dispatchEvent(touchEv('touchstart', 120, 100))
    await wait(500)
    m1.dispatchEvent(new Event('touchend', { bubbles: true }))
    await settle()

    const menu2 = actionMenu()
    expect(menu2).not.toBeNull()
    const replyItem2 = menu2!.querySelector('[data-testid="message-action-reply"]') as HTMLElement
    const copyItem2 = menu2!.querySelector('[data-testid="message-action-copy"]') as HTMLElement
    expect(replyItem2.textContent).toContain('Reply in thread')
    expect(copyItem2.textContent).toContain('Copy')

    // Picking Reply in thread opens the thread panel on message 1.
    replyItem2.click()
    await settle(25)
    expect(panel()).not.toBeNull()
    expect(panel()!.querySelector('[data-testid="reply-thread-parent"]')!.textContent).toContain('Earlier pre-change question')
  })

  it('[c4] finger movement past 10px cancels long-press so scrolling never pops the menu', async () => {
    isMobile = true
    stubMatchMedia()
    await mount()
    await settle()

    const m2 = rowForMsg(2)
    const touchEv = (type: string, x: number, y: number) => {
      const ev = new Event(type, { bubbles: true, cancelable: true })
      Object.defineProperty(ev, 'touches', { value: [{ clientX: x, clientY: y }] })
      return ev
    }
    m2.dispatchEvent(touchEv('touchstart', 120, 200))
    m2.dispatchEvent(touchEv('touchmove', 120, 230))
    await wait(500)
    m2.dispatchEvent(new Event('touchend', { bubbles: true }))
    await settle()
    expect(actionMenu()).toBeNull()
  })

  it('[c5] existing manual Reply in thread on older pre-change messages still works unchanged', async () => {
    await mount()
    await settle()

    const replyBtn = [...rowForMsg(2).querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === 'Reply in thread')!
    replyBtn.click()
    await settle(20)
    expect(panel()).not.toBeNull()
    expect(panel()!.querySelector('[data-testid="reply-thread-parent"]')!.textContent).toContain('Earlier pre-change answer in main')

    const threadBox = panel()!.querySelector('textarea') as HTMLTextAreaElement
    typeInto(threadBox, 'Manual follow-up on old message')
    await settle()
    threadBox.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    await settle(30)

    const post = calls.find(c => c.method === 'POST' && c.url.endsWith('/messages'))!
    const parsed = JSON.parse(post.body!)
    expect(parsed).toMatchObject({ text: 'Manual follow-up on old message', thread_id: 60 })
    expect(parsed.auto_thread).toBeUndefined()
    expect(panel()!.textContent).toContain('thread-reply: Manual follow-up on old message')
  })
})
