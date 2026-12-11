import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act } from 'react'
import type { DecisionRuleView, DecisionView } from '@operationkit/shared'
import { DecisionBriefing, rememberDefault } from './DecisionBriefing'
import { SavedAnswers } from './SavedAnswers'
import { render, click, cleanup } from '../../test/render'

/* obj 902656 — "Apply this to similar ones" on an answer, and the Saved
   answers list where the person edits, switches off or deletes them. */

interface Req { url: string; method: string; body: any }
let requests: Req[] = []
let handler: (r: Req) => { status?: number; body: unknown } = () => ({ body: {} })

function decision(over: Partial<DecisionView['briefing']> = {}): DecisionView {
  return {
    id: 7, objective_id: 900, workspace: 'ops', agent_slug: 'dev', source: 'bot', state: 'open', incomplete: false, flags: [],
    briefing: {
      context: 'The report rework is half done.',
      question: 'Should we change direction and pause the newsletter rebuild?',
      options: [
        { key: 'A', label: 'Pause it', pros: ['p'], cons: ['c'], next: 'I pause it.' },
        { key: 'B', label: 'Keep going', pros: ['p'], cons: ['c'], next: 'I keep going.' },
      ],
      recommended: 'B',
      recommended_why: 'Half done already.',
      ...over,
    },
    raw_note: null, chosen: null, decided_by: null, decided_at: null, decision_note: null, outcome: null, outcome_text: null,
    created_at: "2026-12-08 10:00:00", updated_at: "2026-12-08 10:00:00", thread: [],
  } as unknown as DecisionView
}

const rule: DecisionRuleView = {
  id: 3, workspace: 'ops', question: 'Should we pause the newsletter rebuild?', answer: 'Keep going.', kind: 'direction',
  source_decision_id: 7, created_by: 'operator', enabled: true, used_count: 2, last_used_at: null, created_at: '2026-12-08', updated_at: '2026-12-08',
}

beforeEach(() => {
  requests = []
  handler = () => ({ body: {} })
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const r: Req = { url: String(url), method: init?.method ?? 'GET', body: init?.body ? JSON.parse(String(init.body)) : null }
    requests.push(r)
    const out = handler(r)
    return new Response(JSON.stringify(out.body), { status: out.status ?? 200, headers: { 'content-type': 'application/json' } })
  }))
})
afterEach(async () => {
  await cleanup()
  vi.unstubAllGlobals()
})

const button = (root: ParentNode, label: string) => [...root.querySelectorAll('button')].find(b => b.textContent?.trim() === label) ?? null

describe('apply this to similar ones', () => {
  it('is on by default, off for money and legal', () => {
    expect(rememberDefault(decision())).toBe(true)
    expect(rememberDefault(decision({ question: 'Should we pay $49 a month for the Pro plan?' }))).toBe(false)
    expect(rememberDefault(decision({ question: 'Should we sign the reseller contract?' }))).toBe(false)
  })

  it('unticking it sends remember:false with the choice', async () => {
    handler = r => (r.url.includes('/decide') ? { body: { decision: { ...decision(), state: 'decided', chosen: 'B' }, outcome: 'sent', outcome_text: 'Sent', can_reopen: false } } : { body: {} })
    const { container } = await render(<DecisionBriefing decision={decision()} />)
    const box = container.querySelector<HTMLInputElement>('[data-testid="remember-toggle"] input')!
    expect(box.checked).toBe(true)
    await click(box)
    const choose = [...container.querySelectorAll('button')].filter(b => /Choose/.test(b.textContent ?? ''))
    await click(choose[1])
    const sent = requests.find(r => r.url.includes('/decide'))!
    expect(sent.body).toMatchObject({ choice: 'B', remember: false })
  })
})

describe('Saved answers', () => {
  it('lists, edits, switches off and deletes', async () => {
    handler = r => {
      if (r.method === 'GET') return { body: { rules: [rule] } }
      if (r.method === 'PUT') return { body: { rule: { ...rule, ...r.body } } }
      return { body: { ok: true } }
    }
    const { container } = await render(<SavedAnswers />)
    await act(async () => { await new Promise(r => setTimeout(r, 0)) })
    expect(container.querySelectorAll('[data-testid="saved-answer"]')).toHaveLength(1)
    expect(container.textContent).toMatch(/Keep going\./)
    await click(button(container, 'Switch off'))
    expect(requests.at(-1)).toMatchObject({ method: 'PUT', body: { enabled: false } })
    expect(button(container, 'Switch on')).not.toBeNull()
    await click(button(container, 'Delete'))
    expect(requests.at(-1)?.method).toBe('DELETE')
    expect(container.querySelectorAll('[data-testid="saved-answer"]')).toHaveLength(0)
  })
})
