// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest'
import { act } from 'react'
import type { Objective } from '@operationkit/shared'
import { cleanup, click, render } from '../test/render'

/* obj 902312 — the Calm card drawer (Figma 36:3175). Opened from a board card:
   status chip, title, "owner · #id · opened …", the goal, the summary, a
   "Part of this loop" section with Operator's one sentence (linking to the loop),
   an Activity timeline built from data the server already has (events, the
   card's decisions, its sub-cards) and the moves Send back / Mark done, plus
   "Open full card" for the full viewer. */

const card = {
  id: 902197, title: 'Bots do routine PR chores themselves', status: 'review', workspace: 'operationkit',
  session_id: null, parent_id: null, ai_review_verdict: 'pass', has_blockers: 0,
  bot_owner: 'operation-kit', bot_owner_name: 'Operation Kit', assigned_usernames: [],
  pr_url: 'https://github.com/acme/app/pull/998', pr_number: 998,
  created_at: '2026-12-03T09:00:00Z', updated_at: '2026-12-05T09:14:00Z',
} as unknown as Objective
const detail = {
  ...card,
  completion_goal: 'Update the branch, wait for checks and merge routine PRs so nobody has to click.',
  last_session_summary: 'Added the routine-merge step and opened PR #998.',
}
const sub = {
  id: 902201, title: 'worker: Update-branch step', status: 'done', workspace: 'operationkit', parent_id: 902197,
  session_id: null, created_at: '2026-12-04T10:00:00Z', updated_at: '2026-12-04T16:10:00Z',
} as unknown as Objective

let loop: { id: number; title: string } | null = { id: 12, title: 'PR chores, end to end' }
const apiGet = vi.fn((url: string): Promise<unknown> => {
  if (url === '/objectives/902197') return Promise.resolve(detail)
  if (url.startsWith('/objectives/902197/progress')) {
    return Promise.resolve({ events: [{ id: 5, label: 'Opened PR #998', note: null, created_at: '2026-12-05T09:10:00Z' }] })
  }
  if (url.startsWith('/decisions?objective_id=902197')) {
    return Promise.resolve({
      decisions: [{
        id: 3, state: 'decided', chosen: 'A', decided_at: '2026-12-05T08:52:00Z', created_at: '2026-12-05T08:50:00Z',
        briefing: { question: 'Merge without a deploy?', options: [{ key: 'A', label: 'Merge, deploy later' }, { key: 'B', label: 'Wait' }] },
      }],
    })
  }
  return Promise.resolve({})
})
vi.mock('../lib/api', () => ({ api: { get: (url: string) => apiGet(url), post: () => Promise.resolve({}) } }))
vi.mock('../components/loop-page/cardLoops', () => ({
  useCardLoop: () => (loop ? { ...loop, ref: 'L-12', state: 'open', display_status: 'working', status_label: 'Working' } : null),
}))
const navigate = vi.fn()
vi.mock('../context/nav', () => ({ useNavigate: () => navigate }))

const { BoardCardDrawer, buildCardTimeline, needsYouReasonText, timelineTime } = await import('./BoardCardDrawer')
const { LOOP_EXPLAINER } = await import('../components/ui')

const settle = () => act(async () => { await new Promise(r => setTimeout(r, 0)) })
const drawer = () => document.querySelector<HTMLElement>('[data-testid="card-drawer"]')!
const buttonByText = (t: string) => Array.from(document.querySelectorAll('button')).find(b => b.textContent?.trim() === t) ?? null

afterEach(async () => {
  await cleanup()
  loop = { id: 12, title: 'PR chores, end to end' }
  navigate.mockReset()
})

async function open(props: Partial<Parameters<typeof BoardCardDrawer>[0]> = {}) {
  const handlers = { onClose: vi.fn(), onChangeStatus: vi.fn(), onOpenFull: vi.fn(), onEdit: vi.fn(), onOpenCard: vi.fn() }
  await render(<BoardCardDrawer objective={card} subCards={[sub]} {...handlers} {...props} />)
  await settle()
  return handlers
}

describe('BoardCardDrawer (obj 902312)', () => {
  it('shows status, title, owner meta, goal and summary', async () => {
    await open()
    const d = drawer()
    expect(d.querySelector('h2')?.textContent).toBe(card.title)
    const chip = d.querySelector('[data-tone]')!
    expect(chip.getAttribute('data-tone')).toBe('review')
    expect(chip.textContent).toBe('Ready for review')
    expect(d.textContent).toContain('Operation Kit · #902197 · opened')
    expect(d.querySelector('[data-testid="drawer-goal"]')?.textContent).toBe(detail.completion_goal)
    expect(d.querySelector('[data-testid="drawer-summary"]')?.textContent).toBe(detail.last_session_summary)
  })

  it('has a "Part of this loop" section with the one sentence, linking to the loop', async () => {
    await open()
    const section = drawer().querySelector<HTMLElement>('[data-testid="part-of-this-loop"]')!
    expect(section.textContent).toContain('Part of this loop')
    expect(section.textContent).toContain('PR chores, end to end')
    expect(section.textContent).toContain(LOOP_EXPLAINER)
    expect(LOOP_EXPLAINER).toBe('A loop is one goal a bot owns from start to finish. This card is one step of it.')
    const link = section.querySelector('a')!
    expect(link.getAttribute('href')).toBe('/loops/12')
    await click(link)
    expect(navigate).toHaveBeenCalledWith('/loops/12')
  })

  it('leaves the loop section out when the card is in no loop (or loops are off)', async () => {
    loop = null
    await open()
    expect(drawer().querySelector('[data-testid="part-of-this-loop"]')).toBeNull()
  })

  it('timeline: event, decision and card rows, newest first', async () => {
    await open()
    const rows = Array.from(drawer().querySelectorAll('ol[aria-label="Activity"] > li'))
    const kinds = rows.map(r => r.getAttribute('data-kind'))
    expect(kinds).toContain('event')
    expect(kinds).toContain('decision')
    expect(kinds).toContain('card')
    const text = rows.map(r => r.textContent ?? '')
    expect(text[0]).toContain('Last change · now in Ready for review')
    expect(text.some(t => t.includes('Opened PR #998'))).toBe(true)
    expect(text.some(t => t.includes('Asked: Merge without a deploy?'))).toBe(true)
    expect(text.some(t => t.includes('Decided: Merge, deploy later'))).toBe(true)
    expect(text.some(t => t.includes('Update-branch step · Done') && t.includes('Card #902201'))).toBe(true)
  })

  it('Send back and Mark done move the card; Mark done is the accent button', async () => {
    const h = await open()
    const done = buttonByText('Mark done')!
    const back = buttonByText('Send back')!
    expect(done).toBeTruthy()
    expect(back).toBeTruthy()
    // The primary move is the last footer button (far right), Send back before it.
    const footer = Array.from(drawer().querySelectorAll('footer button')).map(b => b.textContent?.trim())
    expect(footer.slice(-2)).toEqual(['Send back', 'Mark done'])
    await click(back)
    expect(h.onChangeStatus).toHaveBeenCalledWith(902197, 'working')
    await click(done)
    expect(h.onChangeStatus).toHaveBeenCalledWith(902197, 'done')
  })

  it('"Open full card" hands the card to the full viewer; Close closes', async () => {
    const h = await open()
    await click(document.querySelector('[data-testid="drawer-open-full"]'))
    expect(h.onOpenFull).toHaveBeenCalledTimes(1)
    await click(buttonByText('Close'))
    expect(h.onClose).toHaveBeenCalled()
  })

  it('a decision row opens THAT decision in Needs you, not just the list (obj 902470)', async () => {
    await open()
    const row = Array.from(drawer().querySelectorAll('ol[aria-label="Activity"] > li')).find(r => r.textContent?.includes('Asked: Merge without a deploy?'))!
    await click(row.querySelector('button'))
    expect(navigate).toHaveBeenCalledWith('/needs-you?decision=3')
  })

  it('a refused move shows the error in the drawer instead of an unhandled rejection (obj 902470)', async () => {
    const onChangeStatus = vi.fn(() => Promise.reject(new Error('Card is locked by a running review')))
    await open({ onChangeStatus })
    await click(buttonByText('Mark done'))
    await settle()
    expect(onChangeStatus).toHaveBeenCalledWith(902197, 'done')
    const err = drawer().querySelector('[data-testid="drawer-move-error"]')
    expect(err?.getAttribute('role')).toBe('alert')
    expect(err?.textContent).toContain('Card is locked by a running review')
    // The buttons are usable again.
    expect(buttonByText('Mark done')?.hasAttribute('disabled')).toBe(false)
  })

  it('a card in the orange lane says why it needs you', async () => {
    await open({ objective: { ...card, bot_owner: null, bot_owner_name: null, ai_review_verdict: 'fail' } as Objective })
    const d = drawer()
    expect(d.querySelector('[data-tone]')?.getAttribute('data-tone')).toBe('needs')
    expect(d.querySelector('[data-testid="drawer-needs-you"]')?.textContent).toContain('The AI review failed')
  })
})

describe('drawer helpers', () => {
  it('timelineTime reads like the design', () => {
    const now = new Date(2026, 11, 5, 12, 0)
    expect(timelineTime(new Date(2026, 11, 5, 9, 14).toISOString(), now)).toMatch(/^Today · 9:14/)
    expect(timelineTime(new Date(2026, 11, 4, 16, 10).toISOString(), now)).toMatch(/^Yesterday · 4:10/)
    expect(timelineTime('not a date', now)).toBe('')
  })

  it('reads SQLite stamps (no zone) as UTC, for the time and the order (obj 902470)', () => {
    const tz = process.env.TZ
    process.env.TZ = 'America/New_York'
    try {
      const now = new Date('2026-12-05T17:00:00Z') // 12:00 in New York
      // "2026-12-05 14:14:00" is 14:14 UTC = 9:14 AM in New York, not 2:14 PM.
      expect(timelineTime('2026-12-05 14:14:00', now)).toMatch(/^Today · 9:14/)
      expect(timelineTime('2026-12-05 14:14:00', now)).toBe(timelineTime('2026-12-05T14:14:00Z', now))
      // 09:00 UTC (SQLite) is older than 10:00Z (ISO), whatever the browser's zone.
      const rows = buildCardTimeline({ ...card, created_at: 'bad', updated_at: undefined } as unknown as Objective, {
        lane: null,
        progress: { events: [
          { id: 1, label: 'sqlite stamp', note: null, created_at: '2026-12-05 09:00:00' },
          { id: 2, label: 'iso stamp', note: null, created_at: '2026-12-05T10:00:00Z' },
        ] },
      })
      expect(rows.map(r => r.text)).toEqual(['iso stamp', 'sqlite stamp'])
    } finally {
      if (tz === undefined) delete process.env.TZ
      else process.env.TZ = tz
    }
  })

  it('needsYouReasonText covers each orange reason', () => {
    const base = { ...card } as Objective
    expect(needsYouReasonText(base)).toEqual([])
    expect(needsYouReasonText({ ...base, has_blockers: true } as Objective)[0]).toContain('blocked')
    expect(needsYouReasonText({ ...base, needs_secret: [{ name: 'ACME_KEY' }] } as unknown as Objective)[0]).toContain('ACME_KEY')
    expect(needsYouReasonText({ ...base, job_disposition: 'needs_review' } as Objective)[0]).toContain('Needs you')
  })

  it('buildCardTimeline caps the rows and drops bad dates', () => {
    const events = Array.from({ length: 20 }, (_, i) => ({ id: i, label: `step ${i}`, note: null, created_at: `2026-12-0${(i % 5) + 1}T10:00:00Z` }))
    const rows = buildCardTimeline({ ...card, created_at: 'bad' } as Objective, { lane: 'ready', progress: { events } })
    expect(rows.length).toBe(12)
    expect(rows.every(r => !Number.isNaN(Date.parse(r.at)))).toBe(true)
  })
})
