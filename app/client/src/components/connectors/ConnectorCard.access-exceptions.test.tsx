// @vitest-environment jsdom
//
// obj 902823 — "Who can use it" never reads "all agents" without the agents the
// rule does not reach: one whose own connector list leaves the connector out,
// or one that has to be picked by name.
import { describe, it, expect, afterEach, vi } from 'vitest'
import type { ConnectorSummary } from '@operationkit/shared'
import { ConnectorCard, accessExceptionText, type ConnectorActions } from './ConnectorCard'
import { cleanup, render } from '../../test/render'

function github(access_exceptions?: ConnectorSummary['access_exceptions']): ConnectorSummary {
  return {
    id: 'github', name: 'GitHub', description: 'd', products: [],
    connect: { kind: 'oauth', button_label: 'Connect' }, available: true, unavailable_reason: null, can_check: false,
    status: { state: 'connected', account: 'owner-gh', details: [], connected_at: null, checked_at: null, error: null, reconnect: null },
    access: { agents: null, workspaces: null }, access_exceptions, auth_path: null, oauth_setup: null, setup_guide: null, shared_app: null,
  } as ConnectorSummary
}

const actions = (): ConnectorActions => ({
  connect: vi.fn(async () => true), check: vi.fn(async () => {}), disconnect: vi.fn(async () => {}), saveAccess: vi.fn(async () => {}),
})

describe('ConnectorCard access exceptions (obj 902823)', () => {
  afterEach(async () => { await cleanup() })

  it('names the agents an "all agents" rule does not reach, next to the summary', async () => {
    const { container } = await render(
      <ConnectorCard
        connector={github([
          { slug: 'example-cfo', name: 'Example CFO', reason: 'bot_scope' },
          { slug: 'example-seo', name: 'Example SEO', reason: 'bot_scope' },
        ])}
        actions={actions()} agents={[]} workspaces={[]}
      />,
    )
    const line = container.querySelector('[data-testid="connector-access-exceptions-github"]')
    expect(line?.textContent).toContain('Not Example CFO, Example SEO')
    expect(line?.textContent).toContain("own connector list")
    expect(container.textContent).toContain('all agents')
  })

  it('shows nothing extra when the rule means what it says (and for an older server)', async () => {
    for (const ex of [[], undefined] as const) {
      const { container } = await render(<ConnectorCard connector={github(ex ? [...ex] : undefined)} actions={actions()} agents={[]} workspaces={[]} />)
      expect(container.querySelector('[data-testid="connector-access-exceptions-github"]')).toBeNull()
      await cleanup()
    }
  })

  it('says which agents must be picked by name', () => {
    expect(accessExceptionText({ name: 'Google Workspace', access_exceptions: [{ slug: 'example-cfo', name: 'Example CFO', reason: 'no_grant' }] }))
      .toBe('Not Example CFO until picked by name: "All agents" does not cover Google Workspace for them.')
    expect(accessExceptionText({ name: 'GitHub', access_exceptions: [] })).toBeNull()
  })
})
