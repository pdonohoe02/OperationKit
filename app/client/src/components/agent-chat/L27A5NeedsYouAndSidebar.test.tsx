// @vitest-environment jsdom
// L-27 A5 + C4(A) — ConversationHeader non-decision blocker chip visibility
// when open decisions = 0 (opening BotNeedsYouPanel with secret/access/loop
// blockers), and BotSidebar workspace-scoped counts + quiet violet Ready to
// close indicator.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter, Routes, Route } from 'react-router-dom'
import { resetNeedsYouStoreForTests } from '../decisions/needsYouStore'
import { resetLoopsEnabledForTest } from '../loops/loops-api'

vi.mock('../../context/AuthContext', () => ({
  useAuth: () => ({ user: { id: 1, username: 'admin', role: 'admin' }, loading: false }),
}))

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = false
Element.prototype.scrollTo = function scrollTo() {}

async function settle(n = 18) {
  for (let i = 0; i < n; i++) await new Promise(r => setTimeout(r, 0))
}

const agent = (slug: string, name: string) => ({
  slug,
  name,
  file_name: name,
  description: `${name} description`,
  avatar: name.slice(0, 2).toUpperCase(),
  colour: 'blue',
  knowledge_folders: [],
  tools: [],
  model: null,
  provider: null,
  version: '1.0.0',
  author: 'Test',
  source: 'file',
  answered_by: { id: 'demo', model: 'scripted' },
})
const AGENTS = [
  agent('example-cto', 'Example CTO'),
  agent('operation-kit-dev', 'Operation Kit Dev'),
  agent('sales-bot', 'Sales Bot'),
]

let fetchedUrls: string[] = []
let root: Root
let host: HTMLDivElement

async function mount(path: string, workspace = 'operationkit') {
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  const { AgentChatPage } = await import('./AgentChatPage')
  root.render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/chat" element={<AgentChatPage workspace={workspace} />} />
        <Route path="/chat/:slug" element={<AgentChatPage workspace={workspace} />} />
      </Routes>
    </MemoryRouter>,
  )
  await settle()
}

beforeEach(() => {
  resetNeedsYouStoreForTests()
  resetLoopsEnabledForTest()
  fetchedUrls = []
  vi.stubGlobal('WebSocket', class { close() {} send() {} readyState = 0 })
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    fetchedUrls.push(url)
    const json = (b: unknown, status = 200) =>
      new Response(JSON.stringify(b), { status, headers: { 'Content-Type': 'application/json' } })
    if (url === '/api/agent-chat/agents') {
      return json({ agents: AGENTS, demo: false, providers: { demo: true }, default_provider: null })
    }
    if (url === '/api/agent-chat/sidebar') {
      return json({ sections: [], bots: {}, max_pins: 12, max_sections: 20 })
    }
    // Zero open decisions, 2 non-decision blockers on example-cto in workspace=operationkit.
    if (url === '/api/decisions/queue/count?workspace=operationkit') {
      return json({
        count: 2,
        ids: [],
        by_bot: { 'example-cto': 2 },
        other: 0,
        bot_of: {},
        decisions_count: 0,
        blockers_count: 2,
        blockers_by_bot: { 'example-cto': 2 },
        blockers_other: 0,
      })
    }
    if (url === '/api/decisions/queue/blockers?bot=example-cto&workspace=operationkit') {
      return json({
        cards: [
          {
            id: 404,
            title: 'Rotate billing webhook',
            status: 'review',
            workspace: 'operationkit',
            bot: 'example-cto',
            reasons: ['blocker'],
            needs_secret_names: ['STRIPE_WEBHOOK_SECRET'],
            updated_at: '2026-12-10 22:00:00',
          },
        ],
        loops: [
          {
            id: 27,
            ref: 'L-27',
            title: 'Unstick release pipeline',
            workspace: 'operationkit',
            owner_bot: 'example-cto',
            reason: 'Needs human sign-off to unstick',
            updated_at: '2026-12-10 22:00:00',
          },
        ],
        access_needs: [],
        access_needs_count: 0,
        count: 2,
      })
    }
    if (url.startsWith('/api/agent-chat/bot-status')) {
      return json({
        bots: {
          'example-cto': { slug: 'example-cto', state: 'waiting', line: '2 need you', focus_id: 404, counts: { running: 0, review: 1, queued: 0, done: 0, needs_you: 2, review_only: 0 } },
          'operation-kit-dev': { slug: 'operation-kit-dev', state: 'idle', line: 'Idle', focus_id: null, counts: { running: 0, review: 0, queued: 0, done: 0, needs_you: 0, review_only: 0 } },
          'sales-bot': { slug: 'sales-bot', state: 'idle', line: 'Idle', focus_id: null, counts: { running: 0, review: 0, queued: 0, done: 0, needs_you: 0, review_only: 0 } },
        },
        needs_you_total: 2,
        review_only_total: 0,
      })
    }
    if (url === '/api/loops/status') return json({ enabled: true })
    if (url.startsWith('/api/loops/summary')) {
      return json({
        workspace: 'operationkit',
        counts: { needs_you: 1, stuck: 0, working: 2, review: 4, closed: 0, dropped: 0 },
        closable_review: 2,
        needs_person: 3,
        active: 7,
        truncated: false,
        by_owner: {
          'example-cto': { active: 2, needs_you: 1, review: 0, closable_review: 0, closed: 0 },
          // 0 orange needs_you, 2 closable Ready to close loops -> quiet violet "2 ready to close".
          'operation-kit-dev': { active: 3, needs_you: 0, review: 2, closable_review: 2, closed: 0 },
          // 0 orange needs_you, 2 review loops but 0 closable -> neutral "2 loops".
          'sales-bot': { active: 2, needs_you: 0, review: 2, closable_review: 0, closed: 0 },
        },
      })
    }
    if (url.startsWith('/api/loops?')) return json({ loops: [], next_before: null })
    if (url.endsWith('/threads')) return json({ threads: [], max_open: 10 })
    if (url.endsWith('/messages')) return json({ messages: [], drafts: [], cards: [] })
    if (url.includes('/work')) {
      return json({
        slug: 'example-cto',
        owner_token: 'bot:example-cto',
        workspaces: ['operationkit'],
        groups: { running: [], review: [], queued: [], done: [] },
        counts: { running: 0, review: 0, queued: 0, done: 0, needs_you: 0 },
        state: 'idle',
        line: 'Idle',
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

describe('L-27 A5+C4(A): ConversationHeader non-decision blockers & BotSidebar Ready to close', () => {
  it('shows the chat header "N needs you" chip when open decisions = 0 but non-decision blockers exist, and opens them in BotNeedsYouPanel', async () => {
    await mount('/chat/example-cto', 'operationkit')

    // All three sidebar/header reads share the exact same workspace query param.
    expect(fetchedUrls).toContain('/api/decisions/queue/count?workspace=operationkit')
    expect(fetchedUrls).toContain('/api/agent-chat/bot-status?workspace=operationkit')
    expect(fetchedUrls).toContain('/api/loops/summary?workspace=operationkit')

    // Even with 0 open decisions, ConversationHeader shows "2 need you" for example-cto.
    const chip = host.querySelector<HTMLButtonElement>('[data-testid="bot-needs-you-chip"]')
    expect(chip).not.toBeNull()
    expect(chip!.textContent).toBe('2 need you')

    // Clicking the chip opens BotNeedsYouPanel and renders both the secret blocker card and the person-unstick loop.
    chip!.click()
    await settle()
    const panel = host.querySelector('[data-testid="bot-needs-you-panel"]')
    expect(panel).not.toBeNull()
    expect(panel!.textContent).toContain('#404')
    expect(panel!.textContent).toContain('Needs secret: STRIPE_WEBHOOK_SECRET')
    expect(panel!.textContent).toContain('L-27')
    expect(panel!.textContent).toContain('Needs human sign-off to unstick')
  })

  it('shows quiet violet Ready to close on BotSidebar rows when blockers = 0 and closable_review > 0, and neutral loops when closable_review = 0', async () => {
    await mount('/chat', 'operationkit')

    const ctoChip = host.querySelector('li[data-bot="example-cto"] [data-testid="bot-loop-label"]') as HTMLElement
    expect(ctoChip.textContent).toBe('2 needs you')
    expect(ctoChip.dataset.tone).toBe('needs')

    const devChip = host.querySelector('li[data-bot="operation-kit-dev"] [data-testid="bot-loop-label"]') as HTMLElement
    expect(devChip.textContent).toBe('2 ready to close')
    expect(devChip.dataset.tone).toBe('review')

    const salesChip = host.querySelector('li[data-bot="sales-bot"] [data-testid="bot-loop-label"]') as HTMLElement
    expect(salesChip.textContent).toBe('2 loops')
    expect(salesChip.dataset.tone).toBe('neutral')
  })
})
