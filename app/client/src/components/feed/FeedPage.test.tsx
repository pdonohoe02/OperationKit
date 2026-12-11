// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { flushSync } from 'react-dom'
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from 'react-router-dom'

/* obj 902316 — the Feed page (Calm redesign 8/9). Drives the REAL page against
   a stubbed fetch, so the query strings it sends are the ones
   GET /api/loops/feed accepts (routes/loops.ts 400s on any other param).

   Proves: loops off = no feed request; the first load asks for ONE page only;
   pinned decision loops sit on top with Review; the rest are grouped open →
   ready to close → closed with Operator's chip colours and a goal line; the next
   page loads when the end scrolls into view (IntersectionObserver) and a
   repeated loop is dropped; skeleton, error + retry, "all caught up", empty
   state; filters send only supported params. */

vi.mock('../../context/AuthContext', () => ({
  useAuth: () => ({ user: { id: 1, username: 'operator', role: 'admin', workspaces: [] }, loading: false }),
}))

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = false

import { resetLoopsEnabledForTest } from '../loops/loops-api'

const counts = (total = 0) => ({ needs_you: 0, working: total, queued: 0, review: 0, done: 0, cancelled: 0, total })
const row = (id: number, p: Record<string, unknown> = {}) => ({
  id, ref: `L-${id}`, url: `https://x/loops/${id}`, workspace: 'ops', title: `Loop ${id}`, goal: `Goal of loop ${id}`,
  state: 'open', display_status: 'working', status_label: 'Working', health: 'ok', stuck_reason: null,
  owner_bot: 'okit-dev', helpers: [], requested_by: { id: 2, username: 'dana' }, origin_kind: 'chat',
  card_counts: counts(3), open_decisions: 0, latest_update: null,
  last_activity_at: '2026-12-04T10:00:00Z', last_bot_activity_at: null,
  created_at: '2026-12-01T10:00:00Z', updated_at: '2026-12-04T10:00:00Z', completed_at: null, closed_at: null,
  group: 'active', ...p,
})
const PINNED = [
  row(30, {
    title: 'Pricing page refresh', goal: 'Raise Pro to $59 for new customers', display_status: 'needs_you', status_label: 'Needs you',
    open_decisions: 1, decision: { id: 7, question: 'Approve the pricing change?', created_at: '2026-12-04T09:00:00Z' }, group: undefined,
  }),
]
const PAGE1 = {
  pinned: PINNED,
  pinned_total: 1,
  loops: [
    row(21, { title: 'December outbound sequence', latest_update: { id: 1, at: '2026-12-04T09:00:00Z', actor_type: 'bot', actor: 'okit-dev', kind: 'update', body: 'Drafted step 2\nmore' } }),
    row(17, { title: 'PR chores, end to end', state: 'review', display_status: 'review', status_label: 'Complete, waiting for review', group: 'review' }),
  ],
  next_cursor: 'c1',
  limit: 20,
}
const PAGE2 = {
  pinned: null,
  pinned_total: null,
  loops: [
    row(17, { title: 'PR chores, end to end', state: 'review', display_status: 'review', group: 'review' }), // repeated: dropped
    row(9, { title: 'Mobile composer fix', state: 'closed', display_status: 'closed', status_label: 'Closed', group: 'closed', goal: 'Stop the message box overflowing' }),
  ],
  next_cursor: null,
  limit: 20,
}
const agent = (slug: string, name: string) => ({ slug, name, avatar: name.slice(0, 2).toUpperCase(), colour: 'blue' })

let calls: string[] = []
let disabled = false
let feedAnswer: (url: string) => Response | Promise<Response>
let root: Root
let host: HTMLDivElement
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { 'Content-Type': 'application/json' } })

/** A controllable IntersectionObserver: `intersect()` tells every live observer its target is visible. */
let observers: Array<{ cb: IntersectionObserverCallback; el: Element | null; live: boolean }> = []
class FakeIO {
  rec: { cb: IntersectionObserverCallback; el: Element | null; live: boolean }
  constructor(cb: IntersectionObserverCallback) { this.rec = { cb, el: null, live: true }; observers.push(this.rec) }
  observe(el: Element) { this.rec.el = el }
  disconnect() { this.rec.live = false }
  unobserve() {}
  takeRecords() { return [] }
}
function intersect() {
  for (const o of observers.filter(x => x.live && x.el)) {
    o.cb([{ isIntersecting: true, target: o.el! } as unknown as IntersectionObserverEntry], o as unknown as IntersectionObserver)
  }
}

async function settle(n = 12) {
  for (let i = 0; i < n; i++) await new Promise(r => setTimeout(r, 0))
  flushSync(() => {})
}

function Where() {
  return <div data-testid="where">{useLocation().pathname}</div>
}

/** The current address and its history state, for the filter tests (obj 902675). */
let feedUrl: { search: string; state: unknown } = { search: '', state: null }
function FeedUrl() {
  const loc = useLocation()
  feedUrl = { search: loc.search, state: loc.state }
  return null
}

async function mount(workspace?: string, entry = '/feed') {
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  const { FeedPage } = await import('./FeedPage')
  flushSync(() => root.render(
    <MemoryRouter initialEntries={[entry]}>
      <FeedUrl />
      <Routes>
        <Route path="/feed" element={<FeedPage workspace={workspace} />} />
        <Route path="*" element={<Where />} />
      </Routes>
    </MemoryRouter>,
  ))
  await settle()
}

const feedCalls = () => calls.filter(u => u.startsWith('/api/loops/feed'))
const params = (u: string) => new URL(`http://x${u}`).searchParams
const $ = (sel: string) => host.querySelector(sel) as HTMLElement | null
const $$ = (sel: string) => Array.from(host.querySelectorAll(sel)) as HTMLElement[]
const loopIds = () => $$('[data-testid="feed-loop"]').map(e => Number(e.dataset.loop))

beforeEach(() => {
  calls = []
  disabled = false
  observers = []
  resetLoopsEnabledForTest()
  vi.stubGlobal('IntersectionObserver', FakeIO)
  feedAnswer = url => json(params(url).get('cursor') ? PAGE2 : PAGE1)
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    calls.push(url)
    if (url === '/api/loops/status') return json({ enabled: !disabled })
    if (url.startsWith('/api/loops') && disabled) return json({ error: 'off', code: 'loops_disabled' }, 403)
    if (url === '/api/agent-chat/agents') return json({ agents: [agent('okit-dev', 'Operation Kit'), agent('cto', 'Example CTO')] })
    if (url.startsWith('/api/loops/feed')) return feedAnswer(url)
    // One loop's page (the foldable pane): not needed here beyond being asked for.
    if (/^\/api\/loops\/\d+$/.test(url)) return json({ error: 'not found' }, 404)
    return json({})
  }))
})
afterEach(() => {
  flushSync(() => root.unmount())
  host.remove()
  vi.unstubAllGlobals()
})

describe('Feed page (obj 902316)', () => {
  it('while loops are off it says so and asks for no feed at all', async () => {
    disabled = true
    await mount()
    expect(host.textContent).toContain('Loops are switched off on this install')
    expect(feedCalls()).toEqual([])
  })

  it('the first load asks for one page only: limit 20, no cursor, only supported params', async () => {
    await mount('ops')
    expect(feedCalls()).toHaveLength(1)
    const p = params(feedCalls()[0])
    expect(p.get('limit')).toBe('20')
    expect(p.get('cursor')).toBeNull()
    expect(p.get('workspace')).toBe('ops')
    for (const k of p.keys()) expect(['workspace', 'owner_bot', 'requested_by', 'cursor', 'limit']).toContain(k)
  })

  it('obj 902452: a pinned row shows the decision itself, answerable from the list, and it leaves on answer', async () => {
    const decision = {
      id: 7, objective_id: null, loop_id: 30, workspace: 'ops', agent_slug: 'okit-dev', source: 'bot', state: 'open', incomplete: false, flags: [],
      briefing: { context: 'New customers only; current plans keep $49.', question: 'Approve the pricing change?', options: [
        { key: 'A', label: 'Approve $59', pros: [], cons: [], next: 'I ship it.' },
        { key: 'B', label: 'Keep $49', pros: [], cons: [], next: 'I close the loop.' },
      ], recommended: 'A', recommended_why: 'Margin.' },
      raw_note: null, chosen: null, thread: [], created_at: '2026-12-04 09:00:00', updated_at: '2026-12-04 09:00:00',
    }
    const posts: Array<{ url: string; body: unknown }> = []
    const base = (globalThis.fetch as unknown as (u: string, i?: RequestInit) => Promise<Response>)
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/decisions/7') return json({ decision })
      if (url === '/api/decisions/7/decide') {
        posts.push({ url, body: JSON.parse(String(init?.body)) })
        return json({ decision: { ...decision, state: 'decided', chosen: 'A' }, outcome: 'delivered', outcome_text: 'Sent to Operation Kit.', can_reopen: false })
      }
      return base(url, init)
    }))
    await mount()
    const item = $('[data-testid="feed-pinned-item"]')!
    const inline = item.querySelector('[data-testid="inline-decision"]')!
    expect(inline).toBeTruthy()
    expect(inline.querySelector('[data-testid="inline-decision-question"]')!.textContent).toBe('Approve the pricing change?')
    expect(inline.querySelector('[data-testid="inline-decision-context"]')!.textContent).toBe('New customers only; current plans keep $49.')
    const buttons = Array.from(inline.querySelectorAll<HTMLButtonElement>('[data-testid="inline-decision-option"]'))
    expect(buttons.map(b => b.dataset.key)).toEqual(['A', 'B'])
    expect(inline.querySelector('[data-testid="inline-decision-reply-toggle"]')).toBeTruthy()
    const before = feedCalls().length
    buttons[0].click()
    await settle()
    expect(posts).toEqual([{ url: '/api/decisions/7/decide', body: { choice: 'A' } }])
    expect(item.querySelector('[data-testid="inline-decision"]')).toBeNull()
    // The answer refreshes the feed, so the loop drops out of "Needs a decision" on the server's word.
    expect(feedCalls().length).toBeGreaterThan(before)
  })

  it('pins loops that need a decision on top, with the ask, the goal and Review', async () => {
    await mount()
    const pinned = $('[data-testid="feed-pinned"]')!
    expect(pinned.textContent).toContain('Needs a decision')
    const item = $('[data-testid="feed-pinned-item"]')!
    expect(item.dataset.loop).toBe('30')
    expect(item.textContent).toContain('Pricing page refresh')
    expect(item.querySelector('[data-testid="loop-goal"]')!.textContent).toBe('Goal: Raise Pro to $59 for new customers')
    expect(item.querySelector('[data-testid="feed-pinned-ask"]')!.textContent).toBe('Approve the pricing change?')
    expect(item.querySelector('[data-tone="needs"]')!.textContent).toContain('Needs you')
    // The pinned section comes before the list.
    const list = $('[data-testid="feed-list"]')!
    expect(pinned.compareDocumentPosition(list) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    // Review opens the loop, where the decision is answered.
    const review = Array.from(item.querySelectorAll('button')).find(b => b.textContent === 'Review')!
    review.click()
    await settle()
    expect($('[data-testid="where"]')!.textContent).toBe('/loops/30')
  })

  it('lists the rest grouped open → ready to close, with Operator\'s chip colours, a goal line and the meta line', async () => {
    await mount()
    expect(loopIds()).toEqual([21, 17])
    expect($$('[data-testid="feed-group"]').map(e => e.dataset.group)).toEqual(['active', 'review'])
    const open = $('[data-testid="feed-loop"][data-loop="21"]')!
    expect(open.querySelector('[data-tone="working"]')!.textContent).toContain('Working')
    expect(open.querySelector('[data-testid="loop-goal"]')!.textContent).toBe('Goal: Goal of loop 21')
    expect(open.textContent).toContain('Operation Kit · 3 cards · last: Drafted step 2 ·')
    const review = $('[data-testid="feed-loop"][data-loop="17"]')!
    // Violet "Ready for review", never the orange needs-you chip.
    expect(review.querySelector('[data-tone="review"]')!.textContent).toContain('Ready for review')
    expect(review.querySelector('[data-tone="needs"]')).toBeNull()
    expect(review.querySelector('a')!.getAttribute('href')).toBe('/loops/17')
    expect($('[data-testid="feed-end"]')).toBeNull()
  })

  it('loads the next page when the end scrolls into view, drops a repeated loop, then says all caught up', async () => {
    await mount()
    expect(feedCalls()).toHaveLength(1)
    intersect()
    await settle()
    expect(feedCalls()).toHaveLength(2)
    expect(params(feedCalls()[1]).get('cursor')).toBe('c1')
    expect(loopIds()).toEqual([21, 17, 9])
    expect($$('[data-testid="feed-group"]').map(e => e.dataset.group)).toEqual(['active', 'review', 'closed'])
    expect($('[data-testid="feed-loop"][data-loop="9"] [data-tone="ok"]')!.textContent).toContain('Closed')
    expect($('[data-testid="feed-end"]')!.textContent).toContain('You are all caught up')
    // Nothing more to fetch: another intersection asks for nothing.
    intersect()
    await settle()
    expect(feedCalls()).toHaveLength(2)
  })

  it('one page in flight at a time, however often the sentinel fires', async () => {
    let release!: () => void
    feedAnswer = url => params(url).get('cursor')
      ? new Promise<Response>(r => { release = () => r(json(PAGE2)) })
      : json(PAGE1)
    await mount()
    intersect()
    intersect()
    intersect()
    await settle()
    expect(feedCalls()).toHaveLength(2)
    expect($('[data-testid="feed-loading-more"]')).not.toBeNull()
    release()
    await settle()
    expect($('[data-testid="feed-loading-more"]')).toBeNull()
  })

  it('shows a skeleton while the first page is on its way', async () => {
    let release!: () => void
    feedAnswer = () => new Promise<Response>(r => { release = () => r(json(PAGE1)) })
    await mount()
    expect($('[data-testid="feed-loading"]')).not.toBeNull()
    expect($('[data-testid="feed-loop"]')).toBeNull()
    release()
    await settle()
    expect($('[data-testid="feed-loading"]')).toBeNull()
    expect(loopIds()).toEqual([21, 17])
  })

  it('a failed first page shows an error with Try again, which reloads', async () => {
    let fail = true
    feedAnswer = url => (fail ? json({ error: 'Server is busy' }, 500) : json(params(url).get('cursor') ? PAGE2 : PAGE1))
    await mount()
    const alert = $('[data-testid="feed-error"]')!
    expect(alert.textContent).toContain('Could not load the feed')
    fail = false
    Array.from(alert.querySelectorAll('button')).find(b => b.textContent === 'Try again')!.click()
    await settle()
    expect($('[data-testid="feed-error"]')).toBeNull()
    expect(loopIds()).toEqual([21, 17])
  })

  it('a failed later page keeps what is shown and offers Try again', async () => {
    let fail = true
    feedAnswer = url => (params(url).get('cursor') ? (fail ? json({ error: 'nope' }, 500) : json(PAGE2)) : json(PAGE1))
    await mount()
    intersect()
    await settle()
    expect(loopIds()).toEqual([21, 17])
    const alert = $('[data-testid="feed-more-error"]')!
    expect(alert.textContent).toContain('Could not load more loops')
    fail = false
    Array.from(alert.querySelectorAll('button')).find(b => b.textContent === 'Try again')!.click()
    await settle()
    expect(loopIds()).toEqual([21, 17, 9])
  })

  it('an empty feed shows the empty state, not an empty list', async () => {
    feedAnswer = () => json({ pinned: [], pinned_total: 0, loops: [], next_cursor: null, limit: 20 })
    await mount()
    expect(host.textContent).toContain('No loops yet')
    expect($('[data-testid="feed-pinned"]')).toBeNull()
    expect($('[data-testid="feed-end"]')).toBeNull()
  })

  it('without IntersectionObserver a Show more button loads the next page', async () => {
    vi.stubGlobal('IntersectionObserver', undefined)
    await mount()
    const more = $('[data-testid="feed-show-more"]') as HTMLButtonElement
    expect(more).not.toBeNull()
    more.click()
    await settle()
    expect(loopIds()).toEqual([21, 17, 9])
  })

  it('Mine asks for the person\'s own loops and starts again from the first page', async () => {
    await mount()
    const mine = Array.from(host.querySelectorAll('button')).find(b => b.textContent === 'Mine')!
    mine.click()
    await settle()
    const last = params(feedCalls().at(-1)!)
    expect(last.get('requested_by')).toBe('me')
    expect(last.get('cursor')).toBeNull()
    expect(mine.getAttribute('aria-pressed')).toBe('true')
  })

  it('the filters live in the URL, so coming back to the Feed keeps them (obj 902675)', async () => {
    await mount()
    const mine = () => Array.from(host.querySelectorAll('button')).find(b => b.textContent === 'Mine')!
    mine().click()
    await settle()
    expect(feedUrl.search).toBe('?asked=me')
    mine().click()
    await settle()
    expect(feedUrl.search).toBe('')
    expect(params(feedCalls().at(-1)!).get('requested_by')).toBeNull()
  })

  it('opening /feed with filters in the URL asks for the filtered list, and a loop opened from it remembers them', async () => {
    await mount(undefined, '/feed?bot=okit-dev&asked=me')
    const first = params(feedCalls()[0])
    expect(first.get('owner_bot')).toBe('okit-dev')
    expect(first.get('requested_by')).toBe('me')
    expect(Array.from(host.querySelectorAll('button')).find(b => b.textContent === 'Mine')!.getAttribute('aria-pressed')).toBe('true')
    // The loop's own page gets the Feed's filters in its history state: its "Back to Feed" returns to them.
    const row = $('[data-testid="feed-loop"] a')!
    row.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }))
    await settle()
    expect($('[data-testid="where"]')!.textContent).toMatch(/^\/loops\/\d+$/)
    expect(feedUrl.state).toEqual({ feedSearch: '?bot=okit-dev&asked=me' })
  })
})

/* obj 902317 (Calm 9/9): a foldable opened flat shows the Feed on the left
   screen and the loop you pick on the right, instead of leaving the Feed. */
describe('Feed on a foldable opened flat (obj 902317)', () => {
  beforeEach(() => {
    vi.stubGlobal('matchMedia', (q: string) => ({
      matches: q.includes('horizontal-viewport-segments'),
      media: q,
      addEventListener: () => {},
      removeEventListener: () => {},
    }))
  })

  it('opens the first loop in the right pane, and Review or a row swaps it without leaving the Feed', async () => {
    await mount()
    expect($('[data-testid="feed-two-pane"]')!.classList.contains('fold-panes')).toBe(true)
    const pane = $('[data-testid="feed-pane"]')!
    expect(pane.classList.contains('fold-pane-detail')).toBe(true)
    // The pinned loop is picked first: the pane asks for it and the row is marked.
    expect(calls).toContain('/api/loops/30')
    expect($('[data-testid="feed-pinned-item"]')!.getAttribute('aria-current')).toBe('true')
    // A plain click on a row shows that loop in the pane; the route stays /feed.
    const link = $('[data-testid="feed-loop"][data-loop="21"] a')!
    link.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }))
    await settle()
    expect($('[data-testid="where"]')).toBeNull()
    expect(calls).toContain('/api/loops/21')
    expect($('[data-testid="feed-loop"][data-loop="21"]')!.getAttribute('aria-current')).toBe('true')
    expect($('[data-testid="feed-pinned-item"]')!.getAttribute('aria-current')).toBeNull()
    // Review on the pinned loop brings it back, still on the Feed.
    Array.from($('[data-testid="feed-pinned-item"]')!.querySelectorAll('button')).find(b => b.textContent === 'Review')!.click()
    await settle()
    expect($('[data-testid="where"]')).toBeNull()
    expect($('[data-testid="feed-pinned-item"]')!.getAttribute('aria-current')).toBe('true')
  })
})

/* obj 902414 — below 1280px (phone, Duo single or opened flat, tablets) the
   Feed drills in like Bots and Needs you (obj 902375): the list alone, a
   picked loop full-width with the list hidden (still mounted) and Back, the
   open loop in the URL (?loop=<id>) so the browser's Back returns to the list,
   and a link to a loop that is gone shows the list with a short note. jsdom
   does no layout, so "hidden" is asserted through the `hidden` class. */
describe('Feed drill-in below 1280px (obj 902414)', () => {
  let where: { pathname: string; search: string; state: unknown }
  let go: (delta: number) => void
  function Probe() {
    const loc = useLocation()
    where = { pathname: loc.pathname, search: loc.search, state: loc.state }
    const navigate = useNavigate()
    go = d => { void navigate(d) }
    return null
  }
  const loopDetail = (id: number) => ({
    id, ref: `L-${id}`, workspace: 'ops', title: `Loop ${id} detail`, goal: `Goal of loop ${id}`, context: null,
    state: 'open', display_status: 'working', status_label: 'Working', health: 'ok', stuck_reason: null, stuck_since: null,
    owner_bot: 'okit-dev', helpers: [], requested_by: { id: 2, username: 'dana' }, origin_kind: 'chat', origin_ref: null,
    origin_excerpt: null, origin_why: null, card_counts: counts(0), open_decisions: 0, completion_summary: null,
    completion_outcomes: null, completed_at: null, closed_at: null, closed_by: null, close_note: null, sent_back_count: 0,
    created_at: '2026-12-01T10:00:00Z', updated_at: '2026-12-04T10:00:00Z', cards: [], hidden_cards: 0, decisions: [],
    hidden_decisions: 0, goal_changes: [], timeline: { events: [], next_before: null }, viewer: { can_close: true, can_edit: true },
  })
  const GONE = 404404

  beforeEach(() => {
    vi.stubGlobal('matchMedia', (q: string) => ({
      matches: q === '(max-width: 1279px)',
      media: q,
      addEventListener: () => {},
      removeEventListener: () => {},
    }))
    const base = fetch as unknown as (url: string) => Promise<Response>
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      const m = /^\/api\/loops\/(\d+)$/.exec(url)
      if (m) {
        calls.push(url)
        return Number(m[1]) === GONE ? json({ error: 'not found' }, 404) : json(loopDetail(Number(m[1])))
      }
      return base(url)
    }))
  })

  async function mountAt(entries: string[]) {
    host = document.createElement('div')
    document.body.appendChild(host)
    root = createRoot(host)
    const { FeedPage } = await import('./FeedPage')
    flushSync(() => root.render(
      <MemoryRouter initialEntries={entries} initialIndex={entries.length - 1}>
        <Probe />
        <Routes>
          <Route path="/feed" element={<FeedPage />} />
          <Route path="*" element={<Where />} />
        </Routes>
      </MemoryRouter>,
    ))
    await settle()
  }
  const list = () => $('[data-testid="feed-list-pane"]')!
  const detail = () => $('[data-testid="feed-detail"]')
  const layout = () => $('[data-testid="feed-page"]')!.dataset.layout
  const click = (el: Element) => el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }))

  it('shows the list alone, with no loop pane beside it', async () => {
    await mountAt(['/feed'])
    expect(layout()).toBe('drill-list')
    expect(list().classList.contains('hidden')).toBe(false)
    expect(detail()).toBeNull()
    expect($('[data-testid="feed-two-pane"]')).toBeNull()
    expect(calls.some(u => /^\/api\/loops\/\d+$/.test(u))).toBe(false)
  })

  it('a row opens its loop full-width in the Feed, list hidden but kept, URL ?loop=<id>; Back returns to the list', async () => {
    await mountAt(['/feed'])
    click($('[data-testid="feed-loop"][data-loop="21"] a')!)
    await settle()
    const { feedLoopRoute } = await import('../../lib/routes')
    expect(where.pathname + where.search).toBe(feedLoopRoute(21))
    expect(layout()).toBe('drill-detail')
    expect(list().classList.contains('hidden')).toBe(true)
    // The list is hidden, not thrown away: its rows (and loaded pages) are still there.
    expect(loopIds()).toEqual([21, 17])
    expect(detail()!.querySelector('h1')!.textContent).toBe('Loop 21 detail')
    // Back sits at the start of the header, where the breadcrumb was.
    const header = detail()!.querySelector('[data-testid="loop-header"]')!
    expect(header.firstElementChild!.getAttribute('data-testid')).toBe('feed-back')
    expect(header.querySelector('nav[aria-label="Breadcrumb"]')).toBeNull()
    ;($('[data-testid="feed-back"]') as HTMLButtonElement).click()
    await settle()
    expect(where.search).toBe('')
    expect(layout()).toBe('drill-list')
    expect(detail()).toBeNull()
    expect(list().classList.contains('hidden')).toBe(false)
  })

  it('Review on a pinned loop opens it the same way, and the browser Back goes detail → list', async () => {
    await mountAt(['/feed'])
    Array.from($('[data-testid="feed-pinned-item"]')!.querySelectorAll('button')).find(b => b.textContent === 'Review')!.click()
    await settle()
    expect(where.search).toBe('?loop=30')
    expect(where.state).toEqual({ fromList: true })
    expect(detail()!.querySelector('h1')!.textContent).toBe('Loop 30 detail')
    go(-1)
    await settle()
    expect(where.search).toBe('')
    expect(layout()).toBe('drill-list')
  })

  it('a deep link opens the loop; Back from a link replaces it with the list (no history to pop)', async () => {
    await mountAt(['/feed?loop=17'])
    expect(layout()).toBe('drill-detail')
    expect(calls).toContain('/api/loops/17')
    expect(detail()!.querySelector('h1')!.textContent).toBe('Loop 17 detail')
    ;($('[data-testid="feed-back"]') as HTMLButtonElement).click()
    await settle()
    expect(where.pathname).toBe('/feed')
    expect(where.search).toBe('')
    expect(layout()).toBe('drill-list')
  })

  it('a link to a loop that no longer exists shows the list with a short note', async () => {
    await mountAt([`/feed?loop=${GONE}`])
    expect(calls).toContain(`/api/loops/${GONE}`)
    expect(where.search).toBe('')
    expect(layout()).toBe('drill-list')
    expect($('[data-testid="feed-notice"]')!.textContent).toContain('That loop no longer exists, or you cannot see it.')
    expect(loopIds()).toEqual([21, 17])
    // Opening another loop clears the note.
    click($('[data-testid="feed-loop"][data-loop="21"] a')!)
    await settle()
    ;($('[data-testid="feed-back"]') as HTMLButtonElement).click()
    await settle()
    expect($('[data-testid="feed-notice"]')).toBeNull()
  })

  it('a link that names no loop shows the list with a note and drops the bad parameter', async () => {
    await mountAt(['/feed?loop=abc'])
    expect(where.search).toBe('')
    expect($('[data-testid="feed-notice"]')!.textContent).toContain('That link does not name a loop.')
  })

  it('pages loaded before opening a loop are still there after Back', async () => {
    await mountAt(['/feed'])
    intersect()
    await settle()
    expect(loopIds()).toEqual([21, 17, 9])
    click($('[data-testid="feed-loop"][data-loop="9"] a')!)
    await settle()
    ;($('[data-testid="feed-back"]') as HTMLButtonElement).click()
    await settle()
    expect(loopIds()).toEqual([21, 17, 9])
    // No page was asked for again.
    expect(feedCalls()).toHaveLength(2)
  })
})

/* From 1280px nothing changed: a loop opens on its own page. */
describe('Feed at 1280px and up (obj 902414)', () => {
  it('a row still opens /loops/<id>', async () => {
    await mount()
    expect($('[data-testid="feed-page"]')).toBeNull()
    $('[data-testid="feed-loop"][data-loop="21"] a')!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }))
    await settle()
    expect($('[data-testid="where"]')!.textContent).toBe('/loops/21')
  })

  it('a /feed?loop=<id> link opens that loop on its own page', async () => {
    host = document.createElement('div')
    document.body.appendChild(host)
    root = createRoot(host)
    const { FeedPage } = await import('./FeedPage')
    flushSync(() => root.render(
      <MemoryRouter initialEntries={['/feed?loop=17']}>
        <Routes>
          <Route path="/feed" element={<FeedPage />} />
          <Route path="*" element={<Where />} />
        </Routes>
      </MemoryRouter>,
    ))
    await settle()
    expect($('[data-testid="where"]')!.textContent).toBe('/loops/17')
  })
})

describe('Unstick on a Stuck row (obj 902669)', () => {
  const STUCK_PAGE = {
    pinned: [], pinned_total: 0, next_cursor: null, limit: 20,
    loops: [
      row(40, { title: 'Importer rewrite', display_status: 'stuck', status_label: 'Stuck', health: 'stuck', stuck_reason: 'no update, card move or new card for 67 hours (limit 48)', can_unstick: true, unstick_stage: null }),
      row(41, { title: 'Billing export', display_status: 'needs_you', status_label: 'Needs you', health: 'stuck', can_unstick: true, unstick_stage: 'person', needs_person_reason: 'no bot could take this loop: there is no fallback bot for the ops workspace.' }),
      row(42, { title: 'Healthy loop' }),
    ],
  }

  it('a Stuck row has an Unstick button with the reason; a healthy row has none; a row no bot could take says why', async () => {
    feedAnswer = () => json(STUCK_PAGE)
    await mount()
    const rowOf = (id: number) => $(`[data-testid="feed-loop"][data-loop="${id}"]`)!
    const strip = rowOf(40).querySelector('[data-testid="feed-unstick"]')!
    expect(strip.textContent).toContain('Stuck: no update, card move or new card for 67 hours (limit 48).')
    expect(strip.querySelector('[data-testid="loop-unstick"]')!.textContent).toBe('Unstick')
    const person = rowOf(41).querySelector('[data-testid="feed-unstick"]')!
    expect(person.textContent).toContain('Needs you: no bot could take this loop')
    expect(person.querySelector('[data-testid="loop-unstick"]')!.textContent).toBe('Try Unstick again')
    expect(rowOf(42).querySelector('[data-testid="feed-unstick"]')).toBeNull()
    // The button is beside the row's link, never inside it.
    expect(rowOf(40).querySelector('a [data-testid="loop-unstick"]')).toBeNull()
  })

  it('pressing it posts to the loop\'s /unstick and the Feed reloads', async () => {
    let woken = false
    feedAnswer = () => json(woken
      ? { ...STUCK_PAGE, loops: [{ ...STUCK_PAGE.loops[0], unstick_stage: 'owner' }, ...STUCK_PAGE.loops.slice(1)] }
      : STUCK_PAGE)
    const posts: string[] = []
    const inner = globalThis.fetch
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST' && url === '/api/loops/40/unstick') {
        posts.push(url)
        woken = true
        return json({ ok: true, unstick: { stage: 'owner', bot: 'okit-dev', reason: null, woken: true, message: 'okit-dev was woken to unstick it.' }, loop: {} })
      }
      return inner(url, init)
    }))
    await mount()
    const before = feedCalls().length
    ;($('[data-testid="feed-loop"][data-loop="40"] [data-testid="loop-unstick"]') as HTMLButtonElement).click()
    await settle()
    expect(posts).toEqual(['/api/loops/40/unstick'])
    expect(feedCalls().length).toBeGreaterThan(before)
    expect($('[data-testid="feed-loop"][data-loop="40"] [data-testid="feed-unstick"]')!.textContent).toContain('Operation Kit was woken to unstick it.')
  })
})

/* obj 902670 — the Needs you badge counts every open decision, the Feed only lists loops. The first
   page's `decisions.outside` (the badge's decisions no loop row shows) becomes one line over the
   list that opens Needs you; with none, the line is absent. */
describe('Feed: decisions that are not on an open loop (obj 902670)', () => {
  const line = () => $('[data-testid="feed-outside-decisions"]')
  const withOutside = (outside: number[], page: Record<string, unknown> = PAGE1) =>
    () => json({ ...page, decisions: { total: outside.length + 1, on_loops: [7], outside } })

  it('shows their count over the list, as a link to Needs you', async () => {
    feedAnswer = withOutside([402, 403, 404, 408, 410, 412, 415])
    await mount()
    expect(line()!.textContent).toContain('7 decisions are not on an open loop')
    expect(line()!.textContent).toContain('Open Needs you')
    expect(line()!.tagName).toBe('A')
    expect(line()!.getAttribute('href')).toBe('/needs-you')
    // Above the pinned loops, which are still there.
    const pinned = $('[data-testid="feed-pinned"]')!
    expect(line()!.compareDocumentPosition(pinned) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('a pinned loop with several decisions says how many, so rows + the line add up to the badge', async () => {
    const pinned = [{ ...PINNED[0], open_decisions: 2 }]
    feedAnswer = () => json({ ...PAGE1, pinned, decisions: { total: 9, on_loops: [7, 8], outside: [1, 2, 3, 4, 5, 6, 9] } })
    await mount()
    expect($('[data-testid="feed-pinned-item"]')!.textContent).toContain('2 decisions')
    expect(line()!.textContent).toContain('7 decisions are not on an open loop')
  })

  it('one decision reads in the singular', async () => {
    feedAnswer = withOutside([402])
    await mount()
    expect(line()!.textContent).toContain('1 decision is not on an open loop')
  })

  it('with none outside a loop the line is absent', async () => {
    feedAnswer = withOutside([])
    await mount()
    expect($('[data-testid="feed-pinned"]')).not.toBeNull()
    expect(line()).toBeNull()
  })

  it('an older server that sends no split shows no line', async () => {
    await mount()
    expect(line()).toBeNull()
  })

  it('shows even when there is no loop at all (the 2026-12-08 case: the Feed looked empty, the badge said 7)', async () => {
    feedAnswer = withOutside([402, 403], { pinned: [], pinned_total: 0, loops: [], next_cursor: null, limit: 20 })
    await mount()
    expect(host.textContent).toContain('No loops yet')
    expect(line()!.textContent).toContain('2 decisions are not on an open loop')
  })

  it('a decision answered in this tab leaves the line at once, like the badge', async () => {
    feedAnswer = withOutside([402, 403])
    await mount()
    expect(line()!.textContent).toContain('2 decisions are not on an open loop')
    const { markDecisionAnswered, resetNeedsYouStoreForTests } = await import('../decisions/needsYouStore')
    flushSync(() => markDecisionAnswered(402))
    await settle(2)
    expect(line()!.textContent).toContain('1 decision is not on an open loop')
    flushSync(() => markDecisionAnswered(403))
    await settle(2)
    expect(line()).toBeNull()
    resetNeedsYouStoreForTests()
  })
})

describe('Feed: close from the list (obj 902832)', () => {
  const CLOSE_PAGE = {
    pinned: [], pinned_total: 0, next_cursor: null, limit: 20,
    loops: [
      row(50, { title: 'Vendor research', state: 'review', display_status: 'review', status_label: 'Complete, waiting for review', group: 'review', can_close: true }),
      row(51, { title: 'Somebody else\'s loop', state: 'review', display_status: 'review', status_label: 'Complete, waiting for review', group: 'review', can_close: false }),
      row(52, { title: 'Working loop', can_close: true }),
      row(53, { title: 'Weekly numbers', state: 'closed', display_status: 'closed', status_label: 'Completed (FYI)', group: 'closed', completion_kind: 'fyi', can_close: true }),
    ],
  }
  const rowOf = (id: number) => $(`[data-testid="feed-loop"][data-loop="${id}"]`)!

  it('only a ready loop the person may close has Close; an FYI loop reads "Completed (FYI)" and is not ready to close', async () => {
    feedAnswer = () => json(CLOSE_PAGE)
    await mount()
    expect(rowOf(50).querySelector('[data-testid="loop-close-one"]')!.textContent).toBe('Close')
    expect(rowOf(51).querySelector('[data-testid="feed-close"]')).toBeNull()
    expect(rowOf(52).querySelector('[data-testid="feed-close"]')).toBeNull()
    expect(rowOf(53).querySelector('[data-testid="feed-close"]')).toBeNull()
    expect(rowOf(53).dataset.group).toBe('closed')
    expect(rowOf(53).textContent).toContain('Completed (FYI)')
    // The button is beside the row's link, never inside it.
    expect(rowOf(50).querySelector('a [data-testid="loop-close-one"]')).toBeNull()
  })

  it('Close posts close_review_cards and the Feed reloads', async () => {
    feedAnswer = () => json(CLOSE_PAGE)
    const posts: Array<{ url: string; body: unknown }> = []
    const inner = globalThis.fetch
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST' && url === '/api/loops/50/close') {
        posts.push({ url, body: JSON.parse(String(init.body)) })
        return json({ ok: true, closed_cards: [7], held_cards: [] })
      }
      return inner(url, init)
    }))
    await mount()
    const before = feedCalls().length
    ;(rowOf(50).querySelector('[data-testid="loop-close-one"]') as HTMLButtonElement).click()
    await settle()
    expect(posts).toEqual([{ url: '/api/loops/50/close', body: { close_review_cards: true } }])
    expect(feedCalls().length).toBeGreaterThan(before)
  })
})
