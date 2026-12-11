// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter, Routes, Route, useLocation } from 'react-router-dom'
import { resetNeedsYouStoreForTests } from '../decisions/needsYouStore'

/* obj 902222 — a bot's Loops tab (docs/design/LOOPS.md §9.2): a fourth tab
   after Chat / Work / Activity, only while loops are on. Calm redesign 5/9
   (obj 902313, Figma 36:3635): the loops this bot owns (owner_bot=<slug>, the
   server orders those by the bot's own last activity) in three sections, Ready
   to close / Running / Closed, every row with a goal line, then "Helping on".
   The Runs tab stays. */

vi.mock('../../context/AuthContext', () => ({
  useAuth: () => ({ user: { id: 1, username: 'operator', role: 'admin' }, loading: false }),
}))

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = false
Element.prototype.scrollTo = function scrollTo() {}

import { resetLoopsEnabledForTest } from '../loops/loops-api'

async function settle(n = 14) {
  for (let i = 0; i < n; i++) await new Promise(r => setTimeout(r, 0))
}

/** Wait for a rendered outcome instead of a fixed tick count: under CI load a
   navigation (setParams) can commit after a fixed settle() has run out. */
async function until(ok: () => boolean, max = 400) {
  for (let i = 0; i < max && !ok(); i++) await new Promise(r => setTimeout(r, 0))
  expect(ok(), 'rendered').toBe(true)
}

const agent = (slug: string, name: string) => ({
  slug, name, file_name: name, description: `${name} description`, avatar: name.slice(0, 2).toUpperCase(), colour: 'blue',
  knowledge_folders: [], tools: [], model: null, provider: null, version: null, author: 'Test', source: 'file',
  answered_by: { id: 'demo', model: 'scripted' },
})
const agents = [agent('cto', 'CTO'), agent('legal', 'Legal')]
const counts = { needs_you: 0, working: 2, queued: 0, review: 0, done: 5, cancelled: 0, total: 7 }
const row = (id: number, owner: string, p: Record<string, unknown> = {}) => ({
  id, ref: `L-${id}`, url: `https://x/loops/${id}`, workspace: 'ops', title: `Loop ${id}`, goal: `Goal ${id}`, state: 'open',
  display_status: 'working', status_label: 'Working', health: 'ok', stuck_reason: null, owner_bot: owner, helpers: [],
  requested_by: { id: 1, username: 'operator' }, origin_kind: 'chat', card_counts: counts, open_decisions: 0, latest_update: null,
  last_activity_at: '2026-12-04 10:00:00', last_bot_activity_at: '2026-12-03 10:00:00', created_at: '2026-12-01 10:00:00',
  updated_at: '2026-12-04 10:00:00', completed_at: null, closed_at: null, ...p,
})
const SUMMARY = {
  workspace: null, counts: { needs_you: 1, stuck: 0, working: 2, review: 1, closed: 3, dropped: 0 }, needs_person: 2, active: 4, truncated: false,
  // obj 902315: the per-bot split the bot list reads (CTO owns these 4; Legal only closed ones).
  by_owner: { cto: { active: 4, needs_you: 1, review: 1, closed: 1 }, legal: { active: 0, needs_you: 0, review: 0, closed: 2 } },
}

let calls: string[] = []
let loopsOff = false
let root: Root
let host: HTMLDivElement
let location = ''

function LocationProbe() {
  const l = useLocation()
  location = `${l.pathname}${l.search}`
  return null
}

async function mount(path: string, workspace?: string) {
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  const { AgentChatPage } = await import('./AgentChatPage')
  root.render(
    <MemoryRouter initialEntries={[path]}>
      <LocationProbe />
      <Routes>
        <Route path="/chat/:slug" element={<AgentChatPage workspace={workspace} />} />
      </Routes>
    </MemoryRouter>,
  )
  await settle()
}

// obj 902441: Loops and Runs are segments of the Work panel, opened from the header's Work chip.
const tabs = () => [...host.querySelectorAll<HTMLElement>('[data-testid="bot-work-panel"] [role="radio"]')]
const tab = (name: string) => tabs().find(t => (t.textContent ?? '').startsWith(name))
const workChip = () => host.querySelector<HTMLButtonElement>('[data-testid="bot-work-chip"]')!
const params = (u: string) => new URL(`http://x${u}`).searchParams

beforeEach(() => {
  calls = []
  loopsOff = false
  resetLoopsEnabledForTest()
  resetNeedsYouStoreForTests()
  vi.stubGlobal('WebSocket', class { close() {} send() {} readyState = 0 })
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    calls.push(url)
    const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { 'Content-Type': 'application/json' } })
    if (url === '/api/loops/status') return json({ enabled: !loopsOff })
    if (url.startsWith('/api/loops') && loopsOff) return json({ error: 'off', code: 'loops_disabled' }, 403)
    if (url === '/api/agent-chat/agents') return json({ agents, demo: false, providers: { demo: true }, default_provider: null })
    if (url === '/api/agent-chat/sidebar') return json({ sections: [], bots: {}, max_pins: 12, max_sections: 20 })
    // obj 902547: a row's "needs you" is that agent's share of the decisions that need the person.
    if (url === '/api/decisions/queue/count') return json({ count: 1, by_bot: { cto: 1 }, other: 0 })
    if (url.includes('/threads')) return json({ threads: [], max_open: 10 })
    if (url.includes('/messages')) return json({ messages: [], drafts: [], cards: [] })
    // The Work panel's Runs tab (obj 902441).
    if (url.endsWith('/work')) return json({ slug: 'cto', owner_token: 'bot:cto', workspaces: ['ops'], groups: { running: [], review: [], queued: [], done: [] }, counts: { running: 0, review: 0, queued: 0, done: 0, needs_you: 0 }, state: 'idle', line: 'Idle' })
    if (url.startsWith('/api/loops/summary')) return json(SUMMARY)
    if (url.startsWith('/api/loops?')) {
      const p = params(url)
      if (p.get('owner_bot') === 'cto' && p.get('status')?.includes('closed')) {
        return json({ loops: [row(10, 'cto', { title: 'Old SDK upgrade', state: 'closed', display_status: 'closed', status_label: 'Closed', closed_at: '2026-11-20 10:00:00' })], next_before: null })
      }
      if (p.get('owner_bot') === 'cto') {
        return json({ loops: [
          row(22, 'cto', { title: 'Release checklist', state: 'review', display_status: 'review', status_label: 'Complete, waiting for review', completed_at: '2026-12-04 08:12:00' }),
          row(21, 'cto', { title: 'Ship the importer', latest_update: { id: 1, at: '2026-12-03 10:00:00', actor_type: 'bot', actor: 'cto', kind: 'update', body: 'Opened PR #998\nmore' } }),
          row(20, 'cto', { title: 'Vendor pick', goal: '', display_status: 'needs_you', status_label: 'Needs you', open_decisions: 1 }),
        ], next_before: null })
      }
      if (p.get('helper_bot') === 'cto') return json({ loops: [row(30, 'legal', { title: 'Contract review', helpers: ['cto'] })], next_before: null })
      return json({ loops: [], next_before: null })
    }
    return json({})
  }))
})

afterEach(() => {
  root.unmount()
  host.remove()
  vi.unstubAllGlobals()
})

describe("bot page Loops tab (obj 902222)", () => {
  it('is the first tab of the Work panel (Loops · Runs · Activity, obj 902441), counting the bot\'s active loops', async () => {
    await mount('/chat/cto')
    expect(tabs()).toEqual([])
    workChip().click()
    await until(() => location === '/chat/cto?view=loops' && !!tab('Loops'))
    expect(location).toBe('/chat/cto?view=loops')
    expect(tabs().map(t => (t.textContent ?? '').replace(/\d+$/, ''))).toEqual(['Loops', 'Runs', 'Activity'])
    expect(tab('Loops')!.textContent).toBe('Loops4')
    expect(calls).toContain('/api/loops/summary?owner_bot=cto')
  })

  it('is not there while loops are switched off, and ?view=loops opens the Work panel on Runs', async () => {
    loopsOff = true
    await mount('/chat/cto?view=loops')
    expect(tab('Loops')).toBeUndefined()
    expect(tab('Runs')!.getAttribute('aria-checked')).toBe('true')
    expect(workChip().textContent).toBe('Work')
    expect(host.querySelector('[data-testid="bot-loops-tab"]')).toBeNull()
    // No 403 on the bot page while loops are off: only the always-200 status probe goes out.
    expect(calls.filter(u => u.startsWith('/api/loops')).every(u => u === '/api/loops/status')).toBe(true)
  })

  it('groups the loops this bot owns into Ready to close, Running and Closed, each row with a goal line, then "Helping on"', async () => {
    await mount('/chat/cto?view=loops', 'ops')
    const pane = host.querySelector('[data-testid="bot-loops-tab"]') as HTMLElement
    expect(pane).not.toBeNull()
    expect(pane.textContent).toContain('Loops owned by CTO')
    expect(pane.textContent).toContain('A loop is one goal an agent owns from start to finish.')
    const owned = calls.filter(u => u.startsWith('/api/loops?') && params(u).get('owner_bot') === 'cto')
    expect(owned.map(u => params(u).get('status')).sort()).toEqual(['active', 'closed,dropped'])
    expect(params(owned[0]).get('workspace')).toBe('ops')
    expect(calls).toContain('/api/loops/summary?workspace=ops&owner_bot=cto')

    const section = (key: string) => pane.querySelector(`[data-section="bot-loops-${key}"]`) as HTMLElement
    const ids = (el: HTMLElement) => [...el.querySelectorAll('li[data-loop]')].map(li => li.getAttribute('data-loop'))
    // Ready to close first, then Running (server order kept), then Closed.
    expect([...pane.querySelectorAll('[data-section]')].map(s => s.getAttribute('data-section'))).toEqual(['bot-loops-review', 'bot-loops-running', 'bot-loops-closed', 'bot-loops-helping'])
    expect(ids(section('review'))).toEqual(['22'])
    expect(ids(section('running'))).toEqual(['21', '20'])
    expect(ids(section('closed'))).toEqual(['10'])
    // Counts come from the bot's summary: review 1, running needs_you+stuck+working = 3, closed 3.
    expect([...pane.querySelectorAll('[data-testid="bot-loops-count"]')].map(c => c.textContent)).toEqual(['1', '3', '3', '1'])

    // Every row has a one-line goal (Operator, comment 5); a loop with none says so.
    const goals = [...pane.querySelectorAll('[data-testid="loop-goal"]')].map(g => g.textContent)
    expect(goals).toContain('Goal: Goal 22')
    expect(goals).toContain('No goal written yet')
    // Status chips: Ready for review violet, Needs you orange (comment 9).
    const tone = (id: string) => pane.querySelector(`li[data-loop="${id}"] [data-tone]`)!
    expect(tone('22').getAttribute('data-tone')).toBe('review')
    expect(tone('22').textContent).toBe('Ready for review')
    expect(tone('20').getAttribute('data-tone')).toBe('needs')
    expect(tone('21').getAttribute('data-tone')).toBe('working')
    // Meta lines.
    expect(pane.querySelector('li[data-loop="21"]')!.textContent).toContain('7 cards · last: opened PR #998')
    expect(pane.querySelector('li[data-loop="20"]')!.textContent).toContain('Waiting on your decision')
    expect(pane.querySelector('li[data-loop="22"]')!.textContent).toContain('Marked complete · 7 cards')
    expect(pane.querySelector('li[data-loop="10"]')!.textContent).toContain('Closed')
    // Rows open the loop page.
    expect(pane.querySelector('li[data-loop="22"] a')!.getAttribute('href')).toBe('/loops/22')

    // Helping on: another bot's loop, with its owner named.
    const helping = pane.querySelector('[data-testid="bot-loops-helping"]') as HTMLElement
    expect(helping.textContent).toContain('Helping on')
    expect(ids(helping)).toEqual(['30'])
    expect(helping.textContent).toContain('Legal · ')
  })

  it('a row opens the loop page', async () => {
    await mount('/chat/cto?view=loops')
    const link = host.querySelector('[data-testid="bot-loops-tab"] li[data-loop="21"] a') as HTMLAnchorElement
    link.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }))
    await until(() => location === '/loops/21')
    expect(location).toBe('/loops/21')
  })

  it('"Start a loop" opens the chat with the ask ready, sending nothing', async () => {
    await mount('/chat/cto?view=loops')
    expect(tab('Runs')).toBeDefined()
    expect(host.querySelector('[data-testid="bot-work-panel"]')).not.toBeNull()
    ;(host.querySelector('[data-testid="bot-loops-start"]') as HTMLButtonElement).click()
    await until(() => location === '/chat/cto' && !host.querySelector('[data-testid="bot-work-panel"]'))
    expect(location).toBe('/chat/cto')
    expect(host.querySelector('[data-testid="bot-work-panel"]')).toBeNull()
    expect((host.querySelector('#agent-chat-input') as HTMLTextAreaElement).value).toBe('Start a loop: ')
    expect(calls.some(u => u.includes('/messages') && u.includes('POST'))).toBe(false)
  })

  it('picking a tab puts it in the URL (?view=work for Runs, ?view=loops for Loops)', async () => {
    await mount('/chat/cto')
    workChip().click()
    await until(() => location === '/chat/cto?view=loops' && tab('Loops')?.getAttribute('aria-checked') === 'true')
    tab('Runs')!.click()
    await until(() => location === '/chat/cto?view=work' && tab('Runs')?.getAttribute('aria-checked') === 'true')
    expect(location).toBe('/chat/cto?view=work')
    tab('Loops')!.click()
    await until(() => location === '/chat/cto?view=loops' && tab('Loops')?.getAttribute('aria-checked') === 'true')
    expect(location).toBe('/chat/cto?view=loops')
  })
})

describe('bot list loop labels and header (obj 902315, Operator\'s comment 2)', () => {
  it('each bot row shows its loop count instead of "Working": needs you wins, then loops, then all closed', async () => {
    await mount('/chat/cto')
    const label = (slug: string) => host.querySelector(`li[data-bot="${slug}"] [data-testid="bot-loop-label"]`) as HTMLElement
    expect(label('cto').textContent).toBe('1 needs you')
    expect(label('cto').getAttribute('data-tone')).toBe('needs')
    expect(label('legal').textContent).toBe('All loops closed')
    expect(host.querySelector('li[data-bot="cto"] [data-testid="bot-live-line"]')).toBeNull()
    // One request for the whole list, not one per bot.
    expect(calls).toContain('/api/loops/summary')
  })

  it('the chat header has ONE Work chip, "4 loops", and ONE needs-you chip from the live decision split (obj 902441, obj 902783)', async () => {
    await mount('/chat/cto')
    expect(workChip().textContent).toBe('4 loops')
    // The old loop subtitle ("4 loops · 1 needs you · 1 ready for review") is gone:
    // Needs you is one chip matching the live open-decision count for this bot (not a duplicate loop subtitle).
    expect(host.querySelector('[data-testid="bot-header-loops"]')).toBeNull()
    expect(host.querySelector('[data-testid="bot-needs-you-chip"]')?.textContent).toBe('1 needs you')
  })

  it('with loops switched off the rows have no loop label', async () => {
    loopsOff = true
    await mount('/chat/cto')
    expect(host.querySelector('[data-testid="bot-loop-label"]')).toBeNull()
    expect(host.querySelector('[data-testid="bot-header-loops"]')).toBeNull()
    expect(workChip().textContent).toBe('Work')
  })
})
