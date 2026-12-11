// @vitest-environment jsdom
//
// obj 902591 — the card's ONE Google prompt. The owner gets one button that
// starts the existing consent flow; anyone else is told who must click; a
// card with no recorded prompt renders nothing.
import { describe, it, expect, afterEach, vi, beforeEach } from 'vitest'
import { act } from 'react'

const { apiMock } = vi.hoisted(() => ({ apiMock: { get: vi.fn(), post: vi.fn() } }))
vi.mock('../../lib/api', () => ({ api: apiMock }))

import { CardGoogleAccessBanner, buttonLabel, type CardGoogleAccessPrompt } from './CardGoogleAccessBanner'
import { cleanup, click, render } from '../../test/render'

const base: CardGoogleAccessPrompt = {
  kind: 'add_permission', reason: 'scope_missing', text: "casey's Google account has not given Forms permission yet.",
  missing: ['Forms'], tool: 'forms_read', viewer_is_owner: true, owner_name: 'casey', account: 'casey@example.com',
}

async function settle() { await act(async () => { await new Promise(r => setTimeout(r, 0)) }) }

describe('CardGoogleAccessBanner', () => {
  const assign = vi.fn()
  beforeEach(() => {
    apiMock.get.mockReset(); apiMock.post.mockReset(); assign.mockReset()
    Object.defineProperty(window, 'location', { configurable: true, value: { ...window.location, assign } })
  })
  afterEach(async () => { await cleanup() })

  it('labels follow the kind, and only the owner gets a button', () => {
    expect(buttonLabel(base)).toBe('Add Google permission')
    expect(buttonLabel({ ...base, kind: 'connect' })).toBe('Connect Google')
    expect(buttonLabel({ ...base, kind: 'access' })).toBe('Open Google settings')
    expect(buttonLabel({ ...base, viewer_is_owner: false })).toBeNull()
  })

  it('renders nothing when the card has no prompt', async () => {
    apiMock.get.mockResolvedValue({ prompt: null })
    const { container } = await render(<CardGoogleAccessBanner objectiveId={5} />)
    await settle()
    expect(apiMock.get).toHaveBeenCalledWith('/objectives/5/google-access')
    expect(container.querySelector('[data-testid="card-google-access"]')).toBeNull()
  })

  it('the owner clicks "Add Google permission" once and goes to Google consent', async () => {
    apiMock.get.mockResolvedValue({ prompt: base })
    apiMock.post.mockResolvedValue({ redirect_url: 'https://accounts.google.com/o/oauth2/v2/auth?x=1' })
    const { container } = await render(<CardGoogleAccessBanner objectiveId={5} />)
    await settle()
    const buttons = Array.from(container.querySelectorAll('button'))
    expect(buttons).toHaveLength(1)
    expect(buttons[0].textContent).toContain('Add Google permission')
    expect(container.textContent).toContain('Forms permission')
    await click(buttons[0])
    await settle()
    expect(apiMock.post).toHaveBeenCalledWith('/connectors/google-workspace/connect', { fields: {} })
    expect(assign).toHaveBeenCalledWith('https://accounts.google.com/o/oauth2/v2/auth?x=1')
  })

  it('a teammate sees who must click, and no button', async () => {
    apiMock.get.mockResolvedValue({ prompt: { ...base, viewer_is_owner: false } })
    const { container } = await render(<CardGoogleAccessBanner objectiveId={5} />)
    await settle()
    expect(container.querySelectorAll('button')).toHaveLength(0)
    expect(container.textContent).toContain('Only casey can do this')
  })
})
