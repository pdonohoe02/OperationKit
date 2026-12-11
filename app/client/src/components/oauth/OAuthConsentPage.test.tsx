// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act } from 'react'
import { OAuthConsentPage } from './OAuthConsentPage'
import { cleanup, click, render } from '../../test/render'

const { apiMock, ApiErrorStub } = vi.hoisted(() => ({
  apiMock: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), del: vi.fn() },
  ApiErrorStub: class ApiError extends Error {
    constructor(public status: number, public body: unknown, message: string) {
      super(message)
    }
  },
}))
vi.mock('../../lib/api', () => ({ api: apiMock, ApiError: ApiErrorStub }))
vi.mock('../BrandLogo', () => ({ BrandLogo: () => null }))

const SEARCH = '?response_type=code&client_id=mcp_abc&redirect_uri=https%3A%2F%2Fclaude.ai%2Fcb&code_challenge=x&code_challenge_method=S256&state=s1'

const REQUEST = {
  client: { client_id: 'mcp_abc', client_name: 'Claude', client_uri: null, logo_uri: null, redirect_host: 'claude.ai' },
  requested_scopes: ['board:read', 'board:write', 'board:done'],
  default_scopes: ['board:read', 'board:write'],
  workspaces: [{ slug: 'example', name: 'Example' }, { slug: 'example2', name: 'Example3' }],
  resource: 'https://ok.example/api/mcp',
  user: { username: 'demo' },
}

async function settle() {
  await act(async () => { for (let i = 0; i < 5; i++) await Promise.resolve() })
}

function button(container: HTMLElement, text: string): HTMLButtonElement {
  const b = Array.from(container.querySelectorAll('button')).find(x => x.textContent?.trim() === text)
  if (!b) throw new Error(`no button "${text}"`)
  return b as HTMLButtonElement
}

describe('OAuthConsentPage', () => {
  beforeEach(() => {
    apiMock.get.mockReset()
    apiMock.post.mockReset()
  })
  afterEach(async () => { await cleanup() })

  it('names the app, offers only what it asked for, and pre-ticks nothing that is a human signature', async () => {
    apiMock.get.mockResolvedValue(REQUEST)
    const { container } = await render(<OAuthConsentPage search={SEARCH} navigate={vi.fn()} />)
    await settle()
    expect(apiMock.get).toHaveBeenCalledWith(`/oauth/authorize?${new URLSearchParams(SEARCH).toString()}`)
    expect(container.querySelector('[data-testid="oauth-client-name"]')?.textContent).toBe('Claude')
    expect(container.querySelector('[data-testid="oauth-redirect-host"]')?.textContent).toBe('claude.ai')
    const boxes = Array.from(container.querySelectorAll('input[type="checkbox"]')) as HTMLInputElement[]
    expect(boxes).toHaveLength(3)
    expect(boxes.map(b => b.checked)).toEqual([true, true, false])
    expect(container.textContent).toContain('your signature')
    // Two workspaces → none pre-picked, so Allow waits for a choice.
    expect(button(container, 'Allow').disabled).toBe(true)
  })

  it('Allow posts the picked workspaces and permissions, then returns to the app', async () => {
    apiMock.get.mockResolvedValue(REQUEST)
    apiMock.post.mockResolvedValue({ redirect: 'https://claude.ai/cb?code=c&state=s1' })
    const navigate = vi.fn()
    const { container } = await render(<OAuthConsentPage search={SEARCH} navigate={navigate} />)
    await settle()
    await click(button(container, 'Example'))
    expect(button(container, 'Example').getAttribute('aria-pressed')).toBe('true')
    await click(button(container, 'Allow'))
    await settle()
    expect(apiMock.post).toHaveBeenCalledWith('/oauth/authorize', expect.objectContaining({
      client_id: 'mcp_abc',
      state: 's1',
      approve: true,
      scopes: ['board:read', 'board:write'],
      workspaces: ['example'],
    }))
    expect(navigate).toHaveBeenCalledWith('https://claude.ai/cb?code=c&state=s1')
  })

  it('Don’t allow sends a refusal (no scopes) back to the app', async () => {
    apiMock.get.mockResolvedValue(REQUEST)
    apiMock.post.mockResolvedValue({ redirect: 'https://claude.ai/cb?error=access_denied' })
    const navigate = vi.fn()
    const { container } = await render(<OAuthConsentPage search={SEARCH} navigate={navigate} />)
    await settle()
    await click(button(container, 'Don’t allow'))
    await settle()
    const body = apiMock.post.mock.calls[0][1] as Record<string, unknown>
    expect(body.approve).toBe(false)
    expect(body.scopes).toBeUndefined()
    expect(navigate).toHaveBeenCalledWith('https://claude.ai/cb?error=access_denied')
  })

  it('an untrusted request stays here with an explanation and never redirects', async () => {
    apiMock.get.mockRejectedValue(new ApiErrorStub(400, { error: 'invalid_client', error_description: 'Unknown client_id.' }, 'bad'))
    const navigate = vi.fn()
    const { container } = await render(<OAuthConsentPage search={SEARCH} navigate={navigate} />)
    await settle()
    expect(container.textContent).toContain('Unknown client_id.')
    expect(navigate).not.toHaveBeenCalled()
  })

  it('a recoverable error offers the way back but never redirects on its own (no open redirect)', async () => {
    apiMock.get.mockRejectedValue(new ApiErrorStub(400, { error: 'invalid_request', error_description: 'PKCE is required', redirect: 'https://claude.ai/cb?error=invalid_request' }, 'bad'))
    const navigate = vi.fn()
    const { container } = await render(<OAuthConsentPage search={SEARCH} navigate={navigate} />)
    await settle()
    expect(container.textContent).toContain('PKCE is required')
    expect(navigate).not.toHaveBeenCalled()
    await click(button(container, 'Return to the app'))
    expect(navigate).toHaveBeenCalledWith('https://claude.ai/cb?error=invalid_request')
  })

  it('while MCP OAuth is switched off it says so and how an admin turns it on, and never redirects', async () => {
    apiMock.get.mockRejectedValue(new ApiErrorStub(404, { error: 'mcp_oauth_disabled', error_description: 'off' }, '404'))
    const navigate = vi.fn()
    const { container } = await render(<OAuthConsentPage search={SEARCH} navigate={navigate} />)
    await settle()
    expect(container.textContent).toContain('Sign-in for hosted AI apps is turned off')
    expect(container.querySelector('[data-testid="oauth-off"]')?.textContent).toContain('Settings → API & MCP → Connected apps')
    expect(container.textContent).not.toContain('Allow')
    expect(navigate).not.toHaveBeenCalled()
  })
})
