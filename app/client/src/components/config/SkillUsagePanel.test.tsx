// @vitest-environment jsdom
//
// Skill usage view (obj 902574): per-skill 7/30-day loads, bots, last used and
// the ignored flags; the weekly ignored list (a list only, no delete or
// disable control anywhere); the comparison always labelled correlation, not
// proof. Fake data only.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { flushSync } from 'react-dom'
import { createRoot, type Root } from 'react-dom/client'
import {
  SkillUsagePanel, usageStatus, formatHours, formatUsd,
  type SkillUsageReport, type IgnoredSkillsList, type SkillComparison, type SkillUsageRow,
} from './SkillUsagePanel'
import { resolveSkillView, SKILL_VIEWS, TABS } from '../agents/AgentsHub'

async function flush() {
  for (let i = 0; i < 6; i++) {
    await Promise.resolve()
    await new Promise(r => setTimeout(r, 0))
    flushSync(() => {})
  }
}

const row = (over: Partial<SkillUsageRow>): SkillUsageRow => ({
  skill: 's', description: '', in_inventory: true, uses_7d: 0, uses_30d: 0, uses_total: 0, cards_30d: 0,
  bots: [], last_used: null, last_used_basis: null, never_used: false, unused_30d: false, ...over,
})

const REPORT: SkillUsageReport = {
  generated_at: '2026-12-07T15:00:00.000Z',
  workspace: null,
  sources: { read: 3, backfill: 1 },
  totals: { skills: 3, used_30d: 1, never_used: 1, unused_30d: 1 },
  skills: [
    row({ skill: 'handoff', uses_7d: 2, uses_30d: 3, uses_total: 3, bots: [{ bot: 'cto', uses_30d: 2, uses_total: 2 }, { bot: 'research', uses_30d: 1, uses_total: 1 }], last_used: '2026-12-05T10:00:00.000Z', last_used_basis: 'exact' }),
    row({ skill: 'quiet', uses_total: 1, last_used: '2026-10-20T10:00:00.000Z', last_used_basis: 'session_end', unused_30d: true, bots: [{ bot: 'cto', uses_30d: 0, uses_total: 1 }] }),
    row({ skill: 'never-touched', never_used: true }),
  ],
}
const IGNORED: IgnoredSkillsList = {
  week_of: '2026-12-07',
  note: 'This is a list only. Nothing is deleted, moved or switched off automatically; the skill owner decides what to do with each one.',
  never_used: [{ skill: 'never-touched', description: '', reason: 'never_used', last_used: null, last_used_basis: null, bots: [] }],
  unused_30d: [{ skill: 'quiet', description: '', reason: 'unused_30d', last_used: '2026-10-20T10:00:00.000Z', last_used_basis: 'session_end', bots: ['cto'] }],
  markdown: '# Ignored skills — week of 2026-12-07\n',
}
const COMPARISON: SkillComparison = {
  window_days: 90, min_cards: 5,
  label: 'Correlation, not proof. Cards that used a skill can differ from the others in size, difficulty or who filed them, so a gap here does not show the skill caused it.',
  similar_rule: 'Similar cards = cards in the same workspace AND of the same card type (task, bug, feature, …) that ran in the same window but never loaded this skill.',
  measures: {},
  skills: [{
    skill: 'handoff', enough_data: false,
    with_skill: { cards: 3, reviewed: 3, merged: 2, median_hours_to_review: 2, median_hours_to_merge: 5, median_cost_usd: 2 },
    similar_without: { cards: 6, reviewed: 6, merged: 6, median_hours_to_review: 6, median_hours_to_merge: 60, median_cost_usd: 4.5 },
  }],
}

const { apiMock } = vi.hoisted(() => ({ apiMock: { get: vi.fn() } }))
vi.mock('../../lib/api', () => ({ api: apiMock, ApiError: class extends Error {} }))

let host: HTMLDivElement
let root: Root
beforeEach(() => {
  apiMock.get.mockImplementation((url: string) => Promise.resolve(
    url.startsWith('/admin/skill-usage/ignored') ? IGNORED : url.startsWith('/admin/skill-usage/comparison') ? COMPARISON : REPORT,
  ))
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})
afterEach(() => { root.unmount(); host.remove(); apiMock.get.mockReset() })

describe('SkillUsagePanel', () => {
  it('shows 7 / 30-day uses, bots, last used and the ignored flags', async () => {
    flushSync(() => root.render(<SkillUsagePanel />))
    await flush()
    const text = host.textContent ?? ''
    expect(text).toContain('handoff')
    expect(text).toContain('cto, research')
    expect(text).toContain('2026-12-05')
    expect(text).toContain('Never used')
    expect(text).toContain('Not used in 30 days')
    expect(text).toContain('In use')
    // The older, session-end-only time is marked and explained.
    expect(text).toContain('2026-10-20 *')
    expect(text).toMatch(/only keep the end of the\s+session/)
    expect(apiMock.get).toHaveBeenCalledWith('/admin/skill-usage')
  })

  it('shows the weekly ignored list with its note and a copy button, and NO delete or disable control', async () => {
    flushSync(() => root.render(<SkillUsagePanel />))
    await flush()
    const text = host.textContent ?? ''
    expect(text).toContain('Ignored skills, week of 2026-12-07')
    expect(text).toContain('Nothing is deleted')
    expect(text).toContain('quiet — last used 2026-10-20 by cto')
    const buttons = [...host.querySelectorAll('button')].map(b => (b.textContent ?? '') + ' ' + (b.getAttribute('aria-label') ?? ''))
    expect(buttons.some(b => /copy/i.test(b))).toBe(true)
    expect(buttons.some(b => /delete|remove|disable|archive|switch off|turn off/i.test(b))).toBe(false)
  })

  it('labels the comparison as correlation, not proof, with what "similar" means', async () => {
    flushSync(() => root.render(<SkillUsagePanel />))
    await flush()
    const label = host.querySelector('[data-testid="skill-comparison-label"]')
    expect(label?.textContent).toContain('Correlation, not proof')
    expect(label?.textContent).toContain('same workspace AND of the same card type')
    const text = host.textContent ?? ''
    expect(text).toContain('2 h vs 6 h')
    expect(text).toContain('5 h vs 2.5 d')
    expect(text).toContain('$2.00 vs $4.50')
    expect(text).toContain('Few cards')
  })

  it('can narrow to the current workspace', async () => {
    flushSync(() => root.render(<SkillUsagePanel workspace="operationkit" />))
    await flush()
    const radio = [...host.querySelectorAll('[role="radio"]')].find(b => b.textContent === 'operationkit') as HTMLElement
    expect(radio).toBeTruthy()
    radio.click()
    await flush()
    expect(apiMock.get).toHaveBeenCalledWith('/admin/skill-usage?workspace=operationkit')
  })

  it('shows a plain error when the server refuses', async () => {
    apiMock.get.mockImplementation(() => Promise.reject(new Error('Forbidden')))
    flushSync(() => root.render(<SkillUsagePanel />))
    await flush()
    expect(host.textContent).toContain('Skill usage did not load')
  })
})

describe('helpers', () => {
  it('a skill whose file is gone is never shown as ignored', () => {
    expect(usageStatus(row({ in_inventory: false, never_used: true })).label).toBe('File gone')
    expect(usageStatus(row({ never_used: true })).label).toBe('Never used')
    expect(usageStatus(row({ unused_30d: true })).label).toBe('Not used in 30 days')
  })
  it('formats hours and dollars', () => {
    expect(formatHours(null)).toBe('—')
    expect(formatHours(3.5)).toBe('3.5 h')
    expect(formatHours(72)).toBe('3 d')
    expect(formatUsd(1.234)).toBe('$1.23')
  })
})

describe('Agent setup: Usage sits inside Skills (advanced)', () => {
  it('opens with ?tab=graph&view=usage and adds no new tab', () => {
    expect(resolveSkillView(new URLSearchParams('tab=graph&view=usage'))).toBe('usage')
    expect(resolveSkillView(new URLSearchParams('tab=graph'))).toBe('graph')
    expect(SKILL_VIEWS.map(v => v.key)).toEqual(['graph', 'usage'])
    expect(TABS[TABS.length - 1].key).toBe('graph')
  })
})
