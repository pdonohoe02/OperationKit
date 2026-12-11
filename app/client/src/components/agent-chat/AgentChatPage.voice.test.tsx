// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter, Routes, Route } from 'react-router-dom'
import { openHeaderMenu, pickHeaderMenuItem } from './botHeaderTestUtils'

/* obj 901870 — dictation and spoken replies in the bot chat.

   1. The mic is shown only where the browser has speech recognition.
   2. A spoken phrase lands in the box (editable) and is sent as a normal
      message, marked `input: 'voice'`. A typed message carries no mark.
   3. A dictated message the server refuses (voice_hard_stop) comes back to the
      box and STAYS dictated: pressing Send again does not turn it into typing.
   4. Phone with the keyboard open (#901376): the mic sits beside Send; Send is
      still there and the hint line folds away.
   5. "Read replies aloud": only NEW bot answers are read; the mic silences it. */

vi.mock('../../context/AuthContext', () => ({
  useAuth: () => ({ user: { id: 2, username: 'jordan', role: 'admin' }, loading: false }),
}))

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = false
Element.prototype.scrollTo = function scrollTo() {}

async function until(ok: () => boolean, max = 400) {
  for (let i = 0; i < max && !ok(); i++) await new Promise(r => setTimeout(r, 0))
  expect(ok(), 'condition reached').toBe(true)
}
const wait = (ms: number) => new Promise(r => setTimeout(r, ms))

const BOT = {
  slug: 'alpha', name: 'Alpha', description: 'Alpha does things.', avatar: 'AL', colour: 'green',
  knowledge_folders: [], tools: ['search'], model: null, provider: null,
  version: '1.0.0', author: 'Operation Kit', source: 'file', answered_by: { id: 'demo', model: 'scripted' },
}
const row = (id: number, role: string, content: string) => ({ id, role, content, provider: null, model: null, tool_name: null, meta: null, created_at: '2026-12-04 09:00:00' })
const THREAD = { messages: [row(1, 'user', 'Hello there'), row(2, 'assistant', 'Hello back')], drafts: [], cards: [] }
const REPLIED = { ...THREAD, messages: [...THREAD.messages, row(3, 'user', 'What is open?'), row(4, 'assistant', 'Two **cards** are open: see [the board](https://x.test/board).')] }

const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { 'Content-Type': 'application/json' } })

let root: Root
let host: HTMLDivElement
let posts: Record<string, unknown>[]
let postReply: () => Response

class FakeRecognition {
  static last: FakeRecognition | null = null
  lang = ''
  continuous = false
  interimResults = false
  onresult: ((e: unknown) => void) | null = null
  onerror: ((e: { error: string }) => void) | null = null
  onend: (() => void) | null = null
  started = false
  constructor() { FakeRecognition.last = this }
  start() { this.started = true }
  stop() { this.started = false; this.onend?.() }
  abort() { this.started = false }
  hear(words: string, isFinal: boolean) {
    this.onresult?.({ resultIndex: 0, results: [Object.assign([{ transcript: words }], { isFinal })] })
  }
}

function device({ coarse, narrow, mobileWidth = narrow }: { coarse: boolean; narrow: boolean; mobileWidth?: boolean }) {
  vi.stubGlobal('matchMedia', (q: string) => ({
    media: q,
    matches: q === '(pointer: coarse)'
      ? coarse
      : /max-width:\s*639px/.test(q)
      ? narrow
      : /pointer:\s*coarse.*max-width:\s*1023px/.test(q)
      ? (coarse || mobileWidth)
      : false,
    addEventListener() {}, removeEventListener() {},
  }))
}

beforeEach(() => {
  posts = []
  postReply = () => json(REPLIED)
  FakeRecognition.last = null
  localStorage.clear()
  device({ coarse: false, narrow: false })
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method === 'POST' && /\/messages/.test(url)) { posts.push(JSON.parse(String(init.body))); return postReply() }
    if (url === '/api/agent-chat/agents') return json({ agents: [BOT], demo: false, providers: { demo: true }, default_provider: null })
    if (/^\/api\/agent-chat\/agents\/alpha\/messages/.test(url)) return json(THREAD)
    return json({})
  }))
})
afterEach(() => {
  root?.unmount()
  host?.remove()
  vi.unstubAllGlobals()
  delete (window as unknown as Record<string, unknown>).webkitSpeechRecognition
  delete (window as unknown as Record<string, unknown>).speechSynthesis
  delete (window as unknown as Record<string, unknown>).SpeechSynthesisUtterance
})

async function mount() {
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  const { AgentChatPage } = await import('./AgentChatPage')
  root.render(
    <MemoryRouter initialEntries={['/chat/alpha']}>
      <Routes>
        <Route path="/chat/:slug" element={<AgentChatPage />} />
      </Routes>
    </MemoryRouter>,
  )
  await until(() => (host.textContent ?? '').includes('Hello back'))
  return host.querySelector<HTMLTextAreaElement>('textarea#agent-chat-input')!
}

const mic = () => host.querySelector<HTMLButtonElement>('[data-testid="dictation-toggle"]')
const sendButton = () => [...host.querySelectorAll<HTMLButtonElement>('button[type="submit"]')].find(b => b.textContent?.trim() === 'Send')!
function type(box: HTMLTextAreaElement, value: string) {
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(box, value)
  box.dispatchEvent(new Event('input', { bubbles: true }))
}
const withRecognition = () => { (window as unknown as Record<string, unknown>).webkitSpeechRecognition = FakeRecognition }

describe('dictation in the bot chat composer (obj 901870)', () => {
  it('no speech recognition in this browser: no mic button', async () => {
    await mount()
    expect(mic()).toBeNull()
    expect(sendButton()).toBeTruthy()
  })

  it('a spoken phrase appears in the box and is sent as a normal message marked voice', async () => {
    withRecognition()
    const box = await mount()
    mic()!.click()
    await until(() => mic()!.getAttribute('aria-pressed') === 'true')
    const rec = FakeRecognition.last!
    expect(rec.started).toBe(true)
    expect(rec.continuous).toBe(true)
    rec.hear('what is', false)
    await until(() => /Listening: what is/.test(host.querySelector('[data-testid="dictation-status"]')?.textContent ?? ''))
    expect(box.value).toBe('')
    rec.hear('what is open', true)
    await until(() => box.value === 'What is open')
    // Editable before send, like typing.
    type(box, 'What is open?')
    await until(() => box.value === 'What is open?')
    mic()!.click()
    await until(() => mic()!.getAttribute('aria-pressed') === 'false')
    expect(host.querySelector('[data-testid="dictation-hint"]')?.textContent).toMatch(/Voice can't approve payments, credentials, DNS or Access changes, or a deploy/)
    sendButton().click()
    await until(() => posts.length === 1)
    expect(posts[0]).toMatchObject({ text: 'What is open?', input: 'voice' })
    await until(() => (host.textContent ?? '').includes('Two cards are open') || (host.textContent ?? '').includes('Two'))
    await until(() => box.value === '')
    expect(host.querySelector('[data-testid="dictation-hint"]')).toBeNull()
  })

  it('a typed message carries no voice mark', async () => {
    withRecognition()
    const box = await mount()
    type(box, 'typed words')
    await until(() => box.value === 'typed words')
    sendButton().click()
    await until(() => posts.length === 1)
    expect(posts[0].input).toBeUndefined()
  })

  it('a dictated hard-stop the server refuses comes back to the box and stays dictated', async () => {
    withRecognition()
    postReply = () => json({ error: "Not sent: voice can't move money or enter bank or payment details. Clear the box and type it to send it.", code: 'voice_hard_stop', hard_stop: 'money' }, 409)
    const box = await mount()
    mic()!.click()
    await until(() => !!FakeRecognition.last?.started)
    FakeRecognition.last!.hear('pay the invoice of $400', true)
    await until(() => box.value === 'Pay the invoice of $400')
    sendButton().click()
    await until(() => posts.length === 1)
    await until(() => /voice can't move money/.test(host.querySelector('[role="alert"]')?.textContent ?? ''))
    await until(() => box.value === 'Pay the invoice of $400')
    expect(posts[0].input).toBe('voice')
    // Sending again is still a voice message; the server refuses it again.
    sendButton().click()
    await until(() => posts.length === 2)
    expect(posts[1].input).toBe('voice')
    await until(() => box.value === 'Pay the invoice of $400')
    // Clearing the box and typing it is the way through.
    type(box, '')
    await until(() => box.value === '')
    type(box, 'Pay the invoice of $400')
    await until(() => box.value === 'Pay the invoice of $400')
    await wait(10)
    sendButton().click()
    await until(() => posts.length === 3)
    expect(posts[2].input).toBeUndefined()
  })

  it('phone with the keyboard open: mic button is hidden on mobile and Send stays visible (obj 902702)', async () => {
    withRecognition()
    device({ coarse: true, narrow: true })
    const box = await mount()
    box.focus()
    box.dispatchEvent(new FocusEvent('focusin', { bubbles: true }))
    await wait(20)
    expect(mic()).toBeNull()
    const send = sendButton()
    expect(send).toBeTruthy()
    expect(send.className).not.toMatch(/(^|\s)hidden(\s|$)/)
  })

  it('mobile-width / iPhone Duo viewport hides the mic button even without coarse pointer (obj 902702)', async () => {
    withRecognition()
    device({ coarse: false, narrow: false, mobileWidth: true })
    await mount()
    expect(mic()).toBeNull()
    expect(sendButton()).toBeTruthy()
  })

  it('says where to allow the microphone when the browser denied it', async () => {
    withRecognition()
    await mount()
    mic()!.click()
    await until(() => !!FakeRecognition.last?.started)
    FakeRecognition.last!.onerror?.({ error: 'not-allowed' })
    FakeRecognition.last!.stop()
    await until(() => /site settings icon/i.test(host.textContent ?? ''))
  })

  it('owns the fault when the site policy blocks the microphone (obj 902645)', async () => {
    withRecognition()
    const doc = document as unknown as Record<string, unknown>
    doc.featurePolicy = { allowsFeature: () => false }
    try {
      await mount()
      mic()!.click()
      await until(() => !!FakeRecognition.last?.started)
      FakeRecognition.last!.onerror?.({ error: 'not-allowed' })
      FakeRecognition.last!.stop()
      await until(() => /fault on our side/i.test(host.textContent ?? ''))
      expect(host.textContent ?? '').not.toMatch(/address bar/i)
    } finally {
      delete doc.featurePolicy
    }
  })
})

describe('read replies aloud (obj 901870, phase 2 slice)', () => {
  function withSpeech() {
    const synth = { speak: vi.fn(), cancel: vi.fn() }
    ;(window as unknown as Record<string, unknown>).speechSynthesis = synth
    ;(window as unknown as Record<string, unknown>).SpeechSynthesisUtterance = class { text: string; lang = ''; onend: (() => void) | null = null; onerror: (() => void) | null = null; constructor(t: string) { this.text = t } }
    return synth
  }
  // obj 902441: read aloud / Mute is an item of the header's ⋯ menu.
  const menu = () => openHeaderMenu(host)
  const closeMenu = () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))

  it('no speech synthesis: no read-aloud item', async () => {
    await mount()
    const items = await menu()
    expect(items.some(i => /read replies aloud/i.test(i))).toBe(false)
    closeMenu()
  })

  it('reads only NEW bot replies, as plain words, once switched on; the mic silences it', async () => {
    const synth = withSpeech()
    withRecognition()
    const box = await mount()
    expect(await menu()).toContain('Read replies aloud')
    await pickHeaderMenuItem(host, 'Read replies aloud')
    await until(() => localStorage.getItem('cc.agentChat.speakReplies') === '1')
    await wait(20)
    expect(synth.speak).not.toHaveBeenCalled() // history is never read
    expect(localStorage.getItem('cc.agentChat.speakReplies')).toBe('1')
    type(box, 'What is open?')
    await until(() => box.value === 'What is open?')
    sendButton().click()
    await until(() => synth.speak.mock.calls.length === 1)
    expect((synth.speak.mock.calls[0][0] as { text: string }).text).toBe('Two cards are open: see the board.')
    synth.cancel.mockClear()
    mic()!.click() // barge-in
    expect(synth.cancel).toHaveBeenCalled()
    expect(await menu()).toContain('Mute: stop reading replies aloud')
    await pickHeaderMenuItem(host, 'Mute: stop reading replies aloud')
    await until(() => localStorage.getItem('cc.agentChat.speakReplies') === '0')
  })
})
