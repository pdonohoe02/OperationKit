import { describe, it, expect } from 'vitest'
import { FEED_CHIP, botsHandlingText, cardsText, feedMeta, lastActionText, pinnedAsk, pinnedSummary, unstickNote } from './feed-view'
import { appendPage } from './feed-api'

/* obj 902316 — the Feed's pure view rules and the page-append rule. */

const base = {
  id: 1, ref: 'L-1', url: '', workspace: 'ops', title: 't', goal: 'g', state: 'open' as const, display_status: 'working' as const,
  status_label: 'Working', health: 'ok' as const, stuck_reason: null, owner_bot: 'dev', helpers: [], requested_by: null,
  origin_kind: 'chat' as const, card_counts: { needs_you: 0, bots_handling: 0, working: 2, queued: 0, review: 0, done: 0, cancelled: 0, total: 2 },
  open_decisions: 0, latest_update: null, last_activity_at: '2026-12-05T11:50:00Z', last_bot_activity_at: null,
  created_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-05T11:50:00Z', completed_at: null, closed_at: null, group: 'active' as const,
}

describe('feed view rules', () => {
  it('Needs you is orange, Ready for review is violet, closed is calm', () => {
    expect(FEED_CHIP.needs_you).toEqual({ tone: 'needs', label: 'Needs you' })
    expect(FEED_CHIP.review).toEqual({ tone: 'review', label: 'Ready for review' })
    expect(FEED_CHIP.working.tone).toBe('working')
    expect(FEED_CHIP.closed.label).toBe('Closed')
  })

  it('cards and last action read as plain words', () => {
    expect(cardsText(0)).toBe('No cards yet')
    expect(cardsText(1)).toBe('1 card')
    expect(cardsText(3)).toBe('3 cards')
    expect(lastActionText({ ...base, display_status: 'review' })).toBe('marked it complete')
    expect(lastActionText({ ...base, display_status: 'needs_you' })).toBe('waiting on you')
    expect(lastActionText({ ...base, latest_update: { id: 1, at: '', actor_type: 'bot', actor: 'dev', kind: 'update', body: '\n  Opened PR #998\nmore' } })).toBe('last: Opened PR #998')
    expect(lastActionText(base)).toBeNull()
  })

  it('the meta line is bot · cards · last action · time', () => {
    const now = Date.parse('2026-12-05T12:00:00Z')
    expect(feedMeta(base, 'Example CTO', now)).toEqual(['Example CTO', '2 cards', '10m ago'])
  })

  it('a pinned loop names its ask, or says it is on a card you cannot open', () => {
    expect(pinnedAsk({ decision: { id: 1, question: 'Ship it?', created_at: null }, open_decisions: 1 })).toBe('Ship it?')
    expect(pinnedAsk({ decision: null, open_decisions: 1 })).toBe('A decision is waiting on a card you cannot open')
    expect(pinnedAsk({ decision: null, open_decisions: 2 })).toBe('2 decisions are waiting on cards you cannot open')
    expect(pinnedSummary(1)).toBe('1 loop needs a decision')
  })

  it('a page is appended without any loop already shown (pinned or an earlier page)', () => {
    const a = { id: 1 }, b = { id: 2 }, c = { id: 3 }, d = { id: 4 }
    expect(appendPage([a, b], [b, c, c, d], [{ id: 4 }])).toEqual([a, b, c])
    const shown = [a]
    expect(appendPage(shown, [a])).toBe(shown)
  })
})

describe('obj 902432: bots handling is visible on the Feed row, never an ask', () => {
  it('names the cards the bots are handling and leaves the chip alone', () => {
    const row = { ...base, card_counts: { ...base.card_counts, bots_handling: 1, total: 3 } }
    expect(botsHandlingText(row.card_counts)).toBe('1 card bots handling')
    expect(botsHandlingText({ bots_handling: 2 })).toBe('2 cards bots handling')
    expect(botsHandlingText(base.card_counts)).toBeNull()
    expect(feedMeta(row, 'Dev', Date.parse('2026-12-05T12:00:00Z'))).toContain('1 card bots handling')
    expect(FEED_CHIP[row.display_status].label).toBe('Working')
  })
})

describe('unstick on a feed row (obj 902669)', () => {
  const stuck = { ...base, display_status: 'stuck' as const, health: 'stuck' as const, stuck_reason: 'no update for 67 hours', can_unstick: true }
  it('says why a row can be unstuck, and nothing for a row that cannot', () => {
    expect(unstickNote(base, 'Dev')).toBeNull()
    expect(unstickNote({ ...stuck, can_unstick: false }, 'Dev')).toBeNull()
    expect(unstickNote(stuck, 'Dev')).toBe('Stuck: no update for 67 hours.')
    expect(unstickNote({ ...stuck, unstick_stage: 'owner' }, 'Dev')).toBe('Stuck: no update for 67 hours. Dev was woken to unstick it.')
    expect(unstickNote({ ...stuck, display_status: 'needs_you', unstick_stage: 'person', needs_person_reason: 'no bot could take it.' }, 'Dev')).toBe('Needs you: no bot could take it.')
    expect(lastActionText({ ...stuck, display_status: 'needs_you', needs_person_reason: 'x' })).toBe('the bots could not unstick it')
  })
})

describe('outsideDecisionsText (obj 902670)', () => {
  it('no line at zero, singular and plural otherwise', async () => {
    const { outsideDecisionsText } = await import('./feed-view')
    expect(outsideDecisionsText(0)).toBeNull()
    expect(outsideDecisionsText(-1)).toBeNull()
    expect(outsideDecisionsText(1)).toBe('1 decision is not on an open loop')
    expect(outsideDecisionsText(7)).toBe('7 decisions are not on an open loop')
  })
})

describe('rowDecisionsText (obj 902670)', () => {
  it('says how many decisions a pinned loop holds only when there is more than the one shown', async () => {
    const { rowDecisionsText } = await import('./feed-view')
    expect(rowDecisionsText(0)).toBeNull()
    expect(rowDecisionsText(1)).toBeNull()
    expect(rowDecisionsText(3)).toBe('3 decisions')
  })
})
