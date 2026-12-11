// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest'
import { act } from 'react'
import type { Objective } from '@operationkit/shared'
import { cleanup, click, render } from '../test/render'

/* obj 902452 — the card page (/o/:id) pins a pending decision at the TOP,
   above the brief (the description), with its question and a button per
   option. Operator opened #902433 from Needs you and found no question and no way
   to answer; the card page must always show the ask first. The buttons post to
   the one decide route every Needs-you surface uses. */

const decision = {
  id: 41, objective_id: 42, loop_id: null, workspace: 'acme', agent_slug: 'operation-kit-dev', source: 'bot', state: 'open',
  incomplete: false, flags: [], raw_note: null, chosen: null, thread: [], created_at: '2026-12-06 09:00:00', updated_at: '2026-12-06 09:00:00',
  briefing: {
    context: 'Two ways to fix the login bug are open.',
    question: 'Which fix do we ship?',
    options: [
      { key: 'A', label: 'Patch the session check', pros: ['Small'], cons: ['Narrow'], next: 'I patch it.' },
      { key: 'B', label: 'Rewrite the login flow', pros: ['Clean'], cons: ['Slow'], next: 'I rewrite it.' },
    ],
    recommended: 'A', recommended_why: 'Smallest safe change.',
  },
}
const posts: Array<{ url: string; body: unknown }> = []

vi.mock('../lib/api', () => ({
  api: {
    get: (url: string) => Promise.resolve(
      url.startsWith('/decisions?objective_id=42') ? { decisions: [decision] }
        : /\/objectives\/\d+$/.test(url) ? {}
          : [],
    ),
    post: (url: string, body: unknown) => {
      posts.push({ url, body })
      return Promise.resolve(url.endsWith('/decide')
        ? { decision: { ...decision, state: 'decided', chosen: 'A' }, outcome: 'sent', outcome_text: 'Sent to the worker.', can_reopen: false }
        : {})
    },
  },
  ApiError: class ApiError extends Error {},
}))
vi.mock('../hooks/useAgents', () => ({ useAgents: () => ({ labelOf: (s: string) => s }) }))
vi.mock('../context/AuthContext', () => ({ useAuth: () => ({ user: null }) }))
vi.mock('./session-viewer/ThreadPane', () => ({ ThreadPane: () => null }))
vi.mock('./session-viewer/Composer', () => ({ Composer: () => <textarea aria-label="Message" /> }))
vi.mock('./session-viewer/BriefPanel', () => ({
  BriefPanel: ({ objective }: { objective: Objective }) => <div data-testid="brief-panel">{objective.description}</div>,
}))
vi.mock('../preview/DesignCanvas', () => ({ DesignCanvas: () => null }))

const { SessionViewer } = await import('./SessionViewer')

const objective = {
  id: 42, title: 'Fix the login bug', status: 'review', workspace: 'acme', owner_bot: 'operation-kit-dev',
  description: 'Users are logged out after five minutes.',
} as unknown as Objective
const settle = () => act(async () => { for (let i = 0; i < 4; i++) await new Promise(r => setTimeout(r, 0)) })

afterEach(async () => {
  await cleanup()
  posts.length = 0
})

describe('card page — a pending decision is pinned above the description (obj 902452)', () => {
  it('shows the question and a button per option, above the brief', async () => {
    await render(<SessionViewer objective={objective} onClose={vi.fn()} chrome="page" />)
    await settle()
    const panel = document.querySelector<HTMLElement>('[data-testid="card-decision-panel"]')!
    expect(panel).toBeTruthy()
    expect(panel.textContent).toContain('Which fix do we ship?')
    expect(panel.textContent).toContain('Two ways to fix the login bug are open.')
    const choose = [...panel.querySelectorAll('button')].filter(b => /^Choose [AB]$/.test(b.textContent?.trim() ?? ''))
    expect(choose.map(b => b.textContent?.trim())).toEqual(['Choose A', 'Choose B'])

    // The brief (the description) is already open on a card in review (obj 902832);
    // on any other card the Brief button opens it. The decision stays above it.
    if (!document.querySelector('[data-testid="brief-panel"]')) {
      await click([...document.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Brief') ?? null)
    }
    const brief = document.querySelector('[data-testid="brief-panel"]')!
    expect(brief.textContent).toBe('Users are logged out after five minutes.')
    expect(panel.compareDocumentPosition(brief) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('Choose posts to the decide route every Needs-you surface uses', async () => {
    await render(<SessionViewer objective={objective} onClose={vi.fn()} chrome="page" />)
    await settle()
    const panel = document.querySelector<HTMLElement>('[data-testid="card-decision-panel"]')!
    await click([...panel.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Choose A') ?? null)
    await settle()
    expect(posts.find(p => p.url.endsWith('/decide'))).toEqual({ url: '/decisions/41/decide', body: { choice: 'A' } })
  })
})
