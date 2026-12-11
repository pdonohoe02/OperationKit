// @vitest-environment jsdom
//
// obj 902607 (client issue #9): the chat "needs you" Approve tells the agent to go
// ahead; it never closes the card. Its tooltip says so (the board's bulk action
// that closes cards says "Mark done").
import { afterEach, describe, expect, it } from 'vitest'
import { MemoryRouter } from 'react-router-dom'
import { NeedsYouMessage, CHAT_APPROVE_HINT } from './NeedsYouMessage'
import { render, cleanup } from '../../test/render'
import type { ChatMessage, ChatAgentInfo } from './types'

afterEach(async () => { await cleanup() })

const agent = { slug: 'outreach', name: 'Outreach Bot', avatar: 'OB', colour: 'blue' } as unknown as ChatAgentInfo
const post = {
  id: 5, role: 'assistant', content: 'Outreach Bot is blocked on card #900.', provider: null, model: null, tool_name: null,
  meta: { kind: 'bot_needs_you', objective_id: 900, reason: 'blocker', title: 'Outreach batch' },
  created_at: '2026-11-15 10:00:00',
} as unknown as ChatMessage

describe('chat Approve tooltip', () => {
  it('says it is a go-ahead, not a close', async () => {
    expect(CHAT_APPROVE_HINT).toBe("Tells the agent to go ahead; doesn't close the card")
    const { container } = await render(<MemoryRouter><NeedsYouMessage m={post} agent={agent} /></MemoryRouter>)
    const approve = Array.from(container.querySelectorAll('button')).find(b => b.textContent?.trim() === 'Approve')!
    expect(approve).toBeTruthy()
    const tipId = approve.getAttribute('aria-describedby')
    expect(tipId).toBeTruthy()
    expect(document.getElementById(tipId!)?.textContent).toBe(CHAT_APPROVE_HINT)
  })
})
