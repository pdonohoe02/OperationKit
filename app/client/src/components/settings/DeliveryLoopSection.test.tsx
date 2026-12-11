// @vitest-environment jsdom
//
// Settings → Full Auto → Delivery loop (obj 902598): shows off by default with
// the ships-off copy; the switch PUTs only { enabled }; Save PUTs the
// workspaces and exclusions; a bad GET body renders no controls. Fake data only.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { flushSync } from 'react-dom'
import { createRoot, type Root } from 'react-dom/client'
import { DeliveryLoopSection, type DeliveryLoopState } from './DeliveryLoopSection'

async function flush() {
  for (let i = 0; i < 6; i++) {
    await Promise.resolve()
    await new Promise(r => setTimeout(r, 0))
    flushSync(() => {})
  }
}

const { apiMock } = vi.hoisted(() => ({ apiMock: { get: vi.fn(), put: vi.fn() } }))
vi.mock('../../lib/api', () => ({ api: apiMock, ApiError: class extends Error {} }))

const STATE = (over: Partial<DeliveryLoopState> = {}): DeliveryLoopState => ({
  enabled: false,
  workspaces: ['operationkit'],
  excluded_prs: 'your-org/operationkit#645',
  fk_known: 'secret_versions:57',
  repo: 'your-org/operationkit',
  built_in_exclusions: ['your-org/operationkit#645'],
  recent: { deploys: [], audit: [] },
  ...over,
})

let root: Root
let host: HTMLDivElement
beforeEach(() => {
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  apiMock.get.mockReset()
  apiMock.put.mockReset()
})
afterEach(() => { root.unmount(); host.remove() })

const sw = () => host.querySelector<HTMLButtonElement>('button[role="switch"]')

describe('DeliveryLoopSection', () => {
  it('ships off, says what it never does, lists the built-in exclusions', async () => {
    apiMock.get.mockResolvedValue(STATE())
    flushSync(() => root.render(<DeliveryLoopSection />))
    await flush()
    expect(apiMock.get).toHaveBeenCalledWith('/admin/delivery-loop')
    expect(sw()?.getAttribute('aria-checked')).toBe('false')
    expect(host.querySelector('[data-testid="delivery-loop-ships-off"]')?.textContent).toContain('Off by default')
    expect(host.textContent).toContain('your-org/operationkit#645')
  })

  it('the switch sends only { enabled }', async () => {
    apiMock.get.mockResolvedValue(STATE())
    apiMock.put.mockResolvedValue(STATE({ enabled: true }))
    flushSync(() => root.render(<DeliveryLoopSection />))
    await flush()
    sw()!.click()
    await flush()
    expect(apiMock.put).toHaveBeenCalledTimes(1)
    expect(apiMock.put).toHaveBeenCalledWith('/admin/delivery-loop', { enabled: true })
    expect(sw()?.getAttribute('aria-checked')).toBe('true')
  })

  it('shows the last check, the per-PR reasons and the GitHub source (obj 902620)', async () => {
    apiMock.get.mockResolvedValue(STATE({
      enabled: true,
      last_tick: { at: '2026-12-08T03:00:00Z', enabled: true, cards: 1, github: { ok: true, source: 'admin_connection', source_label: "the loop admin's GitHub connection", at: '2026-12-08T03:00:00Z' } },
      status: [{ objective_id: 902551, repo: 'your-org/operationkit', pr_number: 1099, head_sha: 'c'.repeat(40), outcome: 'waiting', code: 'ci_pending', detail: 'gate running', checked_at: '2026-12-08T03:00:00Z' }],
    }))
    flushSync(() => root.render(<DeliveryLoopSection />))
    await flush()
    expect(host.querySelector('[data-testid="delivery-loop-last-tick"]')?.textContent).toContain('1 card ready')
    expect(host.querySelector('[data-testid="delivery-loop-github-ok"]')?.textContent).toContain("the loop admin's GitHub connection")
    const row = host.querySelector('[data-testid="delivery-loop-status-row"]')?.textContent ?? ''
    expect(row).toContain('Card #902551')
    expect(row).toContain('PR #1099')
    expect(row).toContain('waiting ci_pending')
    expect(row).toContain('gate running')
    expect(host.querySelector('[data-testid="delivery-loop-connect-github"]')).toBeNull()
  })

  it('scope missing: says what is needed and offers one Connect GitHub button', async () => {
    apiMock.get.mockResolvedValue(STATE({
      enabled: true,
      github_connect: { path: '/settings/integrations', needs: 'Contents: write and Pull requests: write' },
      last_tick: { at: '2026-12-08T03:00:00Z', enabled: true, cards: 1, github: { ok: false, code: 'github_scope_missing', needs: 'Contents: write and Pull requests: write', why: 'github_scope_missing: needs Contents: write and Pull requests: write.', at: '2026-12-08T03:00:00Z' } },
      status: [],
    }))
    flushSync(() => root.render(<DeliveryLoopSection />))
    await flush()
    const box = host.querySelector('[data-testid="delivery-loop-github-problem"]')?.textContent ?? ''
    expect(box).toContain('needs Contents: write and Pull requests: write')
    const links = host.querySelectorAll<HTMLAnchorElement>('[data-testid="delivery-loop-connect-github"]')
    expect(links).toHaveLength(1)
    expect(links[0].getAttribute('href')).toBe('/settings/integrations')
    expect(links[0].textContent).toBe('Connect GitHub')
  })

  it('credential missing on a card row (no tick yet) also offers Connect GitHub', async () => {
    apiMock.get.mockResolvedValue(STATE({
      enabled: true,
      last_tick: null,
      status: [{ objective_id: 7, repo: null, pr_number: 9, head_sha: null, outcome: 'waiting', code: 'github_credential_missing', detail: 'no usable GitHub credential: x', checked_at: '2026-12-08T03:00:00Z' }],
    }))
    flushSync(() => root.render(<DeliveryLoopSection />))
    await flush()
    expect(host.querySelector('[data-testid="delivery-loop-last-tick"]')?.textContent).toContain('No check since the server started')
    expect(host.querySelector('[data-testid="delivery-loop-github-problem"]')?.textContent).toContain('no GitHub access')
    expect(host.querySelector('[data-testid="delivery-loop-connect-github"]')).not.toBeNull()
  })

  it('host runner off: the deploy step says so in plain words (obj 902635)', async () => {
    apiMock.get.mockResolvedValue(STATE({
      enabled: true,
      last_tick: { at: '2026-12-08T03:00:00Z', enabled: true, cards: 0, github: null, deploy: { action: 'refused', code: 'host_runner_off', why: 'the host runner is off on this install, so the loop cannot start a deploy on the server', target: '4'.repeat(40), at: '2026-12-08T03:00:00Z' } },
      status: [],
    }))
    flushSync(() => root.render(<DeliveryLoopSection />))
    await flush()
    const box = host.querySelector('[data-testid="delivery-loop-host-runner-off"]')?.textContent ?? ''
    expect(box).toContain('the host runner is off on this install')
    expect(box).toContain('444444444444')
    expect(host.querySelector('[data-testid="delivery-loop-deploy"]')).toBeNull()
  })

  it('another deploy outcome is one status line with its code', async () => {
    apiMock.get.mockResolvedValue(STATE({
      enabled: true,
      last_tick: { at: '2026-12-08T03:00:00Z', enabled: true, cards: 0, github: null, deploy: { action: 'wait', code: 'cooldown', why: 'a deploy finished moments ago', target: null, at: '2026-12-08T03:00:00Z' } },
      status: [],
    }))
    flushSync(() => root.render(<DeliveryLoopSection />))
    await flush()
    expect(host.querySelector('[data-testid="delivery-loop-deploy"]')?.textContent).toContain('wait cooldown')
    expect(host.querySelector('[data-testid="delivery-loop-host-runner-off"]')).toBeNull()
  })

  it('the host deploy watcher: running with its last deploy, not installed, switched off (obj 902638)', async () => {
    const hw = { present: true, fresh: true, at: '2026-12-08T03:00:00Z', enabled: true, head: '5'.repeat(40), update_running: false, next_allowed_at: null, last: { deploy_id: 12, status: 'deployed', code: 'deployed', at: '2026-12-08T02:50:00Z' } }
    apiMock.get.mockResolvedValue(STATE({ enabled: true, last_tick: null, status: [], host_watcher: hw }))
    flushSync(() => root.render(<DeliveryLoopSection />))
    await flush()
    const line = host.querySelector('[data-testid="delivery-loop-host-watcher"]')?.textContent ?? ''
    expect(line).toContain('Host deploy watcher: running')
    expect(line).toContain('live 555555555555')
    expect(line).toContain('last deploy #12: deployed deployed')
    apiMock.get.mockResolvedValue(STATE({ enabled: true, last_tick: null, status: [], host_watcher: { ...hw, present: false } }))
    flushSync(() => root.render(<DeliveryLoopSection key="b" />))
    await flush()
    expect(host.querySelector('[data-testid="delivery-loop-host-watcher"]')?.textContent).toContain('not installed on this server yet')
    apiMock.get.mockResolvedValue(STATE({ enabled: true, last_tick: null, status: [], host_watcher: { ...hw, enabled: false } }))
    flushSync(() => root.render(<DeliveryLoopSection key="c" />))
    await flush()
    expect(host.querySelector('[data-testid="delivery-loop-host-watcher"]')?.textContent).toContain('LOOP_DEPLOY_WATCHER="off"')
  })

  it('a body that is not the loop state renders no switch', async () => {
    apiMock.get.mockResolvedValue({ label: 'Full Auto' })
    flushSync(() => root.render(<DeliveryLoopSection />))
    await flush()
    expect(sw()).toBeNull()
  })
})
