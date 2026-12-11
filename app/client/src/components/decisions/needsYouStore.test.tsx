// @vitest-environment jsdom
/*
 * obj 902546: Operator answered a decision and the Needs you badges kept the old
 * count for a while. Every badge now reads ONE store (needsYouStore.ts):
 * answering drops the nav badge AND that bot's badge in the same render, a
 * failed answer puts them back, a poll that started before the answer cannot
 * bring the old number back, and the server's `decisions_changed` ping makes
 * another tab re-read at once.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import type { ReactNode } from 'react'
import { flushSync } from 'react-dom'
import { createRoot, type Root } from 'react-dom/client'
import { needsYouNow } from '@operationkit/shared'
import { NeedsYouBadge } from './NeedsYouBadge'
import { useBotStatus } from '../agent-chat/useBotStatus'
import { postDecision } from './DecisionBriefing'
import { deriveBotStatus, deriveQueueCount,
  deriveQueueSplit, type NeedsYouState } from './needsYouStore'
import { dispatchServerMessage } from '../../hooks/useWebSocket'

async function flush() {
  for (let i = 0; i < 3; i++) {
    await Promise.resolve()
    await new Promise(r => setTimeout(r, 0))
  }
  flushSync(() => {})
}

let host: HTMLElement | null = null
let root: Root | null = null
function mount(node: ReactNode): HTMLElement {
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  flushSync(() => root!.render(node))
  return host
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

function botStatus(needs: number, decisionCards: Record<string, number[]>, total = needs) {
  return {
    bots: {
      dev: { slug: 'dev', state: needs > 0 ? 'waiting' : 'idle', line: needs > 0 ? 'Needs you on #101' : 'Idle', focus_id: needs > 0 ? 101 : null, counts: { running: 0, review: 0, queued: 0, done: 0, needs_you: needs, review_only: 0 }, decision_cards: decisionCards },
      cto: { slug: 'cto', state: 'waiting', line: 'Needs you', focus_id: 300, counts: { running: 0, review: 0, queued: 0, done: 0, needs_you: 1, review_only: 0 }, decision_cards: { '300': [30] } },
    },
    needs_you_total: total + 1,
    review_only_total: 0,
  }
}

/** A promise the test resolves by hand, to hold a request in flight. */
function deferred<T>() {
  let resolve!: (v: T) => void
  const promise = new Promise<T>(r => { resolve = r })
  return { promise, resolve }
}

type Handler = (url: string, init?: RequestInit) => Promise<Response> | Response
let queueReplies: Array<Handler>
let botReplies: Array<Handler>
let decide: Handler
let calls: string[]

beforeEach(() => {
  calls = []
  // Server truth before the answer: decisions 11 + 30 open; card #101 (dev) is in Needs you only for #11.
  queueReplies = []
  botReplies = []
  decide = () => json({ decision: { id: 11, state: 'decided' }, outcome: 'sent' })
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    calls.push(`${init?.method ?? 'GET'} ${url}`)
    if (url === '/api/decisions/queue/count') return (queueReplies.shift() ?? (() => json({ count: 2, ids: [11, 30] })))(url, init)
    if (url === '/api/agent-chat/bot-status') return (botReplies.shift() ?? (() => json(botStatus(1, { '101': [11] }))))(url, init)
    if (url === '/api/decisions/11/decide') return decide(url, init)
    return json({})
  }))
})

afterEach(() => {
  flushSync(() => root?.unmount())
  host?.remove()
  host = null
  root = null
})

function Bots() {
  const { status } = useBotStatus()
  const dev = needsYouNow(status?.bots.dev?.counts)
  const total = Math.max(0, (status?.needs_you_total ?? 0) - (status?.review_only_total ?? 0))
  return (
    <>
      <span data-testid="dev-needs-you">{dev}</span>
      <span data-testid="bots-total">{total}</span>
    </>
  )
}
function Screen() {
  return (
    <>
      <NeedsYouBadge />
      <Bots />
    </>
  )
}
function read(el: HTMLElement) {
  return {
    nav: el.querySelector('[data-testid="needs-you-badge"]')?.getAttribute('data-count') ?? null,
    dev: Number(el.querySelector('[data-testid="dev-needs-you"]')?.textContent),
    total: Number(el.querySelector('[data-testid="bots-total"]')?.textContent),
  }
}

describe('Needs you badges clear the instant a decision is answered (obj 902546)', () => {
  it('drops the nav badge and that bot\'s badge in the same render, before the server answers', async () => {
    const el = mount(<Screen />)
    await flush()
    expect(read(el)).toEqual({ nav: '2', dev: 1, total: 2 })

    const held = deferred<Response>()
    decide = () => held.promise
    let sent!: Promise<unknown>
    // One synchronous flush after the click handler's call: no poll, no response yet.
    flushSync(() => { sent = postDecision(11, { choice: 'A' }) })
    expect(read(el)).toEqual({ nav: '1', dev: 0, total: 1 })
    // The other bot's card (decision #30) is untouched.
    held.resolve(json({ decision: { id: 11, state: 'decided' }, outcome: 'sent' }))
    await sent
    await flush()
    queueReplies.push(() => json({ count: 1, ids: [30] }))
    expect(read(el)).toEqual({ nav: '1', dev: 0, total: 1 })
  })

  it('a failed answer puts both badges back and the error still reaches the caller', async () => {
    const el = mount(<Screen />)
    await flush()
    const held = deferred<Response>()
    decide = () => held.promise
    let sent!: Promise<unknown>
    flushSync(() => { sent = postDecision(11, { choice: 'A' }) })
    expect(read(el)).toEqual({ nav: '1', dev: 0, total: 1 })
    held.resolve(json({ error: 'That did not go through' }, 500))
    await expect(sent).rejects.toThrow()
    await flush()
    expect(read(el)).toEqual({ nav: '2', dev: 1, total: 2 })
  })

  it('an ask the server already cleared (decision_stale) stays gone', async () => {
    const el = mount(<Screen />)
    await flush()
    decide = () => json({ error: 'no longer needed', code: 'decision_stale', decision: { id: 11, state: 'withdrawn' } }, 409)
    await expect(postDecision(11, { choice: 'A' })).rejects.toThrow()
    await flush()
    expect(read(el)).toEqual({ nav: '1', dev: 0, total: 1 })
  })

  it('a poll that started before the answer cannot bring the old count back', async () => {
    const el = mount(<Screen />)
    await flush()
    expect(read(el).nav).toBe('2')

    // A focus poll goes out and hangs, still listing #11 (it started before the answer).
    const staleQueue = deferred<Response>()
    const staleBots = deferred<Response>()
    queueReplies.push(() => staleQueue.promise)
    botReplies.push(() => staleBots.promise)
    window.dispatchEvent(new Event('focus'))
    await Promise.resolve()

    // The answer lands; the re-read it triggers already sees the server without #11.
    queueReplies.push(() => json({ count: 1, ids: [30] }))
    botReplies.push(() => json(botStatus(0, {})))
    await postDecision(11, { choice: 'A' })
    await flush()
    expect(read(el)).toEqual({ nav: '1', dev: 0, total: 1 })

    // Now the stale poll finally answers with the old numbers.
    staleQueue.resolve(json({ count: 2, ids: [11, 30] }))
    staleBots.resolve(json(botStatus(1, { '101': [11] })))
    await flush()
    expect(read(el)).toEqual({ nav: '1', dev: 0, total: 1 })
  })

  it('a stale poll that answers BEFORE the re-read still hides the answered decision', async () => {
    const el = mount(<Screen />)
    await flush()
    const staleQueue = deferred<Response>()
    queueReplies.push(() => staleQueue.promise)
    window.dispatchEvent(new Event('focus'))
    await Promise.resolve()
    flushSync(() => { void postDecision(11, { choice: 'A' }) })
    staleQueue.resolve(json({ count: 2, ids: [11, 30] }))
    await flush()
    expect(read(el).nav).toBe('1')
  })

  it('another tab re-reads both counts on the server\'s decisions_changed ping', async () => {
    const el = mount(<Screen />)
    await flush()
    expect(read(el)).toEqual({ nav: '2', dev: 1, total: 2 })
    // Answered on another device: the server now lists only #30.
    queueReplies.push(() => json({ count: 1, ids: [30] }))
    botReplies.push(() => json(botStatus(0, {})))
    calls = []
    flushSync(() => dispatchServerMessage({ type: 'decisions_changed', payload: { ids: [11], workspaces: ['operationkit'] } }))
    await flush()
    expect(calls).toEqual(expect.arrayContaining(['GET /api/decisions/queue/count', 'GET /api/agent-chat/bot-status']))
    expect(read(el)).toEqual({ nav: '1', dev: 0, total: 1 })
  })
})

describe('other tabs of this browser (BroadcastChannel)', () => {
  it('tells other tabs once, and a message from another tab drops the count here without echoing back', async () => {
    const posted: unknown[] = []
    const channels: Array<{ onmessage: ((e: MessageEvent) => void) | null }> = []
    class FakeChannel {
      onmessage: ((e: MessageEvent) => void) | null = null
      constructor() { channels.push(this) }
      postMessage(m: unknown) { posted.push(m) }
      close() {}
    }
    vi.stubGlobal('BroadcastChannel', FakeChannel)
    const el = mount(<Screen />)
    await flush()
    await postDecision(11, { choice: 'A' })
    expect(posted).toEqual([{ type: 'answered', id: 11 }])

    // Another tab answered #30 (cto's card).
    posted.length = 0
    flushSync(() => channels[0].onmessage?.({ data: { type: 'answered', id: 30 } } as MessageEvent))
    expect(read(el).nav).toBe('0')
    expect(posted).toEqual([])
  })
})

describe('derived counts (pure)', () => {
  const base = (answered: number[]): NeedsYouState => ({
    queue: { count: 3, ids: [1, 2, 3], seq: 1, startedAt: 0 },
    bot: {
      seq: 2,
      startedAt: 0,
      status: {
        bots: {
          a: { slug: 'a', state: 'waiting', line: 'Needs you on #10', focus_id: 10, counts: { running: 0, review: 0, queued: 0, done: 0, needs_you: 2 }, decision_cards: { '10': [1, 2] } },
          b: { slug: 'b', state: 'waiting', line: 'Needs you on #10', focus_id: 10, counts: { running: 1, review: 0, queued: 0, done: 0, needs_you: 1 }, decision_cards: { '10': [1, 2] } },
        },
        needs_you_total: 2,
      },
    },
    answered: new Map(answered.map(id => [id, { at: 1, confirmedSeq: null }])),
  })

  it('obj 902547: the per-agent split comes from the same visible ids, so it always adds up to the badge', () => {
    const s = { ...base([2]), queue: { count: 3, ids: [1, 2, 3], botOf: { 1: 'a', 2: 'a', 3: null }, seq: 1, startedAt: 0 } }
    expect(deriveQueueSplit(s)).toEqual({ byBot: { a: 1 }, other: 1 })
    expect(deriveQueueCount(s)).toBe(2)
    // An older server with counts only: any gap is "other".
    const old = { ...base([]), queue: { count: 3, ids: null, byBot: { b: 1 }, seq: 1, startedAt: 0 } }
    expect(deriveQueueSplit(old)).toEqual({ byBot: { b: 1 }, other: 2 })
  })

  it('the nav count subtracts answered ids', () => {
    expect(deriveQueueCount(base([2]))).toBe(2)
  })

  it('a card leaves a bot\'s count only once EVERY decision on it is answered, and the total counts it once', () => {
    expect(deriveBotStatus(base([1]))!.bots.a.counts.needs_you).toBe(2)
    const s = deriveBotStatus(base([1, 2]))!
    expect(s.bots.a.counts.needs_you).toBe(1)
    expect(s.bots.b.counts.needs_you).toBe(0)
    expect(s.bots.b.state).toBe('running')
    expect(s.needs_you_total).toBe(1)
  })

  it('an older server with no ids subtracts answers made after the read went out', () => {
    const s = base([])
    s.queue = { count: 3, ids: null, seq: 1, startedAt: 100 }
    s.answered = new Map([[9, { at: 200, confirmedSeq: null }], [8, { at: 50, confirmedSeq: null }]])
    expect(deriveQueueCount(s)).toBe(2)
  })

  it('L-27 A5+C4(A): scopes counts by workspace and preserves non-decision blockers when a decision is answered', () => {
    const s: NeedsYouState = {
      queue: null,
      bot: null,
      queueByWs: {
        operationkit: {
          count: 3,
          ids: [10],
          botOf: { '10': 'dev-bot' },
          blockersCount: 2,
          blockersByBot: { 'example-cto': 1 },
          blockersOther: 1,
          seq: 1,
          startedAt: 0,
        },
        'your-org': {
          count: 1,
          ids: [],
          botOf: {},
          blockersCount: 1,
          blockersByBot: { 'example-cto': 1 },
          blockersOther: 0,
          seq: 2,
          startedAt: 0,
        },
      },
      answered: new Map([[10, { at: 1, confirmedSeq: null }]]),
    }
    // Decision #10 was answered in this tab -> only the 2 non-decision blockers remain in operationkit.
    expect(deriveQueueCount(s, 'operationkit')).toBe(2)
    expect(deriveQueueSplit(s, 'operationkit')).toEqual({ byBot: { 'example-cto': 1 }, other: 1 })
    // your-org keeps its own workspace-scoped non-decision blocker.
    expect(deriveQueueCount(s, 'your-org')).toBe(1)
    expect(deriveQueueSplit(s, 'your-org')).toEqual({ byBot: { 'example-cto': 1 }, other: 0 })
    // Unloaded "all" scope stays null rather than leaking a single workspace's count.
    expect(deriveQueueCount(s, 'all')).toBeNull()
  })
})
