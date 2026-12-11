import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter, Routes, Route, useLocation } from 'react-router-dom'

/* obj 902802 — L-27 A1 + C1(A): ReplyThreadPanel parity with Main (Stop's
   thread_id, PasteSecretGuard, "Read replies aloud"), and the reply thread's
   URL (`?reply=<id>`) so Back and a reload behave like any other pane.

   Covers acceptance criteria:
   - [c2] Stop inside a reply thread posts thread_id and the server stops that lane
   - [c3] ReplyThreadPanel mounts PasteSecretGuard and useSpokenReplies
   - [c4] Opening a reply thread syncs ?reply=<id>; Back closes it to Main; a
          reload with ?reply=<id> already in the URL reopens the same thread */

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
function stubMatchMedia() {
  vi.stubGlobal(
    'matchMedia',
    vi.fn((query: string) => ({
      matches: false,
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

async function settle(n = 16) {
  for (let i = 0; i < n; i++) await new Promise(r => setTimeout(r, 0))
}
async function until(ok: () => boolean, max = 2000) {
  for (let i = 0; i < max && !ok(); i++) await new Promise(r => setTimeout(r, 0))
  expect(ok(), 'rendered').toBe(true)
}

const BOT = {
  slug: 'librarian', name: 'Librarian', description: 'Keeps the notes.', avatar: 'LI', colour: 'blue',
  knowledge_folders: [], tools: [], model: null, provider: null,
  version: null, author: 'Test', source: 'file', answered_by: { id: 'demo', model: 'scripted' },
}

const msg = (id: number, role: 'user' | 'assistant', content: string, meta: unknown = null) => ({
  id, role, content, provider: role === 'assistant' ? 'demo' : null, model: null, tool_name: null, meta, created_at: '2026-12-10 09:00:00',
})
type Msg = ReturnType<typeof msg>

let main: Msg[]
let threadMessages: Msg[]
let nextMsgId: number
let calls: { url: string; method: string; body: string | null }[]
let stopped: { threadId?: number }[]
let root: Root
let host: HTMLDivElement
let where = ''
// obj 902802 (L-27 C2): let the [c2] test hold the thread-reply POST open so
// `working`/the Stop button stay true for a deterministic window, instead of
// racing the mock's immediate resolution.
let holdThreadReply: { promise: Promise<void>; release: () => void } | null = null
function makeHold() {
  let release = () => {}
  const promise = new Promise<void>(resolve => { release = resolve })
  return { promise, release }
}

function Where() {
  const l = useLocation()
  where = `${l.pathname}${l.search}`
  return null
}

function mount(entries: string | Array<string | { pathname: string; search?: string; state?: unknown }> = '/chat/librarian') {
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  const initialEntries = Array.isArray(entries) ? entries : [entries]
  return import('./AgentChatPage').then(({ AgentChatPage }) => {
    root.render(
      <MemoryRouter initialEntries={initialEntries} initialIndex={initialEntries.length - 1}>
        <Where />
        <Routes>
          <Route path="/chat" element={<AgentChatPage />} />
          <Route path="/chat/:slug" element={<AgentChatPage />} />
        </Routes>
      </MemoryRouter>,
    )
  })
}

const panel = () => host.querySelector('[data-testid="reply-thread-panel"]') as HTMLElement | null
const threadComposer = () => panel()!.querySelector('#reply-thread-input') as HTMLTextAreaElement
const rowForMsg = (id: number) => host.querySelector(`[data-testid="threadable-message"][data-message-id="${id}"]`) as HTMLElement

function typeInto(box: HTMLTextAreaElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')!.set!
  setter.call(box, value)
  box.dispatchEvent(new Event('input', { bubbles: true }))
}

beforeEach(async () => {
  stubMatchMedia()
  calls = []
  stopped = []
  holdThreadReply = null
  nextMsgId = 200
  main = [
    msg(1, 'user', 'Earlier question'),
    msg(2, 'assistant', 'Earlier answer in main'),
  ]
  threadMessages = []
  const { setChatCacheScope } = await import('./chat-cache')
  setChatCacheScope(`test-${Math.random()}`)
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET'
    calls.push({ url, method, body: typeof init?.body === 'string' ? init.body : null })
    const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { 'Content-Type': 'application/json' } })
    if (url === '/api/agent-chat/agents') return json({ agents: [BOT], demo: false, providers: { demo: true }, default_provider: null })
    if (url.startsWith('/api/agent-chat/sidebar')) {
      return json({
        sections: [], max_pins: 12, max_sections: 20,
        bots: { librarian: { pinned: false, pin_position: 0, section_id: null, hidden: false, marked_unread: false, unread_count: 0, thread_unread_count: 0, unread: false, last_message: null } },
      })
    }
    const open = url.match(/\/messages\/(\d+)\/thread$/)
    if (open && method === 'POST') {
      const parentId = Number(open[1])
      const parent = main.find(m => m.id === parentId)
      if (!parent) return json({ error: 'Message not found' }, 404)
      return json({ thread: { id: 900, title: 'Thread', pinned: false, archived: false, last_active_at: null, created_at: '', updated_at: '', message_count: threadMessages.length, parent_message_id: parentId }, parent, drafts: [], cards: [] })
    }
    if (url.endsWith('/stop') && method === 'POST') {
      const body = JSON.parse(String(init?.body ?? '{}')) as { thread_id?: number }
      stopped.push({ threadId: body.thread_id })
      return json({ stopped: true, dropped: 0, turn: { running: false, queued: 0, held: 0 } })
    }
    if (url.match(/\/threads\/\d+\/read$/) && method === 'POST') return json({ ok: true })
    if (url.includes('/threads')) return json({ threads: [], max_open: 10 })
    if (url.includes('/secret-requests')) return json({ secret_requested: true })
    if (url.includes('/messages')) {
      if (method === 'POST') {
        const body = JSON.parse(String(init?.body ?? '{}')) as { text: string; thread_id?: number; client_msg_id?: string }
        if (body.thread_id) {
          if (holdThreadReply) await holdThreadReply.promise
          const u = msg(nextMsgId++, 'user', body.text, { client_msg_id: body.client_msg_id })
          const a = msg(nextMsgId++, 'assistant', `thread-reply: ${body.text}`)
          threadMessages.push(u, a)
          return json({ messages: [u, a], drafts: [], cards: [], turn: { running: false, queued: 0, held: 0 }, reply_threads: {} })
        }
        const u = msg(nextMsgId++, 'user', body.text)
        main.push(u)
        return json({ messages: [u], drafts: [], cards: [], turn: { running: false, queued: 0, held: 0 }, reply_threads: {}, thread_activity: [] })
      }
      const lane = new URL(url, 'http://x').searchParams.get('thread_id')
      if (lane) return json({ messages: threadMessages, drafts: [], cards: [], turn: { running: false, queued: 0, held: 0 }, reply_threads: {} })
      return json({ messages: main, drafts: [], cards: [], turn: { running: false, queued: 0, held: 0 }, reply_threads: {}, thread_activity: [] })
    }
    return json({})
  }))
})

afterEach(() => {
  root.unmount()
  host.remove()
  vi.unstubAllGlobals()
})

describe('ReplyThreadPanel parity with Main (obj 902802)', () => {
  it('[c4] opening a reply thread syncs ?reply=<id>; Back closes it to Main', async () => {
    await mount()
    await until(() => !!rowForMsg(2))

    const replyBtn = [...rowForMsg(2).querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === 'Reply in thread')!
    replyBtn.click()
    await settle(30)
    await until(() => !!panel() && where === '/chat/librarian?reply=2')
    expect(panel()!.querySelector('[data-testid="reply-thread-parent"]')!.textContent).toContain('Earlier answer in main')

    const back = panel()!.querySelector('[data-testid="thread-pane-back"]') as HTMLButtonElement
    back.click()
    await until(() => !panel() && where === '/chat/librarian')
    expect(panel()).toBeNull()
  })

  it('[c4] a reload with ?reply=<id> already in the URL reopens the same thread', async () => {
    await mount('/chat/librarian?reply=2')
    await until(() => !!panel())
    expect(panel()!.querySelector('[data-testid="reply-thread-parent"]')!.textContent).toContain('Earlier answer in main')
    expect(where).toBe('/chat/librarian?reply=2')
  })

  it('[c4] a reload with ?reply=<id> AND history state.panel=true still reopens the thread, never navigates back', async () => {
    // Regression for #902812: syncing the just-mounted (pre-hydration) null
    // `lane.replyThread` out to the URL raced the async open-thread fetch and
    // cleared `?reply=<id>` — which, with `state.panel` set (as a real
    // pushed-panel entry would have), also fired `navigate(-1)`.
    await mount([
      '/chat/librarian',
      { pathname: '/chat/librarian', search: '?reply=2', state: { panel: true } },
    ])
    await until(() => !!panel())
    expect(panel()!.querySelector('[data-testid="reply-thread-parent"]')!.textContent).toContain('Earlier answer in main')
    expect(where).toBe('/chat/librarian?reply=2')
    await settle(20)
    // Still there, and the URL was never clobbered or navigated away from.
    expect(panel()).not.toBeNull()
    expect(where).toBe('/chat/librarian?reply=2')
  })

  it('[c2] Stop inside a reply thread posts thread_id and the server stops that lane', async () => {
    await mount()
    await until(() => !!rowForMsg(2))
    const replyBtn = [...rowForMsg(2).querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === 'Reply in thread')!
    replyBtn.click()
    await until(() => !!panel())
    await settle(10)

    // Hold the thread-reply POST open so `working` (and the Stop button)
    // stay true deterministically, instead of racing the mock's resolution.
    holdThreadReply = makeHold()
    typeInto(threadComposer(), 'a reply')
    await settle()
    threadComposer().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    await until(() => !!panel()!.querySelector('[data-testid="reply-thread-working"]'))

    const stopBtn = [...panel()!.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === 'Stop')!
    stopBtn.click()
    await until(() => stopped.length > 0)
    expect(stopped[0]?.threadId).toBe(900)
    // The held send is no longer needed for this assertion; release it so
    // the pending fetch does not leak into the next test.
    holdThreadReply.release()
    await settle(5)
  })

  it('[c3] ReplyThreadPanel offers to save a pasted key securely, same as Main', async () => {
    await mount()
    await until(() => !!rowForMsg(2))
    const replyBtn = [...rowForMsg(2).querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === 'Reply in thread')!
    replyBtn.click()
    await until(() => !!panel())

    await settle(10)
    typeInto(threadComposer(), 'here is sk-ant-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa')
    await settle()
    expect(panel()!.querySelector('[data-testid="paste-secret-guard"]')).not.toBeNull()
  })

  it('[c3] ReplyThreadPanel reads new bot replies aloud when "Read replies aloud" is on', async () => {
    const speak = vi.fn()
    const cancel = vi.fn()
    vi.stubGlobal('speechSynthesis', { speak, cancel, speaking: false })
    vi.stubGlobal('SpeechSynthesisUtterance', vi.fn().mockImplementation(function (this: any, text: string) { this.text = text }))
    try {
      window.localStorage.setItem('cc.agentChat.speakReplies', '1')
    } catch { /* ignore */ }

    await mount()
    await until(() => !!rowForMsg(2))
    const replyBtn = [...rowForMsg(2).querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === 'Reply in thread')!
    replyBtn.click()
    await until(() => !!panel())
    await settle(10)
    speak.mockClear()

    typeInto(threadComposer(), 'say something')
    await settle()
    threadComposer().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    await until(() => speak.mock.calls.length > 0)
    expect(speak).toHaveBeenCalled()
  })
})
