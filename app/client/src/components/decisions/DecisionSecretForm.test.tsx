import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act } from 'react'
import { MemoryRouter } from 'react-router-dom'
import type { DecisionSecretNeedView, DecisionView } from '@operationkit/shared'
import { DecisionPopup, type QueueItem } from './DecisionPopup'
import { DecisionBriefing } from './DecisionBriefing'
import { InlineDecision } from './InlineDecision'
import { render, click, cleanup } from '../../test/render'
import { paintTheme } from '../../lib/theme'

// obj 902688 — inline masked secret entry form + bot instructions + scoped
// quick-ask thread on decisions that require a secret; ordinary decisions unchanged.

const GROK_NEED: DecisionSecretNeedView = {
  source: 'decision',
  name: 'GROK_SESSION_COOKIE',
  label: 'Grok session cookie',
  instructions: 'Open https://grok.com signed in, open DevTools → Application → Cookies, and copy the sso-rw cookie value.',
  scope: 'workspace',
  kind: 'token',
  fields: [{ key: '', label: 'Value', sensitive: true, optional: false }],
  store_names: ['GROK_SESSION_COOKIE'],
  existing: [],
  saved: false,
  tail: null,
  saved_scope: null,
}

function makeDecision(over: Partial<DecisionView> = {}): DecisionView {
  return {
    id: 77,
    objective_id: 902672,
    workspace: 'operationkit',
    agent_slug: 'operation-kit-dev',
    source: 'bot',
    state: 'open',
    incomplete: false,
    flags: [],
    briefing: {
      context: 'Card #902672 needs a Grok session cookie to keep monitoring live.',
      question: 'Provide GROK_SESSION_COOKIE or pause monitoring?',
      options: [
        { key: 'A', label: 'Supply cookie and resume', pros: ['Resumes immediately'], cons: ['Needs refresh monthly'], next: 'The worker resumes with $GROK_SESSION_COOKIE.' },
        { key: 'B', label: 'Pause monitoring', pros: ['No step now'], cons: ['No updates'], next: 'I pause the monitor.' },
      ],
      recommended: 'A',
      recommended_why: 'Takes 30 seconds.',
    },
    raw_note: null,
    chosen: null,
    decided_by: null,
    decided_at: null,
    decision_note: null,
    outcome: null,
    outcome_text: null,
    thread: [],
    created_at: '2026-12-08 20:00:00',
    updated_at: '2026-12-08 20:00:00',
    ...over,
  }
}

function makeQueueItem(d: DecisionView): QueueItem {
  return {
    decision: d,
    card: { id: 902672, title: 'Grok monitor', status: 'review', workspace: 'operationkit', project: null, bot: 'operation-kit-dev', bot_name: 'Operation Kit Dev' },
    urgency: 'blocking',
  } as QueueItem
}

type Req = { url: string; method: string; body: Record<string, unknown> | null }
let requests: Req[] = []
let handler: (r: Req) => { status?: number; body: unknown }

function json(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

beforeEach(() => {
  requests = []
  handler = () => ({ status: 404, body: { error: 'not mocked' } })
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const r: Req = { url: String(url), method: init?.method ?? 'GET', body: init?.body ? JSON.parse(String(init.body)) : null }
    requests.push(r)
    const out = handler(r)
    return json(out.status ?? 200, out.body)
  }))
})

afterEach(async () => {
  await cleanup()
  vi.unstubAllGlobals()
  document.documentElement.removeAttribute('data-theme')
})

const button = (root: ParentNode, label: string) =>
  [...root.querySelectorAll('button')].find(b => b.textContent?.trim() === label) ?? null

async function type(input: HTMLInputElement | HTMLTextAreaElement, value: string) {
  await act(async () => {
    const proto = input instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
    Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

const RAW_COLOUR = /\b(?:bg|text|border|ring)-(?:white|black|gray|slate|zinc|neutral|stone|red|green|blue|yellow|amber|emerald|orange|sky|indigo|violet|purple|pink|rose|lime|teal|cyan)(?:-\d{2,3})?\b/

describe('Needs-you decisions requiring a secret (obj 902688)', () => {
  it('c1/c2/c3/c4: DecisionPopup renders masked input, bot instructions, saves via secrets store, and shows scoped quick-ask thread without leaving the decision', async () => {
    const d = makeDecision({ secret_needs: [GROK_NEED] })
    let current = d
    const onChange = vi.fn((next: DecisionView) => { current = next })
    const secretVal = 'sso-rw-browser-test-value-9988wxyz'

    handler = r => {
      if (r.method === 'POST' && r.url.endsWith('/decisions/77/secret')) {
        const updated = makeDecision({
          secret_needs: [{ ...GROK_NEED, saved: true, tail: '••••wxyz', saved_scope: 'workspace:operationkit' }],
        })
        return { body: { decision: updated, name: 'GROK_SESSION_COOKIE', saved: ['GROK_SESSION_COOKIE'], scope: 'workspace:operationkit', tail: '••••wxyz' } }
      }
      if (r.method === 'POST' && r.url.endsWith('/decisions/77/questions')) {
        const updated = makeDecision({
          secret_needs: current.secret_needs,
          thread: [
            { id: 1, decision_id: 77, role: 'human', author: 'admin', body: String(r.body?.body), status: 'answered', in_reply_to: null, created_at: '' },
            { id: 2, decision_id: 77, role: 'bot', author: 'Operation Kit Dev', body: 'Look under Application → Cookies → grok.com for sso-rw.', status: null, in_reply_to: 1, created_at: '' },
          ],
        })
        return { status: 201, body: { decision: updated } }
      }
      return { status: 404, body: {} }
    }

    const renderPopup = (dec: DecisionView) => (
      <MemoryRouter>
        <DecisionPopup
          inline
          item={makeQueueItem(dec)}
          position={1}
          total={1}
          onClose={() => {}}
          onMove={() => {}}
          onAdvance={() => {}}
          onDecisionChange={onChange}
        />
      </MemoryRouter>
    )

    const { container, rerender } = await render(renderPopup(current))

    // c1: masked input directly on the decision
    const section = container.querySelector('[data-testid="decision-secret-section"]')!
    expect(section).not.toBeNull()
    expect(section.querySelector('[data-testid="decision-secret-name"]')?.textContent).toBe('GROK_SESSION_COOKIE')
    const input = section.querySelector<HTMLInputElement>('#decision-secret-77-GROK_SESSION_COOKIE-value')!
    expect(input).not.toBeNull()
    expect(input.type).toBe('password')
    expect(input.getAttribute('autocomplete')).toBe('off')

    // c3: plain-language retrieval instructions with clickable link
    const instructions = section.querySelector('[data-testid="decision-secret-instructions"]')!
    expect(instructions.textContent).toContain('DevTools → Application → Cookies')
    expect(instructions.querySelector('a')?.getAttribute('href')).toBe('https://grok.com')

    // c4: quick-ask thread is immediately visible on the secret decision without clicking a hidden toggle
    const qa = container.querySelector('[data-testid="stack-qa"]')!
    expect(qa).not.toBeNull()
    const qaInput = qa.querySelector<HTMLInputElement>('#decision-q-77')!
    await type(qaInput, 'how do I get this?')
    await click(button(qa, 'Ask'))
    expect(requests.find(r => r.url.endsWith('/decisions/77/questions'))).toMatchObject({
      method: 'POST',
      body: { body: 'how do I get this?' },
    })
    await rerender(renderPopup(current))
    expect(container.querySelector('[data-testid="decision-thread"]')?.textContent).toContain('Look under Application → Cookies → grok.com for sso-rw.')

    // c2: submitting the masked form posts to /decisions/77/secret, clears plaintext, and shows masked confirmation only
    const freshInput = container.querySelector<HTMLInputElement>('#decision-secret-77-GROK_SESSION_COOKIE-value')!
    await type(freshInput, secretVal)
    await click(button(container, 'Save secret'))
    const saveReq = requests.find(r => r.url.endsWith('/decisions/77/secret'))
    expect(saveReq).toMatchObject({
      method: 'POST',
      body: { name: 'GROK_SESSION_COOKIE', value: secretVal, scope: 'workspace' },
    })
    await rerender(renderPopup(current))
    const savedStatus = container.querySelector('[data-testid="decision-secret-saved"]')!
    expect(savedStatus.textContent).toContain('GROK_SESSION_COOKIE')
    expect(savedStatus.textContent).toContain('••••wxyz')
    expect(container.textContent).not.toContain(secretVal)
  })

  it('c1/c3/theme: DecisionBriefing renders inline secret form + instructions using design tokens only (light & dark)', async () => {
    for (const theme of ['light', 'dark'] as const) {
      paintTheme(theme)
      const d = makeDecision({ secret_needs: [GROK_NEED] })
      const { container } = await render(
        <MemoryRouter>
          <DecisionBriefing decision={d} botName="Operation Kit Dev" />
        </MemoryRouter>,
      )
      const sec = container.querySelector('[data-testid="decision-secret-section"]')!
      expect(sec).not.toBeNull()
      expect(sec.querySelector<HTMLInputElement>('input[type="password"]')).not.toBeNull()
      expect(sec.querySelector('[data-testid="decision-secret-instructions"]')?.textContent).toContain('sso-rw')
      expect(container.querySelector('[data-testid="decision-qa"]')).not.toBeNull()
      const classes = [sec, ...sec.querySelectorAll('*')].flatMap(el => [...el.classList])
      expect(classes.filter(c => RAW_COLOUR.test(c))).toEqual([])
      await cleanup()
    }
  })

  it('c5: ordinary decisions without secret_needs show NO secret form on DecisionPopup, DecisionBriefing, or InlineDecision', async () => {
    const ordinary = makeDecision()

    const r1 = await render(
      <MemoryRouter>
        <DecisionPopup
          inline
          item={makeQueueItem(ordinary)}
          position={1}
          total={1}
          onClose={() => {}}
          onMove={() => {}}
          onAdvance={() => {}}
          onDecisionChange={() => {}}
        />
      </MemoryRouter>,
    )
    expect(r1.container.querySelector('[data-testid="decision-secret-section"]')).toBeNull()
    expect(r1.container.querySelector('[data-testid="decision-secret-form"]')).toBeNull()
    expect(r1.container.querySelector('[data-testid="stack-qa"]')).toBeNull()
    await cleanup()

    const r2 = await render(
      <MemoryRouter>
        <DecisionBriefing decision={ordinary} botName="Operation Kit Dev" />
      </MemoryRouter>,
    )
    expect(r2.container.querySelector('[data-testid="decision-secret-section"]')).toBeNull()
    expect(r2.container.querySelector('[data-testid="decision-secret-form"]')).toBeNull()
    await cleanup()

    const r3 = await render(
      <MemoryRouter>
        <InlineDecision decision={ordinary} from="Operation Kit Dev" />
      </MemoryRouter>,
    )
    expect(r3.container.querySelector('[data-testid="decision-secret-section"]')).toBeNull()
    expect(r3.container.querySelector('[data-testid="decision-secret-form"]')).toBeNull()
    expect(r3.container.querySelector('[data-testid="decision-qa"]')).toBeNull()
  })
})
