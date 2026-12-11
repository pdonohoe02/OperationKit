// @vitest-environment jsdom
//
// obj 902591 — a connected Google account whose grant lacks a permission agents
// need (e.g. Forms) shows the reason and ONE "Add Google permission" button
// that re-runs the connector's own sign-in. A complete grant shows neither.
import { describe, it, expect, afterEach, vi } from 'vitest'
import type { ConnectorSummary } from '@operationkit/shared'
import { ConnectorCard, type ConnectorActions } from './ConnectorCard'
import { cleanup, click, render } from '../../test/render'

function google(reconnect: { label: string; reason: string } | null): ConnectorSummary {
  return {
    id: 'google-workspace', name: 'Google Workspace', description: 'd', products: [],
    connect: { kind: 'oauth', button_label: 'Sign in with Google' }, available: true, unavailable_reason: null, can_check: false,
    status: { state: 'connected', account: 'casey@example.com', details: [{ label: 'Needs permission', value: 'Forms' }], connected_at: null, checked_at: null, error: null, reconnect },
    access: { agents: null, workspaces: null }, auth_path: 'oauth_guided', oauth_setup: null, setup_guide: null, shared_app: null,
  } as ConnectorSummary
}

const actions = (): ConnectorActions => ({
  connect: vi.fn(async () => true), check: vi.fn(async () => {}), disconnect: vi.fn(async () => {}), saveAccess: vi.fn(async () => {}),
})

describe('ConnectorCard reconnect (obj 902591)', () => {
  afterEach(async () => { await cleanup() })

  it('shows the reason and an "Add Google permission" button that starts the sign-in', async () => {
    const a = actions()
    const { container } = await render(
      <ConnectorCard connector={google({ label: 'Add Google permission', reason: 'Agents cannot use Forms yet.' })} actions={a} agents={[]} workspaces={[]} />,
    )
    expect(container.textContent).toContain('Agents cannot use Forms yet.')
    const btn = Array.from(container.querySelectorAll('button')).find(b => b.textContent?.includes('Add Google permission'))
    expect(btn).toBeTruthy()
    await click(btn!)
    expect(a.connect).toHaveBeenCalledWith('google-workspace')
  })

  it('a complete grant shows no reconnect button', async () => {
    const { container } = await render(<ConnectorCard connector={google(null)} actions={actions()} agents={[]} workspaces={[]} />)
    expect(Array.from(container.querySelectorAll('button')).some(b => b.textContent?.includes('Add Google permission'))).toBe(false)
  })
})
