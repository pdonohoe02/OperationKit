// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest'
import { act } from 'react'
import { MemoryRouter } from 'react-router-dom'
import { render, cleanup } from '../../test/render'
import { ToolLine } from './ChatItems'
import { MessageRow } from './MessageRow'
import { decisionPointerText, isDecisionAnsweredNote, loopStartedOf, pointerSubject } from './ChatPointers'
import type { ChatAgentInfo, ChatMessage } from './types'

/* obj 902315 (Figma 35:300): decisions are not answered in the chat (Operator,
   comment 1) and a loop the bot started is one quiet system line. */

const tool = (p: Partial<ChatMessage>): ChatMessage => ({
  id: 1, role: 'tool', content: '', provider: 'demo', model: 'scripted', tool_name: null, meta: { ok: true },
  created_at: '2026-12-05 14:14:00', ...p,
} as ChatMessage)

const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200, headers: { 'Content-Type': 'application/json' } })
const RAW_COLOUR = /\b(?:bg|text|border|ring)-(?:white|black|gray|slate|zinc|neutral|stone|red|green|blue|yellow|amber|emerald|orange|sky|indigo|violet|purple|pink|rose|lime|teal|cyan)(?:-\d{2,3})?\b/

afterEach(async () => {
  await cleanup()
  vi.unstubAllGlobals()
})

describe('pointer wording', () => {
  it('turns the question into the sentence the design shows', () => {
    expect(pointerSubject('Approve the pricing change?')).toBe('approve the pricing change')
    expect(pointerSubject('PR 998: merge now?')).toBe('PR 998: merge now')
    expect(pointerSubject('')).toBe('')
    expect(decisionPointerText('open', 'approve the pricing change')).toBe(
      'One decision was sent to your Needs you tab: approve the pricing change. Open it there to answer.',
    )
    expect(decisionPointerText('open', '')).toBe('One decision was sent to your Needs you tab. Open it there to answer.')
    expect(decisionPointerText('withdrawn', '')).toContain('no longer needed')
  })

  it('reads a start_loop row, and only a successful one', () => {
    expect(loopStartedOf(tool({ tool_name: 'start_loop', content: 'Started loop L-12: Pricing page refresh' }))).toEqual({ id: 12, title: 'Pricing page refresh' })
    expect(loopStartedOf(tool({ tool_name: 'start_loop', content: 'Possible duplicate of L-3: nothing was started' }))).toBeNull()
    expect(loopStartedOf(tool({ tool_name: 'start_loop', content: 'Started loop L-12: x', meta: { ok: false } }))).toBeNull()
    expect(loopStartedOf(tool({ tool_name: 'post_loop_update', content: 'Started loop L-12: x' }))).toBeNull()
  })
})

describe('ToolLine in the chat thread', () => {
  it('a raise_decision row is one orange line pointing to Needs you, with no buttons to answer', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json({
      decision: { id: 9, state: 'open', briefing: { question: 'Approve the pricing change?', options: [] } },
    })))
    const { container } = await render(
      <MemoryRouter><ToolLine m={tool({ tool_name: 'raise_decision', content: 'Raised a decision on card #3', meta: { ok: true, decision_id: 9 } })} /></MemoryRouter>,
    )
    await act(async () => { await new Promise(r => setTimeout(r, 0)) })
    const pointer = container.querySelector('[data-testid="decision-pointer"]')!
    expect(pointer.textContent).toContain('One decision was sent to your Needs you tab: approve the pricing change. Open it there to answer.')
    expect(pointer.querySelector('[data-tone="needs"]')).toBeTruthy()
    // obj 902375: Open goes straight to that decision.
    expect(pointer.querySelector('a')!.getAttribute('href')).toBe('/needs-you?decision=9')
    expect(container.querySelector('[data-testid="decision-briefing"]')).toBeNull()
    expect(container.querySelectorAll('button')).toHaveLength(0)
    const classes = [...container.querySelectorAll('*')].flatMap(el => [...el.classList])
    expect(classes.filter(c => RAW_COLOUR.test(c))).toEqual([])
  })

  it('a start_loop row is the system line "Loop started · <name> · <time>" linking to the loop', async () => {
    const { container } = await render(
      <MemoryRouter><ToolLine m={tool({ tool_name: 'start_loop', content: 'Started loop L-12: Pricing page refresh' })} /></MemoryRouter>,
    )
    const line = container.querySelector('[data-testid="loop-started-line"]')!
    expect(line.textContent).toMatch(/^Loop started · Pricing page refresh · \w{3} \d{1,2}:\d{2}/)
    expect(line.querySelector('[data-role="system"]')).toBeTruthy()
    expect(line.querySelector('a')!.getAttribute('href')).toBe('/loops/12')
  })
})

describe('DecisionAnsweredLine (obj 902785)', () => {
  const agent = {
    slug: 'example-cto', name: 'Example CTO', description: '', avatar: 'CT', colour: 'blue',
    tools: [], knowledge_folders: [], example_prompts: [], how_to_use: '',
    model: null, provider: null, version: null, author: null, source: 'file', schedules: [],
  } as unknown as ChatAgentInfo
  const noop = async () => {}
  const msg = (p: Partial<ChatMessage>): ChatMessage => ({
    id: 10, role: 'assistant', content: '', provider: null, model: null, tool_name: null, meta: null,
    created_at: '2026-12-10 15:45:00', ...p,
  } as ChatMessage)

  it('renders a short one-line decision_delivered or decision_chat_action row as a quiet system line', async () => {
    const delivered = msg({
      content: 'Decision #451 answered: Merge PR 1588 (card #902100)',
      meta: { kind: 'decision_delivered', decision_id: 451, objective_id: 902100 },
    })
    expect(isDecisionAnsweredNote(delivered)).toBe(true)
    const { container } = await render(
      <MemoryRouter><MessageRow m={delivered} agent={agent} onSend={noop} onDiscard={noop} onSave={noop} /></MemoryRouter>,
    )
    const line = container.querySelector('[data-testid="decision-answered-line"]')!
    expect(line).toBeTruthy()
    expect(line.getAttribute('data-kind')).toBe('decision_delivered')
    expect(line.querySelector('[data-role="system"]')).toBeTruthy()
    expect(line.textContent).toContain('Decision #451 answered: Merge PR 1588 (card #902100)')
    expect(container.querySelector('[data-testid="bot-message-name"]')).toBeNull()
    expect(container.querySelector('[data-testid="answered-by"]')).toBeNull()

    const chatAction = msg({
      content: 'You chose Merge (A: Merge PR 1588) on decision #451, card #902100. Type merge here to run it. Nothing has run yet: a merge only runs from a message you type in this chat, not from the decision button.',
      meta: { kind: 'decision_chat_action', action: 'merge', decision_id: 451, objective_id: 902100 },
    })
    expect(isDecisionAnsweredNote(chatAction)).toBe(true)
  })

  it('leaves legacy multi-line decision echo messages rendered as regular assistant bubbles', async () => {
    const legacy = msg({
      content: 'Your answer on card #902100 reached me.\n\nDecision #451: Merge PR 1588?\nAnswer: option A — Merge PR 1588.\nDo this next: Merge it.',
      meta: { kind: 'decision_delivered', decision_id: 451, objective_id: 902100 },
    })
    expect(isDecisionAnsweredNote(legacy)).toBe(false)
    const { container } = await render(
      <MemoryRouter><MessageRow m={legacy} agent={agent} onSend={noop} onDiscard={noop} onSave={noop} /></MemoryRouter>,
    )
    expect(container.querySelector('[data-testid="decision-answered-line"]')).toBeNull()
    expect(container.querySelector('[data-testid="bot-message-name"]')?.textContent).toBe('Example CTO')
  })
})
