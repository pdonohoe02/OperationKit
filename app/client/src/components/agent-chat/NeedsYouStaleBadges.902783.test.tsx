// @vitest-environment jsdom
// obj 902783 — Per-bot sidebar badges, bot chat header chips, Work panel summary,
// and Loops/Feed summary refresh must match the live open decisions returned by
// /api/decisions/queue/count (no stale counts left behind from bot-status cards
// or unrefreshed loop summaries).
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter, Routes, Route } from 'react-router-dom'
import { resetNeedsYouStoreForTests } from '../decisions/needsYouStore'
import { resetLoopsEnabledForTest } from '../loops/loops-api'
import { notifyNeedsYouChanged } from '../decisions/DecisionQA'
import { dispatchServerMessage } from '../../hooks/useWebSocket'

vi.mock('../../context/AuthContext', () => ({
  useAuth: () => ({ user: { id: 1, username: 'admin', role: 'admin' }, loading: false }),
}))

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = false
Element.prototype.scrollTo = function scrollTo() {}

async function settle(n = 16) {
  for (let i = 0; i < n; i++) await new Promise(r => setTimeout(r, 0))
}

const agent = (slug: string, name: string) => ({
  slug, name, file_name: name, description: `${name} description`, avatar: name.slice(0, 2).toUpperCase(), colour: 'blue',
  knowledge_folders: [], tools: [], model: null, provider: null, version: '1.0.0', author: 'Test', source: 'file',
  answered_by: { id: 'demo', model: 'scripted' },
})
const AGENTS = [agent('example-cto', 'Example CTO'), agent('operation-kit-dev', 'Operation Kit Dev')]

const LOOP_DECISION = {
  id: 501, objective_id: null, loop_id: 25, workspace: 'operationkit', agent_slug: 'example-cto', source: 'bot', state: 'open',
  incomplete: false, flags: [], raw_note: null, chosen: null, thread: [], created_at: '2026-12-10 16:00:00', updated_at: '2026-12-10 16:00:00',
  briefing: {
    context: 'Loop L-25 needs a decision.',
    question: 'Approve production rollout?',
    options: [
      { key: 'A', label: 'Approve', pros: ['Ships now'], cons: [], next: 'Ship it.' },
      { key: 'B', label: 'Wait', pros: ['Safer'], cons: [], next: 'Hold.' },
    ],
    recommended: 'A', recommended_why: 'Ready.',
  },
}

let queueCount: { count: number; ids: number[]; by_bot: Record<string, number>; other: number; bot_of: Record<string, string | null> }
let botStatus: Record<string, unknown>
let loopSummary: Record<string, unknown>
let loopSummaryCalls = 0
let root: Root
let host: HTMLDivElement

async function mount(path: string) {
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  const { AgentChatPage } = await import('./AgentChatPage')
  root.render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/chat" element={<AgentChatPage />} />
        <Route path="/chat/:slug" element={<AgentChatPage />} />
      </Routes>
    </MemoryRouter>,
  )
  await settle()
}

beforeEach(() => {
  resetNeedsYouStoreForTests()
  resetLoopsEnabledForTest()
  loopSummaryCalls = 0
  queueCount = { count: 0, ids: [], by_bot: {}, other: 0, bot_of: {} }
  // Deliberately stale card-based bot-status counts (the exact repro: Example CTO 2, OpKit Dev 1, /needs-you 0).
  botStatus = {
    bots: {
      'example-cto': { slug: 'example-cto', state: 'waiting', line: '2 need you', focus_id: 902782, counts: { running: 1, review: 0, queued: 0, done: 0, needs_you: 2, review_only: 0 } },
      'operation-kit-dev': { slug: 'operation-kit-dev', state: 'waiting', line: 'Needs you on #902700', focus_id: 902700, counts: { running: 1, review: 0, queued: 0, done: 0, needs_you: 1, review_only: 0 } },
    },
    needs_you_total: 3,
    review_only_total: 0,
  }
  loopSummary = {
    workspace: null,
    counts: { needs_you: 0, stuck: 0, working: 1, review: 0, closed: 0, dropped: 0 },
    needs_person: 0,
    active: 1,
    truncated: false,
    by_owner: {
      'example-cto': { active: 1, needs_you: 0, review: 0, closed: 0 },
      'operation-kit-dev': { active: 0, needs_you: 0, review: 0, closed: 0 },
    },
  }
  vi.stubGlobal('WebSocket', class { close() {} send() {} readyState = 0 })
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { 'Content-Type': 'application/json' } })
    if (url === '/api/agent-chat/agents') return json({ agents: AGENTS, demo: false, providers: { demo: true }, default_provider: null })
    if (url === '/api/agent-chat/sidebar') return json({ sections: [], bots: {}, max_pins: 12, max_sections: 20 })
    if (url === '/api/decisions/queue/count') return json(queueCount)
    if (url === '/api/decisions/501') return json({ decision: LOOP_DECISION })
    if (url === '/api/agent-chat/bot-status') return json(botStatus)
    if (url === '/api/loops/status') return json({ enabled: true })
    if (url.startsWith('/api/loops/summary')) {
      loopSummaryCalls++
      return json(loopSummary)
    }
    if (url.startsWith('/api/loops?')) return json({ loops: [], next_before: null })
    if (url.endsWith('/threads')) return json({ threads: [], max_open: 10 })
    if (url.endsWith('/messages')) return json({ messages: [], drafts: [], cards: [] })
    if (url.endsWith('/work')) {
      return json({
        slug: 'example-cto', owner_token: 'bot:example-cto', workspaces: ['operationkit'],
        groups: { running: [], review: [], queued: [], done: [] },
        counts: { running: 0, review: 0, queued: 0, done: 0, needs_you: 0 },
        state: 'idle', line: 'Idle',
      })
    }
    return json({})
  }))
})

afterEach(() => {
  root.unmount()
  host.remove()
  vi.unstubAllGlobals()
})

describe('Per-bot needs-you badges match live open decisions (obj 902783)', () => {
  it('shows 0 / no badge in sidebar, chat header, and Work panel when /decisions/queue/count is 0 even if bot-status has stale card counts', async () => {
    await mount('/chat/operation-kit-dev?view=work')
    // Sidebar rows follow live open decisions (0), never stale bot-status (2 / 1).
    const ctoRow = host.querySelector('li[data-bot="example-cto"]')!
    const devRow = host.querySelector('li[data-bot="operation-kit-dev"]')!
    expect(ctoRow.textContent).not.toMatch(/needs? you/i)
    expect(devRow.textContent).not.toMatch(/needs? you/i)
    // Chat header chip & Work panel summary show no stale needs-you count.
    expect(host.querySelector('[data-testid="bot-needs-you-chip"]')).toBeNull()
    expect(host.querySelector('[data-testid="work-panel-summary"]')?.textContent).not.toMatch(/needs? you/i)
  })

  it('shows a bot\'s live open loop-only decision in sidebar, chat header, and BotNeedsYouPanel, and refreshes loop summaries on decision events', async () => {
    queueCount = { count: 1, ids: [501], by_bot: { 'example-cto': 1 }, other: 0, bot_of: { '501': 'example-cto' } }
    await mount('/chat/example-cto')

    // Example CTO shows 1 needs you in both sidebar and chat header; Operation Kit Dev shows 0.
    expect(host.querySelector('li[data-bot="example-cto"] [data-testid="bot-loop-label"]')?.textContent).toBe('1 needs you')
    expect(host.querySelector('li[data-bot="operation-kit-dev"] [data-testid="bot-loop-label"]')?.textContent).toBe('No loops yet')
    const chip = host.querySelector<HTMLButtonElement>('[data-testid="bot-needs-you-chip"]')!
    expect(chip.textContent).toBe('1 needs you')

    // Clicking the header chip opens BotNeedsYouPanel and shows the loop-only decision #501 inline.
    chip.click()
    await settle()
    expect(host.querySelector('[data-testid="bot-needs-you-panel"]')?.textContent).toContain('Approve production rollout?')

    // Answering / receiving decisions_changed immediately refreshes /api/loops/summary and drops the badge to 0.
    const callsBefore = loopSummaryCalls
    queueCount = { count: 0, ids: [], by_bot: {}, other: 0, bot_of: {} }
    notifyNeedsYouChanged()
    dispatchServerMessage({ type: 'decisions_changed', payload: { ids: [501], workspaces: ['operationkit'] } })
    await settle()
    expect(loopSummaryCalls).toBeGreaterThan(callsBefore)
    expect(host.querySelector('[data-testid="bot-needs-you-chip"]')).toBeNull()
    expect(host.querySelector('li[data-bot="example-cto"] [data-testid="bot-loop-label"]')?.textContent).toBe('1 loop')
  })
})
