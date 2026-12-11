import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act } from 'react'
import { MemoryRouter, Route, Routes, useLocation, useNavigate, type Location } from 'react-router-dom'
import type { DecisionQueueItem, DecisionView } from '@operationkit/shared'
import { NeedsYouPage } from './NeedsYouPage'
import { NeedsYouBadge, badgeText } from './NeedsYouBadge'
import { notifyNeedsYouChanged } from './DecisionQA'
import { NeedsYouMessage } from '../agent-chat/NeedsYouMessage'
import { render, click, cleanup } from '../../test/render'
import { paintTheme } from '../../lib/theme'
import type { ChatAgentInfo, ChatMessage } from '../agent-chat/types'
import { resetLoopsEnabledForTest } from '../loops/loops-api'
import { DRILL_IN_QUERY } from '../../lib/foldLayout'

vi.mock('../../context/AuthContext', () => ({
  useAuth: () => ({ user: { id: 1, username: 'operator', role: 'admin', workspaces: [] }, logout: () => {} }),
}))

/* obj 901084 — the Needs you decisions: briefing + Q&A thread, Approve / option /
   Deny / Skip with keyboard shortcuts, the one-line result then the next
   decision; the top-nav badge count; and stale chat posts collapsing to one
   line with no dead buttons.
   obj 902311 (Calm 3/9) — Needs you is the home: a greeting and summary line,
   the decisions as rows tied to their loop, Ready to close and Running loops,
   and the General box. Review opens the decision POP-UP, which keeps
   every path the old one-at-a-time stack had. */

function decision(id: number, over: Partial<DecisionView> = {}): DecisionView {
  return {
    id,
    objective_id: 900 + id,
    workspace: 'ops',
    agent_slug: 'outreach',
    source: 'bot',
    state: 'open',
    incomplete: false,
    flags: [],
    briefing: {
      context: `Batch ${id} is drafted and checked against the ICP.`,
      question: `Send batch ${id} today?`,
      options: [
        { key: 'A', label: 'Send today', pros: ['Replies before the weekend'], cons: ['No second review'], next: 'I send it and report bounces.' },
        { key: 'B', label: 'Hold a day', pros: ['Test subject lines'], cons: ['Replies slip'], next: 'I draft 2 subject lines.' },
      ],
      recommended: 'A',
      recommended_why: 'The lines match last month’s best performer.',
    },
    raw_note: null,
    chosen: null,
    decided_by: null,
    decided_at: null,
    decision_note: null,
    outcome: null,
    outcome_text: null,
    thread: [],
    created_at: '2026-11-15 10:00:00',
    updated_at: '2026-11-15 10:00:00',
    ...over,
  }
}

function item(id: number, over: Partial<DecisionView> = {}, urgency: DecisionQueueItem['urgency'] = 'blocking') {
  return {
    decision: decision(id, over),
    card: { id: 900 + id, title: `Outreach ${id}`, status: urgency === 'blocking' ? 'review' : 'working', workspace: 'ops', project: null, bot: 'outreach', bot_name: 'Outreach Bot' },
    urgency,
  }
}

type Req = { url: string; method: string; body: Record<string, unknown> | null }
let requests: Req[] = []
let queue: ReturnType<typeof item>[] = []
let decideReply: (r: Req, id: number) => { status?: number; body: unknown }
/** Per-test answers for the loops and bot routes (null = not mocked → 404). */
let extraRoute: (r: Req) => { status?: number; body: unknown } | null = () => null

function json(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

beforeEach(() => {
  resetLoopsEnabledForTest()
  extraRoute = () => null
  requests = []
  queue = [item(1), item(2), item(3, {}, 'running')]
  decideReply = (r, id) => {
    const d = queue.find(i => i.decision.id === id)!.decision
    const chosen = String(r.body?.choice)
    queue = queue.filter(i => i.decision.id !== id)
    return { body: { decision: { ...d, state: 'decided', chosen, outcome: 'sent' }, outcome: 'sent', outcome_text: `You chose ${chosen}. Card #${d.objective_id} restarted with your choice.`, can_reopen: false } }
  }
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const r: Req = { url: String(url), method: init?.method ?? 'GET', body: init?.body ? JSON.parse(String(init.body)) : null }
    requests.push(r)
    const extra = extraRoute(r)
    if (extra) return json(extra.status ?? 200, extra.body)
    if (r.url.endsWith('/decisions/queue/count')) return json(200, { count: queue.length })
    if (r.url.endsWith('/decisions/queue')) return json(200, { items: queue, count: queue.length, cleared: 0 })
    const m = r.url.match(/\/decisions\/(\d+)\/decide$/)
    if (m && r.method === 'POST') {
      const out = decideReply(r, Number(m[1]))
      return json(out.status ?? 200, out.body)
    }
    const q = r.url.match(/\/decisions\/(\d+)\/questions$/)
    if (q) {
      const d = queue.find(i => i.decision.id === Number(q[1]))!.decision
      return json(201, { decision: { ...d, thread: [{ id: 1, decision_id: d.id, role: 'human', author: 'operator', body: String(r.body?.body), status: 'answered', in_reply_to: null, created_at: '' }, { id: 2, decision_id: d.id, role: 'bot', author: 'Outreach Bot', body: 'About $4.', status: null, in_reply_to: 1, created_at: '' }] } })
    }
    return json(404, { error: 'not mocked' })
  }))
})

afterEach(async () => {
  await cleanup()
  vi.unstubAllGlobals()
  document.documentElement.removeAttribute('data-theme')
})

const text = (el: ParentNode | null) => (el as HTMLElement | null)?.textContent ?? ''
const wait = (ms: number) => act(async () => { await new Promise(r => setTimeout(r, ms)) })
const button = (root: ParentNode, label: string | RegExp) =>
  [...root.querySelectorAll('button')].find(b => (typeof label === 'string' ? b.textContent?.trim() === label : label.test(b.textContent ?? ''))) ?? null
const key = (k: string, target: EventTarget = window) =>
  act(async () => {
    target.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }))
  })
const decides = () => requests.filter(r => r.url.endsWith('/decide'))
const RAW_COLOUR = /\b(?:bg|text|border|ring)-(?:white|black|gray|slate|zinc|neutral|stone|red|green|blue|yellow|amber|emerald|orange|sky|indigo|violet|purple|pink|rose|lime|teal|cyan)(?:-\d{2,3})?\b/

async function mount(props: { autoAdvanceMs?: number } = {}) {
  const r = await render(<MemoryRouter><NeedsYouPage autoAdvanceMs={props.autoAdvanceMs ?? 20} pollMs={60_000} /></MemoryRouter>)
  await wait(0)
  return r
}

/** Where the router is, and its navigate (a stand-in for the browser's Back). */
let where: Location
let go: (delta: number) => void
function Probe() {
  where = useLocation()
  const navigate = useNavigate()
  go = d => { void navigate(d) }
  return null
}
async function mountAt(entries: string[], index = entries.length - 1, autoAdvanceMs = 20) {
  const r = await render(
    <MemoryRouter initialEntries={entries} initialIndex={index}>
      <Probe />
      <Routes>
        <Route path="/needs-you" element={<NeedsYouPage autoAdvanceMs={autoAdvanceMs} pollMs={60_000} />} />
        <Route path="*" element={<p>elsewhere</p>} />
      </Routes>
    </MemoryRouter>,
  )
  await wait(0)
  return r
}

const pop = () => document.querySelector('[data-testid="decision-popup"]') as HTMLElement | null
const shownId = () => Number(pop()?.getAttribute('data-decision-id') ?? NaN)
const rows = (c: ParentNode) => [...c.querySelectorAll('[data-testid="decision-item"]')] as HTMLElement[]
async function review(c: ParentNode, i = 0) {
  await click(rows(c)[i].querySelector('button[aria-label^="Review"]'))
}

function loopRow(id: number, over: Record<string, unknown> = {}) {
  return {
    id, ref: `L-${id}`, url: `/loops/${id}`, workspace: 'ops', title: `Loop ${id}`, goal: `Goal of loop ${id}.`,
    state: 'open', display_status: 'working', status_label: 'Working', health: 'ok', stuck_reason: null,
    owner_bot: 'outreach', helpers: [], requested_by: null, origin_kind: 'chat',
    card_counts: { needs_you: 0, working: 2, queued: 0, review: 0, done: 1, cancelled: 0 },
    open_decisions: 0,
    latest_update: { id: 1, at: '2026-11-15 10:00:00', actor_type: 'bot', actor: 'outreach', kind: 'update', body: 'Opened PR #998. Waiting on checks.' },
    last_activity_at: '2026-11-15 10:00:00', last_bot_activity_at: '2026-11-15 10:00:00', created_at: '2026-11-14 10:00:00',
    updated_at: '2026-11-15 10:00:00', completed_at: null, closed_at: null,
    ...over,
  }
}

/** Loops on: the status probe, the summary and the two feeds the home reads. */
function loopsOn(ready = [loopRow(11, { display_status: 'review', status_label: 'Waiting for review', state: 'review', completed_at: '2026-11-15 09:41:00' })], running = [loopRow(12)]) {
  extraRoute = r => {
    if (r.url.endsWith('/loops/status')) return { body: { enabled: true } }
    if (r.url.includes('/loops/summary')) return { body: { workspace: null, counts: { needs_you: 0, stuck: 1, working: 3, review: ready.length, closed: 0, dropped: 0 }, needs_person: ready.length, active: 6, truncated: false } }
    if (r.url.includes('/loops?') && r.url.includes('status=review')) return { body: { loops: ready, next_before: null } }
    if (r.url.includes('/loops?')) return { body: { loops: running, next_before: null } }
    if (r.url.endsWith('/agent-chat/agents')) return { body: { agents: [{ slug: 'outreach', name: 'Outreach Bot' }, { slug: 'general', name: 'General' }] } }
    return null
  }
}

const setValue = async (el: HTMLInputElement | HTMLTextAreaElement, value: string) => {
  await act(async () => {
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
    Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value)
    el.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

describe('Needs you home (obj 902311)', () => {
  for (const theme of ['light', 'dark'] as const) {
    it(`greets the person, sums up and lists each decision with its one-line what, bot, card or loop and age (${theme})`, async () => {
      paintTheme(theme)
      const { container } = await mount()
      expect(text(container.querySelector('[data-testid="home-greeting"]'))).toMatch(/^Good (morning|afternoon|evening), Operator$/)
      expect(text(container.querySelector('[data-testid="home-summary"]'))).toBe('3 decisions need you.')
      const r = rows(container)
      expect(r).toHaveLength(3)
      expect(text(r[0])).toContain('Send batch 1 today?')
      expect(text(r[0])).toContain('Batch 1 is drafted and checked against the ICP.')
      expect(text(r[0])).toContain('Outreach Bot · card #901 Outreach 1')
      expect(r[0].querySelector('[data-tone="needs"]')).toBeTruthy()
      // Loops are off here: no loop sections, nothing asked but the switch.
      expect(container.querySelector('[data-testid="home-ready"]')).toBeNull()
      expect(container.querySelector('[data-testid="home-running"]')).toBeNull()
      expect(requests.filter(q => /\/loops(\?|\/summary)/.test(q.url))).toEqual([])
      const classes = [container, ...container.querySelectorAll('*')].flatMap(el => [...el.classList])
      expect(classes.filter(c => RAW_COLOUR.test(c))).toEqual([])
    })
  }

  it('shows when each decision was asked: its own created_at as "3h ago", the exact time on hover, on the home and under View all (obj 902545)', async () => {
    const hoursAgo = (h: number) => new Date(Date.now() - h * 3_600_000).toISOString()
    queue = [1, 2, 3, 4, 5, 6, 7].map(n => item(n, { created_at: hoursAgo(n), updated_at: new Date().toISOString() }))
    // A long card title: the time must stay on the row, the title truncates instead.
    queue[0].card.title = 'A very long card title that would otherwise push the time off the end of a phone-width row'
    const { container } = await mount()
    let r = rows(container)
    expect(r).toHaveLength(5)
    const at = (row: HTMLElement) => row.querySelector('[data-testid="decision-asked-at"]') as HTMLElement
    r.forEach((row, i) => {
      expect(text(at(row))).toBe(`${i + 1}h ago`)
      const exact = new Date(queue[i].decision.created_at).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })
      expect(at(row).getAttribute('title')).toBe(`Asked ${exact}`)
    })
    // Time is a sibling of the truncating meta text, never inside it.
    const meta = r[0].querySelector('[data-testid="decision-item-meta"]') as HTMLElement
    expect(meta.querySelector('.truncate')?.textContent).toContain('card #901 A very long card title')
    expect(meta.querySelector('.truncate [data-testid="decision-asked-at"]')).toBeNull()
    expect(at(r[0]).closest('.shrink-0')).toBeTruthy()
    // View all lists the rest, each with its own time.
    await click([...container.querySelectorAll('button')].find(b => b.textContent === 'View all') ?? null)
    r = rows(container)
    expect(r).toHaveLength(7)
    expect(text(at(r[6]))).toBe('7h ago')
    // Tap shows the exact local date and time (touch screens have no hover); tap again goes back.
    await click(at(r[6]))
    expect(text(at(r[6]))).toBe(new Date(queue[6].decision.created_at).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }))
    expect(pop()).toBeNull()
    await click(at(r[6]))
    expect(text(at(r[6]))).toBe('7h ago')
    // The pop-up header shows it too.
    await review(container, 0)
    expect(pop()?.querySelector('[data-testid="decision-asked-at"]')?.textContent).toBe('asked 1h ago')
  })

  it('ties a decision to its loop: "loop: <name>" on the row and in the pop-up', async () => {
    queue = [{ ...item(1), loop: { id: 12, title: 'Pricing page refresh', state: 'open', workspace: 'ops', owner_bot: 'outreach' } } as ReturnType<typeof item>]
    const { container } = await mount()
    expect(text(rows(container)[0])).toContain('Outreach Bot · loop: Pricing page refresh')
    await review(container)
    expect(text(pop())).toContain('Loop: Pricing page refresh · from Outreach Bot')
  })

  it('Ready to close: a loop the person may close has a one-click Close; ticking several offers one bulk Close (obj 902832)', async () => {
    const ready = (id: number, over: Record<string, unknown> = {}) => loopRow(id, { display_status: 'review', status_label: 'Waiting for review', state: 'review', completed_at: '2026-11-15 09:41:00', can_close: true, ...over })
    loopsOn([ready(11), ready(13), ready(14, { can_close: false })], [loopRow(12, { can_close: true })])
    const { container } = await mount()
    await wait(0)
    const section = container.querySelector('[data-testid="home-ready"]') as HTMLElement
    expect([...section.querySelectorAll('[data-testid="loop-close-controls"]')].map(e => e.getAttribute('data-loop-id'))).toEqual(['11', '13'])
    expect(container.querySelector('[data-testid="home-running"] [data-testid="loop-close-controls"]')).toBeNull()
    expect(section.querySelector('[data-testid="loop-bulk-close"]')).toBeNull()
    for (const box of section.querySelectorAll('[data-testid="loop-close-select"]')) await click(box)
    expect(section.querySelector('[data-testid="loop-bulk-close-button"]')?.textContent).toBe('Close 2 selected')
    await click(section.querySelector('[data-testid="loop-bulk-close-button"]'))
    await wait(0)
    const post = requests.find(r => r.method === 'POST' && r.url.endsWith('/loops/bulk-close'))
    expect(post?.body).toEqual({ ids: [11, 13], close_review_cards: true })
  })

  it('with loops on: the summary counts them, Ready to close shows the violet chip and the goal, Running the goal and the last action', async () => {
    loopsOn()
    const { container } = await mount()
    await wait(0)
    expect(text(container.querySelector('[data-testid="home-summary"]'))).toBe('3 decisions need you. 1 loop is ready to close. 4 are running.')
    const ready = container.querySelector('[data-testid="home-ready"]') as HTMLElement
    expect(text(ready)).toContain('Loop 11')
    expect(text(ready)).toContain('Goal: Goal of loop 11.')
    expect(text(ready)).toContain('Outreach Bot marked it complete · 3 cards')
    expect(ready.querySelector('[data-tone="review"]')?.textContent).toContain('Ready for review')
    expect(ready.querySelector('a[href="/loops/11"]')).toBeTruthy()
    const running = container.querySelector('[data-testid="home-running"]') as HTMLElement
    expect(text(running)).toContain('Goal: Goal of loop 12.')
    expect(text(running)).toContain('Outreach Bot · 3 cards · last: Opened PR #998')
    expect(running.querySelector('[data-tone="working"]')).toBeTruthy()
  })

  it('the General box says who it goes to and sends through the bot chat', async () => {
    loopsOn()
    const { container } = await mount()
    await wait(0)
    expect(text(container.querySelector('[data-testid="cos-to"]'))).toBe('To General · it hands your request to the right bot')
    const box = container.querySelector('[data-testid="cos-box"] textarea') as HTMLTextAreaElement
    expect(box.placeholder).toBe('Tell General what you need…')
    await setValue(box, 'Plan the December send')
    await click(container.querySelector('[data-testid="cos-box"] button[aria-label="Send"]'))
    await wait(0)
    const sent = requests.find(q => q.method === 'POST' && q.url.endsWith('/agent-chat/agents/general/messages'))
    expect(sent?.body).toMatchObject({ text: 'Plan the December send' })
    expect(typeof sent?.body?.client_msg_id).toBe('string')
  })

  it('an install with no General bot points at the Bots page instead of a dead box', async () => {
    extraRoute = r => (r.url.endsWith('/agent-chat/agents') ? { body: { agents: [{ slug: 'outreach', name: 'Outreach Bot' }] } } : null)
    const { container } = await mount()
    await wait(0)
    expect(container.querySelector('[data-testid="cos-box"]')).toBeNull()
    expect(text(container.querySelector('[data-testid="cos-missing"]'))).toContain('Bots page')
  })

  it('says plainly when nothing needs you', async () => {
    queue = []
    const { container } = await mount()
    expect(text(container.querySelector('[data-testid="stack-empty"]'))).toContain('Nothing needs you right now')
    expect(text(container.querySelector('[data-testid="home-summary"]'))).toBe('No decisions need you.')
  })
})

describe('the decision pop-up shows the full briefing', () => {
  it('opens from Review: what it needs, the options with pros and cons, Recommended, the recommended action and a note box', async () => {
    const { container } = await mount()
    await review(container)
    const p = pop()!
    expect(shownId()).toBe(1)
    expect(text(p.querySelector('[data-testid="stack-position"]'))).toBe('1 of 3')
    expect(text(p)).toContain('Work stopped')
    expect(text(p)).toContain('What it needs from you')
    expect(text(p)).toContain('Batch 1 is drafted')
    expect(text(p.querySelector('[data-testid="stack-question"]'))).toBe('Send batch 1 today?')
    expect(text(p)).toContain('Your options')
    expect([...p.querySelectorAll('input[type="radio"]')].map(i => (i as HTMLInputElement).value)).toEqual(['A', 'B'])
    expect(text(p)).toContain('Replies before the weekend')
    expect(text(p)).toContain('No second review')
    expect(text(p)).toContain('Recommended')
    expect(text(p.querySelector('[data-testid="stack-recommendation"]'))).toContain('The lines match last month')
    expect(text(p)).toContain('Anything the bot should know? (optional)')
    expect(button(p, 'Approve recommended')).toBeTruthy()
    expect(button(p, 'Choose the other option')).toBeTruthy()
    expect(button(p, 'Not now')).toBeTruthy()
    const classes = [p, ...p.querySelectorAll('*')].flatMap(el => [...el.classList])
    expect(classes.filter(c => RAW_COLOUR.test(c))).toEqual([])
  })

  it('Approve recommended is the accent button with white text (Operator, comment 8)', async () => {
    const { container } = await mount()
    await review(container)
    const approve = button(pop()!, 'Approve recommended')!
    expect(approve.className).toContain('bg-accent')
    expect(approve.className).toContain('text-accent-fg')
  })

  it('sends the note with the recommended choice, then moves on to the next decision', async () => {
    const { container } = await mount({ autoAdvanceMs: 300 })
    await review(container)
    await setValue(pop()!.querySelector('textarea') as HTMLTextAreaElement, 'Use the short subject line')
    await click(button(pop()!, 'Approve recommended'))
    expect(decides()[0].url).toMatch(/\/decisions\/1\/decide$/)
    expect(decides()[0].body).toEqual({ choice: 'A', note: 'Use the short subject line' })
    expect(text(document.querySelector('[data-testid="stack-result"]'))).toContain('You chose A.')
    await wait(450)
    expect(shownId()).toBe(2)
    expect(text(pop()!.querySelector('[data-testid="stack-position"]'))).toBe('1 of 2')
    expect(rows(container)).toHaveLength(2)
  })

  it('"Choose the other option" sends the option that is not recommended', async () => {
    const { container } = await mount()
    await review(container)
    await click(button(pop()!, 'Choose the other option'))
    expect(decides()[0].body).toEqual({ choice: 'B' })
  })

  it('Not now closes it without answering', async () => {
    const { container } = await mount()
    await review(container)
    await click(button(pop()!, 'Not now'))
    expect(pop()).toBeNull()
    expect(decides()).toEqual([])
  })

  it('shows "no briefing given — ask the bot" for a legacy decision, with a go-ahead choice', async () => {
    queue = [item(7, { incomplete: true, flags: ['no_question', 'no_options'], raw_note: 'Want me to send the batch?', briefing: { context: 'Want me to send the batch?', question: '', options: [], recommended: '', recommended_why: '' } })]
    const { container } = await mount()
    await review(container)
    const note = pop()!.querySelector('[data-testid="stack-no-briefing"]')
    expect(text(note)).toContain('No briefing given — ask the bot what it needs before you choose.')
    expect(text(note)).toContain('What Outreach Bot said: “Want me to send the batch?”')
    expect(text(pop()!.querySelector('h2'))).toBe('What is being decided was not stated.')
    expect(pop()!.querySelector('[data-testid="stack-context"]')).toBeNull()
    await click(button(pop()!, 'Approve recommended'))
    expect(decides()[0].body).toEqual({ choice: 'approve' })
  })

  it('a High Agency stop the server wrote a briefing for shows a real decision and says who wrote it (obj 901151)', async () => {
    queue = [item(8, { source: 'job_disposition', flags: ['auto_briefing'], raw_note: 'Decision #6 done: two things to check before the next deploy.' })]
    const { container } = await mount()
    await review(container)
    expect(pop()!.querySelector('[data-testid="stack-no-briefing"]')).toBeNull()
    expect(text(pop()!.querySelector('[data-testid="stack-auto-briefing"]'))).toBe('Outreach Bot stopped without a briefing, so this one was written automatically from its note and session summary.')
    expect(pop()!.querySelectorAll('input[type="radio"]').length).toBeGreaterThanOrEqual(2)
  })
})

describe('moving and answering inside the pop-up', () => {
  it('→ / s / j and ← / k move through the decisions and wrap; the arrow buttons too', async () => {
    const { container } = await mount()
    await review(container)
    await key('ArrowRight')
    expect(shownId()).toBe(2)
    expect(text(pop()!.querySelector('[data-testid="stack-position"]'))).toBe('2 of 3')
    await key('s')
    expect(shownId()).toBe(3)
    await key('j')
    expect(shownId()).toBe(1) // wraps
    await key('ArrowLeft')
    expect(shownId()).toBe(3)
    await click(pop()!.querySelector('button[aria-label="Next decision"]'))
    expect(shownId()).toBe(1)
    await click(pop()!.querySelector('button[aria-label="Previous decision"]'))
    expect(shownId()).toBe(3)
    expect(decides()).toEqual([]) // moving never answers anything
  })

  it('pressing 2 chooses option B, shows the one-line result, then the next decision slides in', async () => {
    const { container } = await mount({ autoAdvanceMs: 300 })
    await review(container)
    await key('2')
    expect(decides()).toHaveLength(1)
    expect(decides()[0].body).toEqual({ choice: 'B' })
    const res = document.querySelector('[data-testid="stack-result"]')
    expect(text(res)).toContain('You chose B. Card #901 restarted with your choice.')
    expect(res?.getAttribute('data-outcome')).toBe('sent')
    await wait(450)
    expect(document.querySelector('[data-testid="stack-result"]')).toBeNull()
    expect(shownId()).toBe(2)
  })

  it('Enter approves the recommendation; the answer after the last one wraps to the first still waiting', async () => {
    const { container } = await mount({ autoAdvanceMs: 10_000 })
    await review(container, 2)
    expect(shownId()).toBe(3)
    await key('Enter')
    expect(decides()[0].body).toEqual({ choice: 'A' })
    // Don't wait for the timer: → goes straight on.
    await key('ArrowRight')
    await wait(0)
    expect(shownId()).toBe(1)
  })

  it('the last answer closes the pop-up and the list says nothing needs you', async () => {
    queue = [item(1)]
    const { container } = await mount({ autoAdvanceMs: 20 })
    await review(container)
    await click(button(pop()!, 'Approve recommended'))
    await wait(80)
    expect(pop()).toBeNull()
    expect(text(container.querySelector('[data-testid="stack-empty"]'))).toContain('You answered 1 decision')
  })

  it('d asks to confirm "none of these"; the note box is the reason and typing never fires shortcuts', async () => {
    const { container } = await mount()
    await review(container)
    await key('d')
    await wait(0)
    expect(pop()!.querySelector('[data-testid="stack-deny-confirm"]')).toBeTruthy()
    const note = pop()!.querySelector('textarea') as HTMLTextAreaElement
    expect(document.activeElement).toBe(note)
    await setValue(note, 'not this week')
    await key('s', note)
    expect(shownId()).toBe(1)
    expect(decides()).toEqual([])
    await click(button(pop()!.querySelector('[data-testid="stack-deny-confirm"]')!, 'Deny'))
    expect(decides()[0].body).toEqual({ choice: 'deny', note: 'not this week' })
  })

  it('a job that ended by asking shows Reopen and apply and does not move on by itself', async () => {
    decideReply = (r, id) => {
      const d = queue.find(i => i.decision.id === id)!.decision
      if (r.body?.reopen) {
        queue = queue.filter(i => i.decision.id !== id)
        return { body: { decision: { ...d, state: 'decided', chosen: 'A', outcome: 'reopened' }, outcome: 'reopened', outcome_text: `Card #${d.objective_id} was done, so it was reopened and your choice sent.`, can_reopen: false } }
      }
      return { body: { decision: { ...d, state: 'decided', chosen: 'A', outcome: 'card_done' }, outcome: 'card_done', outcome_text: `Card #${d.objective_id} is already done, so nothing was sent yet. Press Reopen and apply to act on it.`, can_reopen: true } }
    }
    const { container } = await mount({ autoAdvanceMs: 300 })
    await review(container)
    await key('1')
    await wait(60)
    expect(document.querySelector('[data-testid="stack-result"]')?.getAttribute('data-outcome')).toBe('card_done')
    expect(shownId()).toBe(1) // still here
    await click(button(pop()!, 'Reopen and apply'))
    expect(decides()[1].body).toEqual({ choice: 'A', reopen: true })
    expect(text(document.querySelector('[data-testid="stack-result"]'))).toContain('was done, so it was reopened')
    await wait(450)
    expect(shownId()).toBe(2)
  })

  it('an ask that outlived its card says so and moves on (no dead click)', async () => {
    decideReply = (_r, id) => {
      const d = queue.find(i => i.decision.id === id)!.decision
      queue = queue.filter(i => i.decision.id !== id)
      return { status: 409, body: { error: 'This decision is no longer needed (card finished), so nothing was sent and nothing changed.', code: 'decision_stale', decision: { ...d, state: 'withdrawn', withdrawn_reason: 'no longer needed (card finished)' } } }
    }
    const { container } = await mount({ autoAdvanceMs: 300 })
    await review(container)
    await click(button(pop()!, 'Approve recommended'))
    const res = document.querySelector('[data-testid="stack-result"]')
    expect(res?.getAttribute('data-outcome')).toBe('stale')
    expect(text(res)).toContain('no longer needed (card finished), so nothing was sent')
    await wait(450)
    expect(shownId()).toBe(2)
  })

  it('q opens the questions thread and focuses it; the bot answer lands beside the decision', async () => {
    const { container } = await mount()
    await review(container)
    await key('q')
    await wait(0)
    const input = pop()!.querySelector('[data-testid="decision-qa"] input') as HTMLInputElement
    expect(document.activeElement).toBe(input)
    await setValue(input, 'What did it cost last time?')
    await act(async () => {
      ;(input.form as HTMLFormElement).requestSubmit()
    })
    await wait(0)
    const thread = text(pop()!.querySelector('[data-testid="decision-thread"]'))
    expect(thread).toContain('What did it cost last time?')
    expect(thread).toContain('Outreach Bot: About $4.')
    expect(decides()).toEqual([])
  })

  it('? opens the shortcut list', async () => {
    const { container } = await mount()
    await review(container)
    await key('?')
    const list = document.querySelector('[data-testid="stack-shortcuts"]')
    expect(text(list)).toContain('Approve the recommendation')
    expect(text(list)).toContain('Skip to the next decision')
  })
})

/* obj 902375 — drill-in. Below 1280px (phone, Surface Duo, tablet) Review
   opens the decision IN the page, list hidden, with Back and previous / next
   across the top; answering moves on; after the last one the list comes back
   with a short confirmation. The open decision is `?decision=<id>`, so a link
   opens it and the browser's Back returns to the list. */
describe('drill-in below 1280px: the decision takes the page', () => {
  beforeEach(() => {
    // Only the drill-in query matches (a 393, 951 or 1024 wide window).
    vi.stubGlobal('matchMedia', (q: string) => ({
      matches: q === DRILL_IN_QUERY,
      media: q,
      addEventListener: () => {},
      removeEventListener: () => {},
    }))
  })

  const page = () => document.querySelector('[data-testid="needs-you-page"]') as HTMLElement
  const list = () => document.querySelector('[data-testid="needs-you-list"]') as HTMLElement
  const bar = () => document.querySelector('[data-testid="decision-drill-bar"]') as HTMLElement | null
  const listShown = () => !list().classList.contains('hidden')

  it('Review hides the list and opens the decision full-width in the page, not a pop-up', async () => {
    const { container } = await mountAt(['/needs-you'])
    expect(page().getAttribute('data-layout')).toBe('drill-list')
    expect(pop()).toBeNull()
    expect(listShown()).toBe(true)
    await review(container, 1)
    expect(page().getAttribute('data-layout')).toBe('drill-detail')
    expect(listShown()).toBe(false)
    expect(shownId()).toBe(2)
    expect(document.querySelector('[data-testid="decision-pane"]')!.contains(pop())).toBe(true)
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    expect(where.search).toBe('?decision=2')
    // Back and the stepper sit across the top; the foot has no second stepper.
    expect(button(bar()!, 'Back')?.getAttribute('aria-label')).toBe('Back to decisions')
    expect(text(bar()!.querySelector('[data-testid="stack-position"]'))).toBe('2 of 3')
    expect(document.querySelectorAll('[data-testid="stack-position"]').length).toBe(1)
  })

  it('Back returns to the list by popping the history entry Review added', async () => {
    const { container } = await mountAt(['/start', '/needs-you'], 1)
    await review(container, 0)
    expect(where.search).toBe('?decision=1')
    await click(button(bar()!, 'Back'))
    expect(where.pathname).toBe('/needs-you')
    expect(where.search).toBe('')
    expect(listShown()).toBe(true)
    expect(pop()).toBeNull()
    expect(decides()).toEqual([])
    // Back popped instead of pushing: one more browser Back leaves the page.
    await act(async () => { go(-1) })
    expect(where.pathname).toBe('/start')
  })

  it('Back during the result moment stays on the list: the auto-advance never yanks you to the next decision (obj 902470)', async () => {
    const { container } = await mountAt(['/start', '/needs-you'], 1, 200)
    await review(container, 0)
    await click(button(pop()!, 'Approve recommended'))
    await wait(0)
    expect(document.querySelector('[data-testid="stack-result"]')).not.toBeNull()
    await click(button(bar()!, 'Back'))
    await wait(350)
    expect(where.pathname).toBe('/needs-you')
    expect(where.search).toBe('')
    expect(listShown()).toBe(true)
    expect(pop()).toBeNull()
  })

  it('a failed reload after an answer keeps the screen with an error, never "All caught up" (obj 902470)', async () => {
    queue = [item(1)]
    const { container } = await mountAt(['/needs-you'], 0, 20)
    await review(container, 0)
    // The answer goes through, then the network drops before the next read.
    extraRoute = r => (r.url.endsWith('/decisions/queue') ? { status: 503, body: { error: 'Service unavailable' } } : null)
    await click(button(pop()!, 'Approve recommended'))
    await wait(120)
    expect(shownId()).toBe(1)
    expect(where.search).toBe('?decision=1')
    expect(document.querySelector('[data-testid="stack-result"]')).not.toBeNull()
    expect(text(pop()!.querySelector('[role="alert"]'))).toContain('Could not check for the next decision')
    expect(document.body.textContent).not.toContain('All caught up')
    // Back online: Done moves on as usual.
    extraRoute = () => null
    await click(button(pop()!, 'Done'))
    await wait(0)
    expect(pop()).toBeNull()
    expect(text(document.querySelector('[data-testid="needs-you-notice"]'))).toContain('All caught up')
  })

  it("the browser's Back from a decision returns to the list", async () => {
    const { container } = await mountAt(['/needs-you'])
    await review(container, 2)
    expect(shownId()).toBe(3)
    await act(async () => { go(-1) })
    expect(where.search).toBe('')
    expect(listShown()).toBe(true)
    expect(pop()).toBeNull()
  })

  it('a link to /needs-you?decision=<id> opens that decision; Back then shows the list', async () => {
    await mountAt(['/needs-you?decision=2'])
    expect(shownId()).toBe(2)
    expect(listShown()).toBe(false)
    await click(button(bar()!, 'Back'))
    expect(where.pathname).toBe('/needs-you')
    expect(where.search).toBe('')
    expect(listShown()).toBe(true)
  })

  it('next / previous step between decisions without the list, and keep Back meaning "the list"', async () => {
    const { container } = await mountAt(['/needs-you'])
    await review(container, 0)
    await click(bar()!.querySelector('button[aria-label="Next decision"]'))
    expect(shownId()).toBe(2)
    expect(where.search).toBe('?decision=2')
    await click(bar()!.querySelector('button[aria-label="Next decision"]'))
    expect(shownId()).toBe(3)
    await click(bar()!.querySelector('button[aria-label="Previous decision"]'))
    expect(shownId()).toBe(2)
    expect(listShown()).toBe(false)
    // The steps replaced the entry: the browser's Back goes straight to the list.
    await act(async () => { go(-1) })
    expect(where.search).toBe('')
    expect(listShown()).toBe(true)
  })

  it('answering moves on to the next decision by itself', async () => {
    const { container } = await mountAt(['/needs-you'])
    await review(container, 0)
    await click(button(pop()!, 'Approve recommended'))
    expect(decides()[0].url).toMatch(/\/decisions\/1\/decide$/)
    await wait(80)
    expect(shownId()).toBe(2)
    expect(where.search).toBe('?decision=2')
    expect(listShown()).toBe(false)
  })

  it('after the last answer the list comes back with a short "all caught up" line', async () => {
    queue = [item(1), item(2)]
    const { container } = await mountAt(['/start', '/needs-you'], 1)
    await review(container, 0)
    await click(button(pop()!, 'Approve recommended'))
    await wait(80)
    expect(shownId()).toBe(2)
    await click(button(pop()!, 'Approve recommended'))
    await wait(80)
    expect(pop()).toBeNull()
    expect(listShown()).toBe(true)
    expect(where.pathname).toBe('/needs-you')
    expect(where.search).toBe('')
    expect(text(document.querySelector('[data-testid="needs-you-notice"]'))).toContain('All caught up. No decisions are waiting.')
    expect(text(document.querySelector('[data-testid="stack-empty"]'))).toContain('You answered 2 decisions.')
    expect(decides().map(r => r.url.match(/(\d+)\/decide$/)![1])).toEqual(['1', '2'])
  })

  it('a link to a decision that is no longer waiting shows the list and says so', async () => {
    await mountAt(['/needs-you?decision=99'])
    await wait(0)
    expect(pop()).toBeNull()
    expect(where.search).toBe('')
    expect(listShown()).toBe(true)
    expect(text(document.querySelector('[data-testid="needs-you-notice"]'))).toContain('That decision is no longer waiting for you.')
  })
})

/* From 1280px the decision stays a centred pop-up, and it is in the URL too. */
describe('wide desktop: the pop-up is in the URL', () => {
  it('Review adds ?decision=<id>; Not now and the browser Back both close it', async () => {
    const { container } = await mountAt(['/needs-you'])
    expect(document.querySelector('[data-testid="needs-you-page"]')?.getAttribute('data-layout')).toBe('single')
    await review(container, 0)
    expect(document.querySelector('[role="dialog"]')?.contains(pop())).toBe(true)
    expect(document.querySelector('[data-testid="decision-drill-bar"]')).toBeNull()
    expect(where.search).toBe('?decision=1')
    await click(button(pop()!, 'Not now'))
    expect(pop()).toBeNull()
    expect(where.search).toBe('')
    await review(container, 1)
    expect(shownId()).toBe(2)
    await act(async () => { go(-1) })
    expect(pop()).toBeNull()
  })

  it('a link opens the pop-up on that decision', async () => {
    await mountAt(['/needs-you?decision=3'])
    expect(shownId()).toBe(3)
    expect(document.querySelector('[role="dialog"]')).not.toBeNull()
  })
})

describe('top-nav badge', () => {
  it('shows the number waiting, refreshes when a decision is answered, and hides the pill at zero', async () => {
    const { container } = await render(<MemoryRouter><NeedsYouBadge /></MemoryRouter>)
    await wait(0)
    const badge = container.querySelector('[data-testid="needs-you-badge"]')!
    expect(badge.getAttribute('href')).toBe('/needs-you')
    expect(text(container.querySelector('[data-testid="needs-you-count"]'))).toBe('3')
    expect(badge.getAttribute('aria-label')).toBe('Needs you: 3 decisions waiting')
    queue = []
    await act(async () => notifyNeedsYouChanged())
    await wait(0)
    expect(container.querySelector('[data-testid="needs-you-count"]')).toBeNull()
    expect(badge.getAttribute('aria-label')).toBe('Needs you: nothing waiting')
    expect(badgeText(12)).toBe('9+')
  })
})

describe('bot chat: a stale needs-you post', () => {
  const agent = { slug: 'outreach', name: 'Outreach Bot', avatar: 'OB', colour: 'blue' } as unknown as ChatAgentInfo
  it('collapses to one resolved line with no Approve / Reply buttons', async () => {
    const m: ChatMessage = {
      id: 5, role: 'assistant', content: 'Outreach Bot needs a decision from you on card #901076.', provider: null, model: null, tool_name: null,
      meta: { kind: 'bot_needs_you', objective_id: 901076, reason: 'decision', title: 'Weekly batch', resolved: { text: 'Resolved: no longer needed (card finished).', reason: 'no longer needed (card finished)' } },
      created_at: '2026-11-15 10:00:00',
    }
    const { container } = await render(<MemoryRouter><NeedsYouMessage m={m} agent={agent} /></MemoryRouter>)
    const row = container.querySelector('[data-testid="needs-you-resolved"]')
    expect(text(row)).toContain('Resolved: no longer needed (card finished).')
    expect(text(row)).toContain('#901076')
    expect(container.querySelectorAll('button')).toHaveLength(0)
    expect(container.querySelector('[data-testid="needs-you-message"]')).toBeNull()
  })

  it('a live decision post with no decision record is one line pointing to Needs you (obj 902315)', async () => {
    const m: ChatMessage = {
      id: 6, role: 'assistant', content: 'Outreach Bot needs a decision from you on card #901077.', provider: null, model: null, tool_name: null,
      meta: { kind: 'bot_needs_you', objective_id: 901077, reason: 'decision', title: 'Weekly batch' },
      created_at: '2026-11-15 10:00:00',
    }
    const { container } = await render(<MemoryRouter><NeedsYouMessage m={m} agent={agent} /></MemoryRouter>)
    expect(text(container.querySelector('[data-testid="decision-pointer"]'))).toContain('One decision was sent to your Needs you tab: about “Weekly batch”. Open it there to answer.')
    expect(button(container, 'Reply')).toBeFalsy()
  })
})
