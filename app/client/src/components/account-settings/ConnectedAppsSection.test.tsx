// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act } from 'react'
import { ConnectedAppsSection } from './ConnectedAppsSection'
import { cleanup, click, render } from '../../test/render'

const { apiMock, ApiErrorStub } = vi.hoisted(() => ({
  apiMock: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), put: vi.fn(), del: vi.fn() },
  ApiErrorStub: class ApiError extends Error {
    constructor(public status: number, public body: unknown, message: string) {
      super(message)
    }
  },
}))
vi.mock('../../lib/api', () => ({ api: apiMock, ApiError: ApiErrorStub }))
vi.mock('../../hooks/useWorkspaces', () => ({
  useWorkspaces: () => ({ workspaces: [{ slug: 'example' }], labelOf: (s: string) => (s === 'example' ? 'Example' : s) }),
}))
vi.mock('../ui', async () => {
  const actual = await vi.importActual<typeof import('../ui')>('../ui')
  return { ...actual, useConfirm: () => ({ confirm: vi.fn(async () => true), confirmDialog: null }) }
})

const GRANT = {
  id: 4,
  client_id: 'mcp_abc',
  client_name: 'Claude',
  client_uri: 'https://claude.ai',
  scopes: ['board:read', 'vault:read'],
  workspaces: ['example'],
  created_at: '2026-11-15 10:00:00',
  last_used_at: null,
  revoked_at: null,
}

const FORBIDDEN = () => new ApiErrorStub(403, { error: 'Only an admin can turn MCP OAuth on or off' }, '403')
const OFF = () => new ApiErrorStub(404, { error: 'mcp_oauth_disabled', error_description: 'off' }, '404')
const SWITCH = (enabled: boolean, extra: Record<string, unknown> = {}) => ({ enabled, source: 'setting', env_var: 'CC_MCP_OAUTH_ENABLED', locked_by_env: false, issuer: 'https://ops.example', mcp_url: 'https://ops.example/api/mcp', ...extra })

/**
 * Route the api.get mock: each grants answer is used once in order (the last
 * repeats); /oauth/settings answers the switch, or 403 for a non-admin.
 */
function mockGets(grants: Array<unknown | Error>, settings: Array<unknown | Error> = [FORBIDDEN()]) {
  const g = [...grants]; const st = [...settings]
  const next = (q: Array<unknown | Error>) => (q.length > 1 ? q.shift() : q[0])
  apiMock.get.mockImplementation(async (path: string) => {
    const v = next(path === '/oauth/settings' ? st : g)
    if (v instanceof Error) throw v
    return v
  })
}

async function settle() {
  await act(async () => { for (let i = 0; i < 5; i++) await Promise.resolve() })
}

describe('ConnectedAppsSection', () => {
  beforeEach(() => {
    apiMock.get.mockReset()
    apiMock.put.mockReset()
    apiMock.del.mockReset()
  })
  afterEach(async () => { await cleanup() })

  it('shows an empty state when nothing is connected', async () => {
    mockGets([{ grants: [] }])
    const { container } = await render(<ConnectedAppsSection />)
    await settle()
    expect(apiMock.get).toHaveBeenCalledWith('/oauth/grants')
    expect(container.textContent).toContain('No connected apps')
    // Not an admin → no switch.
    expect(container.querySelector('[data-testid="mcp-oauth-switch"]')).toBeNull()
  })

  it('lists each app with plain-language permissions and its workspaces', async () => {
    mockGets([{ grants: [GRANT] }])
    const { container } = await render(<ConnectedAppsSection />)
    await settle()
    expect(container.textContent).toContain('Claude')
    expect(container.textContent).toContain('claude.ai')
    expect(container.textContent).toContain('Read cards')
    expect(container.textContent).toContain('Read Context')
    expect(container.textContent).toContain('Example')
    expect(container.textContent).not.toContain('board:read')
  })

  it('Disconnect revokes the grant and reloads', async () => {
    mockGets([{ grants: [GRANT] }, { grants: [{ ...GRANT, revoked_at: '2026-11-15 11:00:00' }] }])
    apiMock.del.mockResolvedValue({ ok: true })
    const { container } = await render(<ConnectedAppsSection />)
    await settle()
    await click(container.querySelector('button[aria-label="Actions for Claude"]'))
    const item = Array.from(document.querySelectorAll('[role="menuitem"]')).find(x => x.textContent?.includes('Disconnect'))
    await click(item ?? null)
    await settle()
    expect(apiMock.del).toHaveBeenCalledWith('/oauth/grants/4')
    expect(container.textContent).toContain('disconnected')
  })

  describe('when MCP OAuth is switched off (the default)', () => {
    it('tells a member it is off and that an admin turns it on — no list, no switch', async () => {
      mockGets([OFF()])
      const { container } = await render(<ConnectedAppsSection />)
      await settle()
      const off = container.querySelector('[data-testid="mcp-oauth-off"]')
      expect(off?.textContent).toContain('turned off')
      expect(off?.textContent).toContain('An admin can turn it on in Settings → API & MCP → Connected apps')
      expect(container.textContent).not.toContain('No connected apps')
      expect(container.textContent).not.toContain('Could not load')
      expect(container.querySelector('[data-testid="mcp-oauth-switch"]')).toBeNull()
    })

    it('gives an admin the switch, and turning it on calls PUT /oauth/settings and reloads', async () => {
      mockGets([OFF(), { grants: [] }], [SWITCH(false), SWITCH(true)])
      apiMock.put.mockResolvedValue(SWITCH(true))
      const { container } = await render(<ConnectedAppsSection />)
      await settle()
      const sw = container.querySelector('[data-testid="mcp-oauth-switch"] [role="switch"]')
      expect(sw?.getAttribute('aria-checked')).toBe('false')
      expect(container.querySelector('[data-testid="mcp-oauth-off"]')?.textContent).toContain('Turn on the switch above')
      await click(sw)
      await settle()
      expect(apiMock.put).toHaveBeenCalledWith('/oauth/settings', { enabled: true })
      expect(container.querySelector('[data-testid="mcp-oauth-off"]')).toBeNull()
      expect(container.textContent).toContain('No connected apps')
    })

    it('shows the connector URL and lets an admin edit the allowed return addresses', async () => {
      const defaults = ['https://claude.ai/api/mcp/auth_callback', 'https://claude.com/api/mcp/auth_callback', 'https://chatgpt.com/connector_platform_oauth_redirect']
      const edited = ['https://claude.ai/api/mcp/auth_callback', 'https://mcp.example.org/cb']
      const view = SWITCH(true, { redirect_uris: defaults })
      mockGets([{ grants: [] }], [view])
      apiMock.put.mockResolvedValue({ ...view, redirect_uris: edited })
      const { container } = await render(<ConnectedAppsSection />)
      await settle()
      expect(container.querySelector('[data-testid="mcp-oauth-url"]')?.textContent).toContain('https://ops.example/api/mcp')
      const ta = container.querySelector('[data-testid="mcp-oauth-hosts"] textarea') as HTMLTextAreaElement
      expect(ta.value).toBe(defaults.join('\n'))
      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!
        setter.call(ta, edited.join('\n'))
        ta.dispatchEvent(new Event('input', { bubbles: true }))
      })
      const save = Array.from(container.querySelectorAll('button')).find(b => b.textContent === 'Save addresses')
      await click(save ?? null)
      await settle()
      expect(apiMock.put).toHaveBeenCalledWith('/oauth/settings', { redirect_uris: edited })
      expect(ta.value).toBe(edited.join('\n'))
    })

    it('with no public URL the switch cannot be turned on and says why', async () => {
      mockGets([OFF()], [SWITCH(false, { issuer: null, mcp_url: null })])
      const { container } = await render(<ConnectedAppsSection />)
      await settle()
      const sw = container.querySelector('[data-testid="mcp-oauth-switch"] [role="switch"]') as HTMLButtonElement | null
      expect(sw?.disabled || sw?.hasAttribute('data-disabled')).toBe(true)
      expect(container.querySelector('[data-testid="mcp-oauth-no-issuer"]')?.textContent).toContain('public URL')
      expect(container.querySelector('[data-testid="mcp-oauth-url"]')).toBeNull()
    })

    it('an env-pinned switch is shown disabled with the variable name', async () => {
      mockGets([OFF()], [SWITCH(false, { source: 'env', locked_by_env: true })])
      const { container } = await render(<ConnectedAppsSection />)
      await settle()
      const sw = container.querySelector('[data-testid="mcp-oauth-switch"] [role="switch"]') as HTMLButtonElement | null
      expect(sw?.disabled || sw?.hasAttribute('data-disabled')).toBe(true)
      expect(container.textContent).toContain('CC_MCP_OAUTH_ENABLED')
    })
  })
})
