// @vitest-environment jsdom
/**
 * obj 902671 — reply to a proposed breakdown in bot chat.
 *
 * A waiting proposal card has a Reply control. The reply is sent as an ordinary
 * message to the same bot in the same chat lane, with the proposal's id and the
 * draft as it stands in the fields (hand edits included). When the bot revises
 * the proposal, the SAME card shows the new content marked "Revised after your
 * reply"; no second card is rendered. A reply never calls approve. An approved
 * or discarded proposal shows no Reply control.
 */
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { act } from 'react'
import { cleanup, click, render } from '../../test/render'
import type { OutcomeProposalView } from './OutcomeProposal'
import type { ChatMessage } from './types'

const { apiMock } = vi.hoisted(() => ({ apiMock: { get: vi.fn(), post: vi.fn(), put: vi.fn() } }))
vi.mock('../../lib/api', async () => {
  const actual = await vi.importActual<typeof import('../../lib/api')>('../../lib/api')
  return { ...actual, api: apiMock }
})

const { ChatOutcomeProposal } = await import('./OutcomeProposal')
const { ToolLine, UserBubble } = await import('./ChatItems')

function view(over: Partial<OutcomeProposalView> = {}): OutcomeProposalView {
  return {
    id: 7,
    status: 'pending',
    workspace: 'growth',
    agent_slug: 'operator',
    proposal: {
      outcome: 'A contact form that emails sales.',
      card: {
        title: 'Contact form emails sales',
        brief: 'Add a contact form to the site.',
        done_when: 'A submission on the preview reaches the sales inbox.',
        criteria: [{ id: 'fields', criterion: 'The form shows name, email and message', type: 'visual', method: 'browser' }],
        stop_conditions: [],
      },
      children: [
        { title: 'Form page', brief: 'Build the page.', done_when: 'The page renders.', criteria: [{ id: 'c1', criterion: 'The page renders', type: 'functional', method: 'doc' }], stop_conditions: [] },
        { title: 'Email delivery', brief: 'Send the email.', done_when: 'An email arrives.', criteria: [{ id: 'c1', criterion: 'One email per submission', type: 'functional', method: 'doc' }], stop_conditions: [] },
      ],
      suggested_rules: [],
      skip_rule_ids: [],
    },
    card_id: null,
    child_ids: [],
    start_note: null,
    cards: [],
    rules: [],
    can_edit: true,
    can_reply: true,
    thread_id: null,
    revised: null,
    ...over,
  }
}

async function typeInto(el: Element | null, value: string) {
  if (!el) throw new Error('typeInto: no element')
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
  await act(async () => {
    Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value)
    el.dispatchEvent(new Event('input', { bubbles: true }))
  })
}
const button = (root: ParentNode, text: string) => Array.from(root.querySelectorAll('button')).find(b => b.textContent?.trim() === text) ?? null
const flush = () => act(async () => { await Promise.resolve(); await Promise.resolve() })
const toolRow = (meta: ChatMessage['meta'], tool: string, content: string): ChatMessage =>
  ({ id: Math.floor(Math.random() * 1e6), role: 'tool', content, provider: null, model: null, tool_name: tool, meta, images: [], created_at: '2026-12-08 10:00:00' }) as ChatMessage
const THREAD = { messages: [], drafts: [], cards: [] }

beforeEach(() => {
  apiMock.get.mockReset()
  apiMock.post.mockReset()
  apiMock.put.mockReset()
})
afterEach(async () => {
  await cleanup()
})

describe('Reply on a proposed breakdown', () => {
  it('a waiting proposal shows Reply; it opens a box and sends the reply to the same bot with the proposal id', async () => {
    apiMock.get.mockResolvedValue(view())
    const r = await render(<ChatOutcomeProposal id={7} />)
    await flush()
    expect(button(r.container, 'Reply')).not.toBeNull()
    expect(r.container.querySelector('[data-testid="outcome-proposal-reply"]')).toBeNull()

    await click(button(r.container, 'Reply')!)
    const box = r.container.querySelector('[data-testid="outcome-proposal-reply"] textarea')
    expect(box).not.toBeNull()
    expect((button(r.container, 'Send reply') as HTMLButtonElement).disabled).toBe(true)
    await typeInto(box, 'drop part 1 and add a criterion about mobile')

    apiMock.post.mockResolvedValue(THREAD)
    await click(button(r.container, 'Send reply')!)
    await flush()
    expect(apiMock.post).toHaveBeenCalledTimes(1)
    const [path, body] = apiMock.post.mock.calls[0]
    expect(path).toBe('/agent-chat/agents/operator/messages')
    expect(body.text).toBe('drop part 1 and add a criterion about mobile')
    expect(body.proposal_reply).toEqual({ id: 7 }) // nothing edited by hand: the server copy is current
    expect(body.thread_id).toBeUndefined() // the main conversation
    expect(typeof body.client_msg_id).toBe('string')
    // A reply is never an approval: the approve route was not called, and the card still waits.
    expect(apiMock.post.mock.calls.some(c => String(c[0]).includes('/approve'))).toBe(false)
    expect(button(r.container, 'Approve and start')).not.toBeNull()
  })

  it('sends hand edits made in the fields with the reply, in the lane the proposal lives in', async () => {
    apiMock.get.mockResolvedValue(view({ thread_id: 31 }))
    const r = await render(<ChatOutcomeProposal id={7} />)
    await flush()
    await typeInto(r.container.querySelector('[aria-label="Outcome card title"]'), 'Website contact form (hand edited)')
    await click(button(r.container, 'Reply')!)
    await typeInto(r.container.querySelector('[data-testid="outcome-proposal-reply"] textarea'), 'add a criterion about mobile')
    apiMock.post.mockResolvedValue(THREAD)
    await click(button(r.container, 'Send reply')!)
    await flush()
    const [, body] = apiMock.post.mock.calls[0]
    expect(body.thread_id).toBe(31)
    expect(body.proposal_reply.id).toBe(7)
    expect(body.proposal_reply.proposal.card.title).toBe('Website contact form (hand edited)')
    expect(body.proposal_reply.proposal.children).toHaveLength(2)
    expect(apiMock.put).not.toHaveBeenCalled()
  })

  it('when the bot revises it, the SAME card shows the new content marked as revised, and the revision line adds no second card', async () => {
    apiMock.get.mockResolvedValue(view())
    const original = toolRow({ ok: true, outcome_proposal_id: 7 }, 'propose_outcome', 'Proposed a breakdown for approval: Contact form emails sales (2 child cards)')
    const r = await render(<div><ToolLine m={original} /></div>)
    await flush()
    expect(r.container.querySelectorAll('[data-testid="outcome-proposal"]')).toHaveLength(1)
    expect(r.container.querySelector('[data-testid="outcome-proposal-revised"]')).toBeNull()
    expect(r.container.textContent).toContain('Split into 2 parts')

    // The bot's revise_proposed_outcome call lands as a tool line pointing at the same proposal.
    const revisedView = view({
      revised: { at: '2026-12-08 10:01:00', count: 1, note: 'Dropped part 1 and added a criterion about mobile' },
      proposal: {
        ...view().proposal,
        card: { ...view().proposal.card, criteria: [...view().proposal.card.criteria, { id: 'mobile', criterion: 'The form is usable on a 390px wide phone', type: 'visual', method: 'browser' }] },
        children: [view().proposal.children[1]],
      },
    })
    apiMock.get.mockResolvedValue(revisedView)
    const revision = toolRow({ ok: true, outcome_proposal_revised_id: 7 }, 'revise_proposed_outcome', 'Revised the proposed work: Dropped part 1 and added a criterion about mobile')
    await r.rerender(<div><ToolLine m={original} /><ToolLine m={revision} /></div>)
    await flush()

    // Still ONE proposal card; it now shows the revised content and the marker.
    expect(r.container.querySelectorAll('[data-testid="outcome-proposal"]')).toHaveLength(1)
    expect(r.container.querySelector('[data-testid="outcome-proposal-revised"]')!.textContent).toBe('Revised after your reply')
    expect(r.container.querySelector('[data-testid="outcome-proposal-revised-note"]')!.textContent).toContain('Dropped part 1 and added a criterion about mobile')
    expect(r.container.textContent).toContain('One part under the outcome card')
    expect((r.container.querySelector('[aria-label="Outcome card criterion 2"]') as HTMLInputElement).value).toBe('The form is usable on a 390px wide phone')
    // The bot's one-line summary of what changed is visible in the chat.
    expect(r.container.textContent).toContain('Revised the proposed work: Dropped part 1 and added a criterion about mobile')
    // Nothing was approved along the way.
    expect(apiMock.post).not.toHaveBeenCalled()
    expect(button(r.container, 'Approve and start')).not.toBeNull()
  })

  it('an approved or discarded proposal shows no Reply control', async () => {
    for (const status of ['approved', 'discarded'] as const) {
      apiMock.get.mockResolvedValue(view({ status, can_edit: false, can_reply: false }))
      const r = await render(<ChatOutcomeProposal id={7} />)
      await flush()
      expect(r.container.querySelector('[data-testid="outcome-proposal"]')!.getAttribute('data-status')).toBe(status)
      expect(button(r.container, 'Reply')).toBeNull()
      expect(r.container.querySelector('[data-testid="outcome-proposal-reply"]')).toBeNull()
      await cleanup()
    }
  })

  it('a refused reply (the proposal was approved meanwhile) shows the reason and keeps the words', async () => {
    apiMock.get.mockResolvedValue(view())
    const r = await render(<ChatOutcomeProposal id={7} />)
    await flush()
    await click(button(r.container, 'Reply')!)
    const box = r.container.querySelector('[data-testid="outcome-proposal-reply"] textarea') as HTMLTextAreaElement
    await typeInto(box, 'change the title')
    apiMock.post.mockRejectedValue(new Error('This proposed work was already approved and its cards are filed, so it can no longer be changed here.'))
    await click(button(r.container, 'Send reply')!)
    await flush()
    expect(r.container.querySelector('[data-testid="outcome-proposal-reply"] [role="alert"]')!.textContent).toContain('already approved')
    expect(box.value).toBe('change the title')
  })

  it('the person\'s reply is labelled in the chat', async () => {
    const r = await render(<UserBubble m={{ content: 'drop part 1', images: [], created_at: '2026-12-08 10:00:00', meta: { proposal_reply_id: 7 } }} />)
    expect(r.container.querySelector('[data-testid="proposal-reply-label"]')!.textContent).toBe('Reply to proposed work')
    expect(r.container.textContent).toContain('drop part 1')
  })
})
