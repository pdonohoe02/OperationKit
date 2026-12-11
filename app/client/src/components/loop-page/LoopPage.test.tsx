import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act } from 'react'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom'
import { render, cleanup, click } from '../../test/render'
import { paintTheme } from '../../lib/theme'
import { resetBotAvatars } from '../../lib/botAvatars'
import { resetCardLoopsForTest } from './cardLoops'
import type { LoopDetail } from './loopView'

/* obj 902223 — the loop page (design §9.3) and its review view (§9.4):
   header, asked by, goal (with the change history), needs you, grouped cards,
   timeline; the review panel with the goal next to what was done, warnings and
   Close loop / Send back for a person who may close; "Link cards" for a person;
   404 / loops-off messages. The socket is stubbed (live refetch is a refetch). */

vi.mock('../../hooks/useWebSocket', () => ({ useWebSocket: () => ({ send: () => {}, connected: false, state: 'disconnected' }) }))

const { LoopPage } = await import('./LoopPage')

function detail(over: Partial<LoopDetail> = {}): LoopDetail {
  return {
    id: 12, ref: 'L-12', workspace: 'operationkit', title: 'Knowledge base update', goal: 'Memory search answers from the event log',
    context: 'Operator asked for this after the calls work.', state: 'open', display_status: 'working', status_label: 'Working', health: 'ok',
    stuck_reason: null, stuck_since: null, owner_bot: 'operation-kit-dev', helpers: ['legal'], requested_by: { id: 1, username: 'operator' },
    origin_kind: 'chat', origin_ref: 'chat:501', origin_excerpt: 'Can we make memory search use the event log?', origin_why: 'Operator wants one memory source.',
    card_counts: { needs_you: 0, bots_handling: 0, working: 1, queued: 0, review: 0, done: 1, cancelled: 0, total: 2 }, open_decisions: 0,
    completion_summary: null, completion_outcomes: null, completed_at: null, closed_at: null, closed_by: null, close_note: null, sent_back_count: 0,
    created_at: '2026-12-01T10:00:00Z', updated_at: '2026-12-04T10:00:00Z',
    cards: [
      { id: 902177, title: 'Memory redesign', status: 'done', group: 'done', needs_you: [], parent_id: null, pr_url: null, pr_number: null, prs: [{ pr_number: 980, pr_url: 'https://github.com/acme/cc/pull/980', repo: 'acme/cc', state: 'merged' }], final_summary: 'Shipped the event log.', inherited_from: null, linked_by: 'bot:operation-kit-dev', linked_at: '2026-12-01T10:00:00Z', updated_at: null },
      { id: 902180, title: 'Event-log store', status: 'working', group: 'working', needs_you: [], parent_id: 902177, pr_url: null, pr_number: null, prs: [], final_summary: null, inherited_from: 902177, linked_by: 'system:inherit', linked_at: '2026-12-01T10:00:00Z', updated_at: null },
    ],
    hidden_cards: 0, decisions: [], hidden_decisions: 0, goal_changes: [],
    timeline: { events: [
      { id: 3, loop_id: 12, at: '2026-12-04T09:00:00Z', actor_type: 'bot', actor: 'operation-kit-dev', kind: 'update', body: 'Store merged; ingest next.' },
      { id: 2, loop_id: 12, at: '2026-12-01T10:00:00Z', actor_type: 'bot', actor: 'operation-kit-dev', kind: 'card_linked', objective_id: 902177, meta: { children: [902180] } },
      { id: 1, loop_id: 12, at: '2026-12-01T10:00:00Z', actor_type: 'bot', actor: 'operation-kit-dev', kind: 'created', body: null },
    ], next_before: null },
    viewer: { can_close: true, can_edit: true },
    ...over,
  }
}

type Req = { url: string; method: string; body: Record<string, unknown> | null }
let requests: Req[] = []
let reply: (r: Req) => Response | null

function json(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

beforeEach(() => {
  requests = []
  resetBotAvatars()
  resetCardLoopsForTest()
  reply = () => null
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const r: Req = { url: String(url), method: init?.method ?? 'GET', body: init?.body ? JSON.parse(String(init.body)) : null }
    requests.push(r)
    const custom = reply(r)
    if (custom) return custom
    if (r.url.endsWith('/agent-chat/agents')) return json(200, { agents: [
      { slug: 'operation-kit-dev', name: 'Operation Kit Dev', avatar: 'OK', colour: 'blue' },
      { slug: 'legal', name: 'Legal', avatar: 'LG', colour: 'green' },
    ] })
    return json(404, { error: 'not mocked' })
  }))
})

afterEach(async () => {
  await cleanup()
  vi.unstubAllGlobals()
  document.documentElement.removeAttribute('data-theme')
})

const text = (el: ParentNode | null) => (el as HTMLElement | null)?.textContent ?? ''
const wait = (ms = 0) => act(async () => { await new Promise(r => setTimeout(r, ms)) })
const q = (root: ParentNode, id: string) => root.querySelector(`[data-testid="${id}"]`)
const RAW_COLOUR = /\b(?:bg|text|border|ring)-(?:white|black|gray|slate|zinc|neutral|stone|red|green|blue|yellow|amber|emerald|orange|sky|indigo|violet|purple|pink|rose|lime|teal|cyan)(?:-\d{2,3})?\b/

async function mount(path = '/loops/12') {
  const r = await render(<MemoryRouter initialEntries={[path]}><Routes><Route path="/loops/:id" element={<LoopPage />} /></Routes></MemoryRouter>)
  await wait(0)
  await wait(0)
  return r
}

function serve(d: LoopDetail, extra?: (r: Req) => Response | null) {
  reply = r => {
    const e = extra?.(r)
    if (e) return e
    if (r.method === 'GET' && /\/loops\/12$/.test(r.url)) return json(200, d)
    return null
  }
}

describe('the loop page (§9.3)', () => {
  for (const theme of ['light', 'dark'] as const) {
    it(`shows header, asked by, goal, grouped cards and the timeline (${theme})`, async () => {
      paintTheme(theme)
      serve(detail())
      const { container } = await mount()
      const header = q(container, 'loop-header')!
      expect(text(header)).toContain('L-12')
      expect(text(header)).toContain('Knowledge base update')
      expect(text(q(container, 'loop-status-pill'))).toBe('Working')
      expect(text(q(container, 'loop-owner'))).toContain('Operation Kit Dev')
      expect(text(q(container, 'loop-helpers'))).toContain('Legal')
      const asked = q(container, 'loop-asked-by')!
      expect(text(asked)).toContain('Asked by operator')
      expect(text(asked)).toContain('Can we make memory search use the event log?')
      expect(text(asked)).toContain('Operator wants one memory source.')
      expect(q(container, 'loop-origin-link')?.getAttribute('href')).toBe('/chat/operation-kit-dev')
      expect(text(q(container, 'loop-goal'))).toContain('Memory search answers from the event log')
      expect(q(container, 'loop-needs-you')).toBeNull()
      const groups = [...container.querySelectorAll('[data-testid="loop-card-group"]')].map(g => g.getAttribute('data-group'))
      expect(groups).toEqual(['working', 'done'])
      expect(q(container, 'loop-review')).toBeNull()
      const items = [...container.querySelectorAll('[data-testid="loop-timeline-item"]')].map(i => i.getAttribute('data-kind'))
      expect(items).toEqual(['update', 'card_linked', 'created'])
      expect(text(q(container, 'loop-timeline'))).toContain('Store merged; ingest next.')
      const classes = [container, ...container.querySelectorAll('*')].flatMap(el => [...el.classList])
      expect(classes.filter(c => RAW_COLOUR.test(c))).toEqual([])
    })
  }

  it('shows the goal change with the old text', async () => {
    serve(detail({ goal_changes: [{ id: 9, at: '2026-12-02T10:00:00Z', actor_type: 'bot', actor: 'operation-kit-dev', old_goal: 'Fix memory', new_goal: 'Memory search answers from the event log' }] }))
    const { container } = await mount()
    const changed = q(container, 'loop-goal-changed')!
    expect(text(changed)).toContain('Goal changed by Operation Kit Dev')
    expect(text(changed)).toContain('Fix memory')
  })

  // obj 902452: every Needs-you decision is shown INLINE (question, one line of context, a button
  // per option, Reply), never a row that only says "Open card".
  const openDecision = (over: Record<string, unknown> = {}) => ({ id: 77, objective_id: null, loop_id: 12, workspace: 'operationkit', agent_slug: 'operation-kit-dev', source: 'bot', state: 'open', incomplete: false, flags: [],
    briefing: { context: 'Old notes exist.', question: 'Also migrate the old notes?', options: [
      { key: 'A', label: 'Yes', pros: ['One place'], cons: ['Slower'], next: 'I file a card.' },
      { key: 'B', label: 'No', pros: ['Faster'], cons: ['Two places'], next: 'I close it out.' },
    ], recommended: 'A', recommended_why: 'One memory.' },
    raw_note: null, chosen: null, decided_by: null, decided_at: null, decision_note: null, outcome: null, outcome_text: null, thread: [], created_at: '2026-12-04 10:00:00', updated_at: '2026-12-04 10:00:00', ...over })

  it('lists every open decision inline with its question, context and answer buttons (obj 902452)', async () => {
    const dec = openDecision()
    // A card decision raised before the card joined the loop has no loop_id: it is read by id, never lost.
    const cardDec = openDecision({ id: 88, objective_id: 902433, loop_id: null, briefing: { ...dec.briefing, question: 'Re-run the review or accept it?', context: 'The reviewer could not run vitest; CI is green.' } })
    const d = detail({ display_status: 'needs_you', status_label: 'Needs you', open_decisions: 2, decisions: [{ id: 77, objective_id: null, loop_id: 12, created_at: null }],
      cards: [...detail().cards,
        { ...detail().cards[1], id: 902433, title: 'A blocked reviewer-unverifiable review can be re-run', status: 'review', group: 'needs_you', needs_you: ['decision'], decision_ids: [88], inherited_from: null, parent_id: null },
        { ...detail().cards[1], id: 902185, title: 'Privacy', status: 'working', group: 'needs_you', needs_you: ['blocker'], inherited_from: null, parent_id: null },
      ] })
    serve(d, r => {
      if (r.url.includes('/decisions?loop_id=12')) return json(200, { loop_id: 12, decisions: [dec, { ...dec, id: 70, state: 'decided' }] })
      if (/\/decisions\/77$/.test(r.url)) return json(200, { decision: dec })
      if (/\/decisions\/88$/.test(r.url)) return json(200, { decision: cardDec })
      return null
    })
    const { container } = await mount()
    await wait(0)
    const needs = q(container, 'loop-needs-you')!
    expect([...needs.querySelectorAll('[data-testid="loop-decision"]')].map(x => x.getAttribute('data-decision-id'))).toEqual(['77', '88'])
    const inline = [...needs.querySelectorAll('[data-testid="inline-decision"]')]
    expect(inline).toHaveLength(2)
    expect(text(inline[0].querySelector('[data-testid="inline-decision-question"]'))).toBe('Also migrate the old notes?')
    expect(text(inline[0].querySelector('[data-testid="inline-decision-context"]'))).toBe('Old notes exist.')
    expect([...inline[0].querySelectorAll('[data-testid="inline-decision-option"]')].map(b => b.getAttribute('data-key'))).toEqual(['A', 'B'])
    expect(inline[0].querySelector('[data-testid="inline-decision-reply-toggle"]')).toBeTruthy()
    // The #902433 card: its decision is inline with the card named above it, not a bare "Open card" row.
    expect(text(inline[1])).toContain('#902433')
    expect(text(inline[1])).toContain('Re-run the review or accept it?')
    expect([...needs.querySelectorAll('[data-testid="loop-needs-card"]')].map(x => x.getAttribute('data-card-id'))).toEqual(['902185'])
    expect(text(q(needs, 'loop-needs-card'))).toContain('Blocked')
    // The CARDS section shows the same decision on the card's row, answerable there too.
    const row = container.querySelector('[data-testid="loop-card"][data-card-id="902433"]')!
    expect(row.querySelector('[data-testid="inline-decision"]')?.getAttribute('data-decision-id')).toBe('88')
  })

  it('answering inline uses the decide route and the item leaves Needs you at once (obj 902452)', async () => {
    const dec = openDecision()
    const d = detail({ display_status: 'needs_you', status_label: 'Needs you', open_decisions: 1, decisions: [{ id: 77, objective_id: null, loop_id: 12, created_at: null }] })
    serve(d, r => {
      if (r.url.includes('/decisions?loop_id=12')) return json(200, { loop_id: 12, decisions: [dec] })
      if (r.method === 'GET' && /\/decisions\/77$/.test(r.url)) return json(200, { decision: dec })
      if (r.method === 'POST' && /\/decisions\/77\/decide$/.test(r.url)) {
        return json(200, { decision: { ...dec, state: 'decided', chosen: 'B' }, outcome: 'delivered', outcome_text: 'Sent to Operation Kit Dev.', can_reopen: false })
      }
      return null
    })
    const { container } = await mount()
    await wait(0)
    const option = container.querySelector('[data-testid="inline-decision"] [data-testid="inline-decision-option"][data-key="B"]')
    await click(option)
    await wait(0)
    const posted = requests.find(r => r.method === 'POST')!
    expect(posted.url).toMatch(/\/api\/decisions\/77\/decide$/)
    expect(posted.body).toEqual({ choice: 'B' })
    // Gone from Needs you right away, though the loop read still lists it until its next refresh.
    expect(container.querySelector('[data-testid="inline-decision"][data-decision-id="77"]')).toBeNull()
  })

  it('Reply sends the person\'s own words as the answer (obj 902452)', async () => {
    const dec = openDecision()
    serve(detail({ display_status: 'needs_you', open_decisions: 1, decisions: [{ id: 77, objective_id: null, loop_id: 12, created_at: null }] }), r => {
      if (r.url.includes('/decisions?loop_id=12')) return json(200, { loop_id: 12, decisions: [dec] })
      if (r.method === 'GET' && /\/decisions\/77$/.test(r.url)) return json(200, { decision: dec })
      if (r.method === 'POST') return json(200, { decision: { ...dec, state: 'decided', chosen: 'own' }, outcome: 'delivered', outcome_text: 'Sent.', can_reopen: false })
      return null
    })
    const { container } = await mount()
    await wait(0)
    await click(container.querySelector('[data-testid="inline-decision-reply-toggle"]'))
    const box = container.querySelector<HTMLTextAreaElement>('[data-testid="own-answer-form"] textarea')!
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!
      setter.call(box, 'Migrate only the last year.')
      box.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => { box.closest('form')!.requestSubmit() })
    await wait(0)
    expect(requests.find(r => r.method === 'POST')?.body).toEqual({ choice: 'own', answer: 'Migrate only the last year.' })
  })

  it('"Full briefing" opens the pop-up; decided ones are listed under Decisions attached (obj 902313)', async () => {
    const dec = openDecision()
    const old = { ...dec, id: 70, state: 'decided', chosen: 'B', decided_by: 'operator', decided_at: '2026-12-03 10:00:00', briefing: { ...dec.briefing, question: 'Deploy now?' } }
    const d = detail({ display_status: 'needs_you', status_label: 'Needs you', open_decisions: 1, decisions: [{ id: 77, objective_id: null, loop_id: 12, created_at: null }] })
    serve(d, r => {
      if (r.url.includes('/decisions?loop_id=12')) return json(200, { loop_id: 12, decisions: [dec, old] })
      if (/\/decisions\/77$/.test(r.url)) return json(200, { decision: dec })
      return null
    })
    const { container } = await mount()
    await wait(0)
    expect(q(container, 'loop-status-pill')!.querySelector('[data-tone]')!.getAttribute('data-tone')).toBe('needs')
    expect(q(container, 'loop-decision-dialog')).toBeNull()
    await click(q(container, 'inline-decision-full'))
    const dialog = document.querySelector('[data-testid="loop-decision-dialog"]')!
    expect(text(dialog)).toContain('Also migrate the old notes?')
    expect(text(dialog)).toContain('Loop: Knowledge base update')
    // Decided ones.
    const attached = q(container, 'loop-decisions-attached')!
    expect([...attached.querySelectorAll('[data-testid="loop-decided"]')].map(x => x.getAttribute('data-decision-id'))).toEqual(['70'])
    expect(text(attached)).toContain('No')
    expect(text(attached)).toContain('Asked: Deploy now? · Decided by operator')
  })

  it('a loop with no decisions asks the decisions route nothing', async () => {
    serve(detail())
    await mount()
    expect(requests.some(r => r.url.includes('/decisions?'))).toBe(false)
  })

  it('a loop the viewer cannot see says so (404), and loops switched off says so (403)', async () => {
    reply = r => (/\/loops\/12$/.test(r.url) ? json(404, { error: 'Loop 12 not found', code: 'not_found' }) : null)
    const a = await mount()
    expect(text(q(a.container, 'loop-page-error'))).toContain('L-12 was not found, or you cannot see it')
    await cleanup()
    reply = r => (/\/loops\/12$/.test(r.url) ? json(403, { error: 'Loops are switched off on this install (settings.loops_enabled)', code: 'loops_disabled' }) : null)
    const b = await mount()
    expect(text(q(b.container, 'loop-page-error'))).toContain('Loops are switched off')
  })
})

describe('the review view (§9.4)', () => {
  const review = (over: Partial<LoopDetail> = {}) => detail({
    state: 'review', display_status: 'review', status_label: 'Complete, waiting for review', completed_at: '2026-12-04T11:00:00Z',
    completion_summary: 'The event log is live and memory search reads it.',
    completion_outcomes: [
      { criterion: 'Event log stores every card event', evidence: 'Card #902177 done, PR 980 merged', card_ids: [902177], pr_urls: ['https://github.com/acme/cc/pull/980'] },
      { criterion: 'Docs updated', evidence: '' },
    ],
    goal_changes: [{ id: 9, at: '2026-12-02T10:00:00Z', actor_type: 'bot', actor: 'operation-kit-dev', old_goal: 'Fix memory', new_goal: 'Memory search answers from the event log' }],
    cards: [detail().cards[0], { ...detail().cards[1], status: 'cancelled', group: 'cancelled' }],
    ...over,
  })

  it('opens on the goal next to what was done, with warnings, above everything else', async () => {
    serve(review())
    const { container } = await mount()
    const panel = q(container, 'loop-review')!
    // Above the asked-by section.
    expect(panel.compareDocumentPosition(q(container, 'loop-asked-by')!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(text(q(panel, 'loop-review-goal'))).toContain('Memory search answers from the event log')
    expect(text(q(panel, 'loop-review-original-goal'))).toContain('Fix memory')
    expect(text(q(panel, 'loop-review-goal'))).toContain('Can we make memory search use the event log?')
    const done = q(panel, 'loop-review-done')!
    expect(text(done)).toContain('The event log is live and memory search reads it.')
    expect(panel.querySelectorAll('[data-testid="loop-review-outcome"]')).toHaveLength(2)
    expect(text(q(panel, 'loop-review-card-counts'))).toBe('1 done · 1 cancelled')
    expect([...panel.querySelectorAll('[data-testid="loop-review-pr"]')].map(p => p.getAttribute('data-pr-state'))).toEqual(['merged'])
    const warnings = [...panel.querySelectorAll('[data-warning]')].map(w => w.getAttribute('data-warning'))
    expect(warnings).toEqual(['cancelled_card', 'goal_changed', 'no_evidence'])
    // A finished card's final summary is one tap away.
    await click(panel.querySelector('[data-testid="loop-review-card"]'))
    expect(text(panel)).toContain('Shipped the event log.')
  })

  it('puts the goal and what was done side by side, with a summary line and the review footer (obj 902313)', async () => {
    serve(review())
    const { container } = await mount()
    expect(text(q(container, 'loop-summary-line'))).toMatch(/^Operation Kit Dev marked this loop complete .* · 2 cards · started /)
    const pill = q(container, 'loop-status-pill')!
    expect(text(pill)).toBe('Ready for review')
    expect(pill.querySelector('[data-tone]')!.getAttribute('data-tone')).toBe('review')
    const panel = q(container, 'loop-review')!
    expect(text(q(panel, 'loop-review-goal'))).toContain('Goal · what you asked for')
    expect(text(q(panel, 'loop-review-done'))).toContain('Done · what Operation Kit Dev reports')
    // Evidence chips: the PR with its merged state, then the finished cards.
    expect(text(q(panel, 'loop-review-prs'))).toContain('cc PR 980 merged')
    expect(text(q(panel, 'loop-review-prs'))).toContain('Card #902177')
    // The goal is in the panel, so the separate goal block is not repeated.
    expect(q(container, 'loop-goal')).toBeNull()
    const footer = q(container, 'loop-review-actions')!
    expect(text(footer)).toContain('Closing moves the loop to Done. Its cards stay on the board.')
    expect(text(q(footer, 'loop-review-send-back'))).toBe('Send back with a note')
    expect(text(q(footer, 'loop-review-close'))).toBe('Close loop')
    // Breadcrumb back to the feed.
    expect(container.querySelector('nav[aria-label="Breadcrumb"] a')!.getAttribute('href')).toBe('/loops')
  })

  it('Close loop posts to /close with the note and reloads', async () => {
    let closed = false
    serve(review(), r => {
      if (r.method === 'POST' && r.url.endsWith('/loops/12/close')) { closed = true; return json(200, { ok: true, loop: { ...review(), state: 'closed' } }) }
      if (closed && r.method === 'GET' && /\/loops\/12$/.test(r.url)) return json(200, { ...review(), state: 'closed', display_status: 'closed', status_label: 'Closed', closed_by: { id: 1, username: 'operator' }, closed_at: '2026-12-04T12:00:00Z' })
      return null
    })
    const { container } = await mount()
    await click(q(container, 'loop-review-close'))
    const modal = document.querySelector('[data-testid="loop-action-modal"]') as HTMLFormElement
    expect(modal.getAttribute('data-action')).toBe('close')
    const note = document.querySelector('[data-testid="loop-action-note"]') as HTMLTextAreaElement
    await act(async () => {
      const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!
      set.call(note, 'Looks right.')
      note.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => { modal.requestSubmit() })
    await wait(0)
    await wait(0)
    const post = requests.find(r => r.method === 'POST' && r.url.endsWith('/loops/12/close'))
    expect(post?.body).toEqual({ note: 'Looks right.' })
    expect(q(container, 'loop-review')).toBeNull()
    expect(text(q(container, 'loop-ended'))).toContain('Closed by operator')
  })

  it('Close loop offers "Also mark N review cards done", ticked by default, and lists the cards that stay open (obj 902832)', async () => {
    const closeCards = {
      eligible: [{ id: 902180, title: 'Event-log store', reasons: [] }, { id: 902181, title: 'Ingest', reasons: [] }],
      held: [{ id: 902177, title: 'Memory redesign', reasons: ['its pull request is not merged'] }],
    }
    serve(review({ close_cards: closeCards }), r => {
      if (r.method === 'POST' && r.url.endsWith('/loops/12/close')) return json(200, { ok: true, loop: { ...review(), state: 'closed' }, closed_cards: [902180, 902181], held_cards: closeCards.held })
      return null
    })
    const { container } = await mount()
    await click(q(container, 'loop-review-close'))
    const modal = document.querySelector('[data-testid="loop-action-modal"]') as HTMLFormElement
    const box = document.querySelector('[data-testid="loop-close-cards-checkbox"]') as HTMLInputElement
    expect(box.checked).toBe(true)
    expect(text(document.querySelector('[data-testid="loop-close-cards-option"]'))).toBe('Also mark 2 review cards done')
    const held = text(document.querySelector('[data-testid="loop-close-held"]'))
    expect(held).toContain('#902177 Memory redesign')
    expect(held).toContain('its pull request is not merged')
    await act(async () => { modal.requestSubmit() })
    await wait(0)
    await wait(0)
    expect(requests.find(r => r.method === 'POST' && r.url.endsWith('/loops/12/close'))?.body).toEqual({ close_review_cards: true })
  })

  it('unticking the box closes the loop and leaves its cards alone (obj 902832)', async () => {
    serve(review({ close_cards: { eligible: [{ id: 902180, title: 'Event-log store', reasons: [] }], held: [] } }), r => {
      if (r.method === 'POST' && r.url.endsWith('/loops/12/close')) return json(200, { ok: true, loop: { ...review(), state: 'closed' }, closed_cards: [], held_cards: [] })
      return null
    })
    const { container } = await mount()
    await click(q(container, 'loop-review-close'))
    const modal = document.querySelector('[data-testid="loop-action-modal"]') as HTMLFormElement
    expect(text(document.querySelector('[data-testid="loop-close-cards-option"]'))).toBe('Also mark 1 review card done')
    await click(document.querySelector('[data-testid="loop-close-cards-checkbox"]'))
    expect((document.querySelector('[data-testid="loop-close-cards-checkbox"]') as HTMLInputElement).checked).toBe(false)
    await act(async () => { modal.requestSubmit() })
    await wait(0)
    await wait(0)
    expect(requests.find(r => r.method === 'POST' && r.url.endsWith('/loops/12/close'))?.body).toEqual({})
  })

  it('Send back shows no card checkbox, and a loop completed as an FYI says so (obj 902832)', async () => {
    serve(review({ close_cards: { eligible: [{ id: 902180, title: 'Event-log store', reasons: [] }], held: [] } }))
    const a = await mount()
    await click(q(a.container, 'loop-review-send-back'))
    expect(document.querySelector('[data-testid="loop-action-modal"]')).not.toBeNull()
    expect(document.querySelector('[data-testid="loop-close-cards-option"]')).toBeNull()
    await cleanup()
    serve(detail({ state: 'closed', display_status: 'closed', status_label: 'Completed (FYI)', completion_kind: 'fyi' }))
    const b = await mount()
    expect(text(q(b.container, 'loop-fyi'))).toBe('Completed (FYI)')
    expect(q(b.container, 'loop-review-close')).toBeNull()
  })

  it('a loop action tells the Feed, nav badge and strips (cc:loops-changed) (obj 902470)', async () => {
    let closed = false
    serve(review(), r => {
      if (r.method === 'POST' && r.url.endsWith('/loops/12/close')) { closed = true; return json(200, { ok: true, loop: { ...review(), state: 'closed' } }) }
      if (closed && r.method === 'GET' && /\/loops\/12$/.test(r.url)) return json(200, { ...review(), state: 'closed', display_status: 'closed', status_label: 'Closed', closed_by: { id: 1, username: 'operator' }, closed_at: '2026-12-04T12:00:00Z' })
      return null
    })
    const { LOOPS_CHANGED_EVENT } = await import('../loops/loops-api')
    let fired = 0
    const onChange = () => { fired += 1 }
    window.addEventListener(LOOPS_CHANGED_EVENT, onChange)
    try {
      const { container } = await mount()
      expect(fired).toBe(0)
      await click(q(container, 'loop-review-close'))
      const modal = document.querySelector('[data-testid="loop-action-modal"]') as HTMLFormElement
      await act(async () => { modal.requestSubmit() })
      await wait(0)
      await wait(0)
      expect(requests.some(r => r.method === 'POST' && r.url.endsWith('/loops/12/close'))).toBe(true)
      expect(fired).toBe(1)
    } finally {
      window.removeEventListener(LOOPS_CHANGED_EVENT, onChange)
    }
  })

  it('Send back needs a note before anything is sent', async () => {
    serve(review())
    const { container } = await mount()
    await click(q(container, 'loop-review-send-back'))
    const modal = document.querySelector('[data-testid="loop-action-modal"]') as HTMLFormElement
    expect(modal.getAttribute('data-action')).toBe('send-back')
    await act(async () => { modal.requestSubmit() })
    expect(text(modal)).toContain('A note is required')
    expect(requests.some(r => r.url.endsWith('/send-back'))).toBe(false)
  })

  it('a person who may not close sees no Close / Send back buttons', async () => {
    serve({ ...review(), viewer: { can_close: false, can_edit: true } })
    const { container } = await mount()
    expect(q(container, 'loop-review-close')).toBeNull()
    expect(q(container, 'loop-review-send-back')).toBeNull()
    expect(text(q(container, 'loop-review-no-close'))).toContain('Only an admin of this workspace or the person who asked')
  })
})

describe('Back to Loops on a closed or dropped loop (obj 902675)', () => {
  const closed = (over: Partial<LoopDetail> = {}) => detail({
    state: 'closed', display_status: 'closed', status_label: 'Closed',
    closed_by: { id: 1, username: 'operator' }, closed_at: new Date().toISOString(), close_note: 'Looks right.',
    viewer: { can_close: true, can_edit: true }, ...over,
  })

  function Where() {
    const l = useLocation()
    return <p data-testid="where">{l.pathname + l.search}</p>
  }
  async function mountFrom(entry: string | { pathname: string; state: unknown }, element = <LoopPage />) {
    const r = await render(
      <MemoryRouter initialEntries={[entry]}>
        <Routes>
          <Route path="/loops/:id" element={element} />
          <Route path="*" element={<Where />} />
        </Routes>
      </MemoryRouter>,
    )
    await wait(0)
    await wait(0)
    return r
  }
  const back = (c: ParentNode) => q(c, 'loop-back-to-feed') as HTMLButtonElement | null

  it('a closed loop opened by its address shows Back to Loops beside Reopen, and it opens Loops', async () => {
    serve(closed())
    const { container } = await mountFrom('/loops/12')
    const banner = q(container, 'loop-ended')!
    expect(text(banner)).toContain('Closed by operator')
    expect(text(banner)).toContain('Looks right.')
    expect(text(back(banner))).toBe('Back to Loops')
    // Reopen is still there, before the new button; the breadcrumb is kept.
    expect(q(banner, 'loop-reopen-open')).not.toBeNull()
    expect(container.querySelector('nav[aria-label="Breadcrumb"]')).not.toBeNull()
    await act(async () => { back(banner)!.click() })
    expect(text(q(container, 'where'))).toBe('/feed')
  })

  it('goes back to Loops with the filters it had when the loop was opened from it', async () => {
    serve(closed())
    const { container } = await mountFrom({ pathname: '/loops/12', state: { feedSearch: '?bot=legal&asked=me&loop=9&x=1' } })
    await act(async () => { back(container)!.click() })
    expect(text(q(container, 'where'))).toBe('/feed?bot=legal&asked=me')
  })

  it('right after Close loop the page shows Back to Loops', async () => {
    let isClosed = false
    const inReview = detail({ state: 'review', display_status: 'review', status_label: 'Ready for review', completion_summary: 'Done.', viewer: { can_close: true, can_edit: true } })
    serve(inReview, r => {
      if (r.method === 'POST' && r.url.endsWith('/loops/12/close')) { isClosed = true; return json(200, { ok: true, loop: closed() }) }
      if (r.method === 'GET' && /\/loops\/12$/.test(r.url) && isClosed) return json(200, closed())
      return null
    })
    const { container } = await mountFrom('/loops/12')
    expect(back(container)).toBeNull()
    await act(async () => { (q(container, 'loop-review-close') as HTMLButtonElement).click() })
    await act(async () => { (document.querySelector('[data-testid="loop-action-modal"]') as HTMLFormElement).requestSubmit() })
    await wait(0)
    await wait(0)
    expect(q(container, 'loop-review-actions')).toBeNull()
    expect(text(back(container))).toBe('Back to Loops')
  })

  it('a dropped loop has it too, and a person who may not reopen still gets it', async () => {
    serve(closed({ state: 'dropped', display_status: 'dropped', status_label: 'Dropped', viewer: { can_close: false, can_edit: false } }))
    const { container } = await mountFrom('/loops/12')
    expect(text(q(container, 'loop-ended'))).toContain('Dropped by operator')
    expect(q(container, 'loop-reopen-open')).toBeNull()
    expect(back(container)).not.toBeNull()
  })

  it('open and ready-for-review loops have no Back to Loops', async () => {
    serve(detail())
    const open = await mountFrom('/loops/12')
    expect(q(open.container, 'loop-ended')).toBeNull()
    expect(back(open.container)).toBeNull()
  })

  it('in the Feed drill-in it is the same Back as the header; in the side pane there is none', async () => {
    serve(closed())
    const onBack = vi.fn()
    const drill = await mountFrom('/loops/12', <LoopPage id={12} onBack={onBack} />)
    await act(async () => { back(drill.container)!.click() })
    expect(onBack).toHaveBeenCalledTimes(1)
    expect(q(drill.container, 'where')).toBeNull()
    await cleanup()
    const pane = await mountFrom('/loops/12', <LoopPage id={12} pane />)
    expect(q(pane.container, 'loop-reopen-open')).not.toBeNull()
    expect(back(pane.container)).toBeNull()
  })
})

describe('Link cards for a person (§6)', () => {
  async function typeCards(container: HTMLElement, value: string) {
    await click(q(container, 'loop-link-cards-open'))
    const input = q(container, 'loop-link-cards-input') as HTMLTextAreaElement
    await act(async () => {
      const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!
      set.call(input, value)
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => { (q(container, 'loop-link-cards-form') as HTMLFormElement).requestSubmit() })
    await wait(0)
  }

  it('posts the card numbers with children and reports what happened', async () => {
    serve(detail(), r => (r.method === 'POST' && r.url.endsWith('/loops/12/cards')
      ? json(200, { ok: true, loop_id: 12, linked: [902190], already: [], inherited: [902191], skipped_children: [] })
      : null))
    const { container } = await mount()
    await typeCards(container, '#902190, https://ai.example.com/o/902177')
    const post = requests.find(r => r.method === 'POST' && r.url.endsWith('/loops/12/cards'))
    expect(post?.body).toEqual({ card_ids: [902190, 902177], include_children: true })
    expect(text(q(container, 'loop-link-cards-form'))).toContain('Linked 1 card; 1 child card came along.')
  })

  it('a card in another loop can be moved here on purpose', async () => {
    serve(detail(), r => {
      if (r.method === 'POST' && r.url.endsWith('/loops/12/cards')) {
        return r.body?.move
          ? json(200, { ok: true, loop_id: 12, linked: [5], already: [], inherited: [], skipped_children: [] })
          : json(409, { error: 'Card #5 is already in loop L-3', code: 'card_in_other_loop', card_id: 5, loop_id: 3 })
      }
      return null
    })
    const { container } = await mount()
    await typeCards(container, '5')
    expect(text(q(container, 'loop-link-cards-form'))).toContain('Card #5 is already in loop L-3')
    await click(q(container, 'loop-link-cards-move'))
    await wait(0)
    const posts = requests.filter(r => r.method === 'POST' && r.url.endsWith('/loops/12/cards'))
    expect(posts.at(-1)?.body).toEqual({ card_ids: [5], include_children: true, move: true })
  })

  it('refuses text that is not a card number without calling the server', async () => {
    serve(detail())
    const { container } = await mount()
    await typeCards(container, 'banana')
    expect(text(q(container, 'loop-link-cards-form'))).toContain('Not a card number: banana')
    expect(requests.some(r => r.method === 'POST')).toBe(false)
  })

  it('a viewer without write rights gets no Link cards or Hand off', async () => {
    serve(detail({ viewer: { can_close: false, can_edit: false } }))
    const { container } = await mount()
    expect(q(container, 'loop-link-cards-open')).toBeNull()
    expect(q(container, 'loop-handoff-open')).toBeNull()
    expect(q(container, 'loop-drop-open')).toBeNull()
  })
})

describe('Unstick (obj 902669)', () => {
  const stuck = (over: Partial<LoopDetail> = {}) => detail({
    display_status: 'stuck', status_label: 'Stuck', health: 'stuck', stuck_reason: 'no card is open and operation-kit-dev has done nothing on it for 67 hours',
    can_unstick: true, unstick_stage: null, needs_person_reason: null, ...over,
  })

  it('a loop that is not stuck has no Unstick button', async () => {
    serve(detail())
    const { container } = await mount()
    expect(q(container, 'loop-unstick')).toBeNull()
    expect(q(container, 'loop-needs-person')).toBeNull()
  })

  it('a Stuck loop shows Unstick beside the reason; pressing it posts to /unstick, reloads and tells the Feed', async () => {
    let pressed = false
    const after = stuck({
      unstick_stage: 'owner',
      timeline: { events: [{ id: 9, loop_id: 12, at: '2026-12-08T10:00:00Z', actor_type: 'person', actor: '1', kind: 'unstick_wake', body: 'Woken to unstick: operation-kit-dev was asked to get this loop moving (Unstick was pressed).', meta: { bot: 'operation-kit-dev', trigger: 'button' } }], next_before: null },
    })
    serve(stuck(), r => {
      if (r.method === 'POST' && r.url.endsWith('/loops/12/unstick')) {
        pressed = true
        return json(200, { ok: true, unstick: { stage: 'owner', bot: 'operation-kit-dev', reason: null, woken: true, message: 'operation-kit-dev was woken to unstick it.' }, loop: after })
      }
      if (pressed && r.method === 'GET' && /\/loops\/12$/.test(r.url)) return json(200, after)
      return null
    })
    const { LOOPS_CHANGED_EVENT } = await import('../loops/loops-api')
    let fired = 0
    const onChange = () => { fired += 1 }
    window.addEventListener(LOOPS_CHANGED_EVENT, onChange)
    try {
      const { container } = await mount()
      expect(text(q(container, 'loop-stuck-reason'))).toContain('Stuck: no card is open')
      const button = q(container, 'loop-unstick') as HTMLButtonElement
      expect(text(button)).toBe('Unstick')
      expect(q(container, 'loop-unstick-waking')).toBeNull()
      await click(button)
      await wait(0)
      await wait(0)
      const post = requests.find(r => r.method === 'POST' && r.url.endsWith('/loops/12/unstick'))
      expect(post).toBeTruthy()
      expect(fired).toBe(1)
      // The page now says the bot was woken, and the timeline records who pressed.
      expect(text(q(container, 'loop-unstick-waking'))).toContain('Operation Kit Dev was woken to unstick this loop')
      const item = container.querySelector('[data-testid="loop-timeline-item"][data-kind="unstick_wake"]')
      expect(text(item)).toContain('Pressed Unstick: operation-kit-dev woken to unstick')
      expect(text(item)).toContain('(Unstick was pressed)')
    } finally {
      window.removeEventListener(LOOPS_CHANGED_EVENT, onChange)
    }
  })

  it('a loop no bot could take reads Needs you with the reason, and offers to try again', async () => {
    serve(stuck({
      display_status: 'needs_you', status_label: 'Needs you', unstick_stage: 'person',
      needs_person_reason: 'no bot could take this loop: its owner bot operation-kit could not be woken (operation-kit has card wakes switched off), and there is no fallback bot for the operationkit workspace.',
    }))
    const { container } = await mount()
    const note = q(container, 'loop-needs-person')!
    expect(text(note)).toContain('This loop needs you.')
    expect(text(note)).toContain('operation-kit has card wakes switched off')
    expect(text(note.querySelector('[data-testid="loop-unstick"]'))).toBe('Try Unstick again')
    expect(container.querySelectorAll('[data-testid="loop-unstick"]')).toHaveLength(1)
  })

  it('a viewer who may not act on the loop sees the reason but no button', async () => {
    serve(stuck({ viewer: { can_close: false, can_edit: false } }))
    const { container } = await mount()
    expect(q(container, 'loop-stuck-reason')).toBeTruthy()
    expect(q(container, 'loop-unstick')).toBeNull()
  })
})
