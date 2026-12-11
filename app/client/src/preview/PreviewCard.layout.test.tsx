// @vitest-environment jsdom
/**
 * obj 902553 — Operator (Dec 7): board cards were inconsistent, each showed a
 * different mix, and the boxed "Operation Kit Dev" owner chip wrapped across two
 * lines. Every lane now renders ONE card with ONE structure:
 *
 *   title (3-line clamp) · meta row (pill, #id, owner as plain text) ·
 *   footer row (PR … sub-card count … time) · the lane's actions only
 *
 * This renders every status variant the board can show and asserts each one has
 * exactly that structure, so the lanes cannot drift apart again.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { flushSync } from 'react-dom'
import { createRoot, type Root } from 'react-dom/client'
import type { Objective } from '@operationkit/shared'

vi.mock('../lib/api', () => ({
  api: { get: vi.fn(() => Promise.resolve([])), post: vi.fn(), patch: vi.fn(), del: vi.fn() },
}))

import { PreviewCard, BOARD_CARD_ROWS } from './PreviewCard'
import { boardLaneOf, type BoardLane } from '../lib/boardColumns'

const PR = 'https://github.com/example/app/pull/1088'

function card(status: Objective['status'], extra: Record<string, unknown> = {}): Objective {
  return {
    id: 901745, title: 'Read-only visual map of workflows, styled like the workflow canvas (PR only)', status,
    session_id: null, workspace: 'operationkit', project: 'operationkit', project_name: null,
    parent_id: null, has_blockers: 0, assigned_usernames: [], created_by_username: 'admin',
    owner_bot: 'Operation Kit Dev', bot_owner: 'Operation Kit Dev', bot_owner_name: 'Operation Kit Dev',
    pr_url: PR, pr_number: 1088, updated_at: new Date(Date.now() - 12 * 60_000).toISOString(),
    created_at: '2026-12-07 08:00:00', ...extra,
  } as unknown as Objective
}

const sub = (status: Objective['status']) => ({ ...card(status), id: 1, parent_id: 901745, title: 'worker: sub-task' }) as Objective

/** Every variant a board lane can hold, with the moves the card must show. */
const VARIANTS: { name: string; o: Objective; lane: BoardLane | null; actions: string[] }[] = [
  { name: 'planning', o: card('planning'), lane: 'planning', actions: [] },
  { name: 'queued', o: card('queue'), lane: 'planning', actions: [] },
  { name: 'working (live)', o: card('working', { session_id: 'sess-1' }), lane: 'working', actions: [] },
  { name: 'AI review', o: card('ai_review'), lane: 'working', actions: [] },
  { name: 'review with an agent on it', o: card('review', { session_id: 'sess-2' }), lane: 'working', actions: [] },
  { name: 'needs you (failed review)', o: card('review', { ai_review_verdict: 'fail', owner_bot: null, bot_owner: null, bot_owner_name: null, assigned_usernames: ['admin'] }), lane: 'needs', actions: ['Send back', 'Mark done'] },
  { name: 'needs you (open decision)', o: card('review', { ai_review_verdict: 'pass', has_open_decision: true }), lane: 'needs', actions: ['Send back', 'Mark done'] },
  { name: 'needs you (blocker)', o: card('review', { has_blockers: 1, assigned_usernames: ['admin'] }), lane: 'needs', actions: ['Send back', 'Mark done'] },
  { name: 'ready for review', o: card('review', { ai_review_verdict: 'pass' }), lane: 'ready', actions: ['Send back', 'Mark done'] },
  { name: 'done', o: card('done', { pr_url: null, pr_number: null }), lane: 'done', actions: ['Reopen'] },
]

describe('one board card layout for every lane (obj 902553)', () => {
  let container: HTMLElement
  let root: Root
  beforeEach(() => {
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })
  afterEach(() => {
    flushSync(() => root.unmount())
    container.remove()
  })

  const renderCard = (o: Objective, lane?: BoardLane | null, children?: Objective[]) => {
    flushSync(() => root.render(
      <PreviewCard objective={o} lane={lane} children={children} onOpen={() => {}} onChangeStatus={() => {}} />,
    ))
    return container.querySelector('[data-testid="board-card"]')!
  }

  /** The card's structure as a comparable shape: its rows, in order, and what each row holds. */
  const shapeOf = (article: Element) => {
    const body = article.firstElementChild!
    const rows = Array.from(body.children).map(el => el.getAttribute('data-testid'))
    const meta = article.querySelector('[data-testid="card-row-meta"]')!
    return {
      rows: rows.filter(r => r !== 'card-actions'),
      meta: [
        !!meta.querySelector('[data-tone]'),
        !!meta.querySelector('[data-testid="card-number"]'),
        !!meta.querySelector('[data-testid="owner-tag"]'),
      ],
      footerTime: !!article.querySelector('[data-testid="card-row-footer"] [data-testid="card-updated"]'),
    }
  }

  it.each(VARIANTS)('$name: same rows, same meta row, lane actions only', ({ o, lane, actions }) => {
    expect(boardLaneOf(o)).toBe(lane)
    const article = renderCard(o, lane)
    expect(shapeOf(article)).toEqual({ rows: [...BOARD_CARD_ROWS], meta: [true, true, true], footerTime: true })

    // Title clamps to three lines.
    expect(article.querySelector('[data-testid="card-title"] .line-clamp-3')?.textContent).toBe(o.title)

    // Owner: plain text with an icon, no boxed chip, same for bots and people.
    const owner = article.querySelector('[data-testid="owner-tag"]')!
    expect(owner.querySelector('svg')).not.toBeNull()
    expect(owner.querySelector('span.truncate')).not.toBeNull()
    expect(owner.className).not.toMatch(/\bborder\b|\brounded/)
    expect(owner.querySelector('[class*="border"]')).toBeNull()

    // Nothing else on the face: no repo/project line, no live badge, no sub-card list, no edit pencil.
    expect(article.textContent).not.toContain('operationkit')
    expect(article.textContent).not.toMatch(/\blive\b(?!\))/)
    expect(article.querySelector('.cc-ws-workers')).toBeNull()
    expect(article.querySelector('[aria-label="Edit card"]')).toBeNull()

    // Actions: only the lane's, always in the same row, same size.
    const row = article.querySelector('[data-testid="card-actions"]')
    const labels = Array.from(row?.querySelectorAll('button') ?? []).map(b => b.textContent)
    expect(labels).toEqual(actions)
    if (row) {
      expect(row.parentElement!.lastElementChild).toBe(row)
      const sizes = new Set(Array.from(row.querySelectorAll('button')).map(b => b.className.match(/\bh-\S+/)?.[0]))
      expect(sizes.size).toBe(1)
    }
  })

  it('every variant renders the identical structure', () => {
    const shapes = VARIANTS.map(v => JSON.stringify(shapeOf(renderCard(v.o, v.lane))))
    expect(new Set(shapes).size).toBe(1)
  })

  it('bot and person owners get the same plain treatment', () => {
    const botCard = renderCard(card('working', { session_id: 's' }), 'working')
    const botOwner = botCard.querySelector('[data-testid="owner-tag"]')!
    expect(botOwner.getAttribute('data-owner-kind')).toBe('bot')
    expect(botOwner.textContent).toContain('Operation Kit Dev')
    const botClass = botOwner.className

    const personCard = renderCard(card('review', { has_blockers: 1, assigned_usernames: ['admin'], owner_bot: null, bot_owner: null, bot_owner_name: null }), 'needs')
    const personOwner = personCard.querySelector('[data-testid="owner-tag"]')!
    expect(personOwner.getAttribute('data-owner-kind')).toBe('human')
    expect(personOwner.className).toBe(botClass)
  })

  it('a live session is folded into the status pill, not a separate badge', () => {
    const article = renderCard(card('working', { session_id: 'sess-1' }), 'working')
    expect(article.getAttribute('data-live')).toBe('1')
    const pill = article.querySelector('[data-testid="card-row-meta"] [data-tone]')!
    expect(pill.querySelector('[data-testid="card-live"]')).not.toBeNull()
    expect(article.querySelectorAll('[data-testid="card-live"]')).toHaveLength(1)
  })

  it('sub-cards show as a small count, never a list', () => {
    const article = renderCard(card('working'), 'working', [sub('done'), sub('working'), sub('working')])
    const count = article.querySelector('[data-testid="card-subcards"]')!
    expect(count.textContent).toBe('3 sub-cards')
    expect(count.getAttribute('title')).toMatch(/1 of 3 sub-cards done/)
    expect(article.textContent).not.toContain('sub-task')
    expect(renderCard(card('working'), 'working', [sub('done')]).querySelector('[data-testid="card-subcards"]')!.textContent).toBe('1 sub-card')
  })

  it('footer: PR on the left, time on the right', () => {
    const article = renderCard(card('review', { ai_review_verdict: 'pass' }), 'ready')
    const footer = article.querySelector('[data-testid="card-row-footer"]')!
    const pr = footer.querySelector('a[data-testid="card-pr"]')!
    expect(pr.getAttribute('href')).toBe(PR)
    expect(pr.textContent).toBe('#1088')
    expect(footer.lastElementChild!.getAttribute('data-testid')).toBe('card-updated')
    expect(footer.lastElementChild!.textContent).toBe('12m')
  })

  it('the actions call back with the right move', () => {
    const moves: string[] = []
    flushSync(() => root.render(
      <PreviewCard objective={card('review', { ai_review_verdict: 'pass' })} lane="ready" onOpen={() => {}} onChangeStatus={(_, s) => moves.push(s)} />,
    ))
    for (const b of Array.from(container.querySelectorAll('[data-testid="card-actions"] button'))) (b as HTMLButtonElement).click()
    expect(moves).toEqual(['working', 'done'])
  })
})
