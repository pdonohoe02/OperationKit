// @vitest-environment jsdom
//
// obj 902603 — Settings → Secrets → Shared → Agent env access:
//   1. Lists the enforce-mode env allow list and the mode (names only).
//   2. "Asked for but not allowed" turns denied-env telemetry into one-click Allow.
//   3. The form adds an entry; the trash button removes one (existing routes).
//   4. A load / save error shows as an alarm, never a crash.
//   5. No secret value is ever rendered.
//   6. While the secrets broker (session_secret_access) is off, the page and the
//      Bot access dialog show the amber notice with a working toggle; on, hidden.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { flushSync } from 'react-dom'
import { createRoot, type Root } from 'react-dom/client'

async function flush() {
  for (let i = 0; i < 6; i++) {
    await Promise.resolve()
    await new Promise(r => setTimeout(r, 0))
    flushSync(() => {})
    await Promise.resolve()
  }
}

function setValue(node: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const tracker = (node as any)._valueTracker
  node.value = value
  if (tracker) tracker.setValue('')
  node.dispatchEvent(new Event('input', { bubbles: true }))
}

const VALUE = 'sk_live_value_that_must_never_render_42'

const { apiMock, ApiErrorMock, state } = vi.hoisted(() => {
  class ApiErrorMock extends Error {
    status: number
    constructor(message: string, status = 500) { super(message); this.status = status }
  }
  const state = {
    brokerEnabled: false as boolean | undefined,
    envPolicyFails: false,
    allowFails: false,
    allowlist: [] as any[],
  }
  const row = (id: number, key: string, scopeType: string, workspace: string | null) => ({
    id, key, scopeType, workspace, userId: null, serviceOnly: false,
    version: 1, createdBy: 1, updatedBy: 1, createdAt: '2026-11-01 10:00:00', updatedAt: '2026-11-02 10:00:00',
    description: null, lastUsedAt: null,
  })
  const apiMock = {
    get: vi.fn((url: string) => {
      if (url === '/secrets/principals') return Promise.resolve({ organizations: [{ slug: 'operationkit', name: 'OperationKit' }], users: [{ id: 1, username: 'operator' }], canUseGlobal: true })
      if (url === '/secrets/bot-access') {
        return Promise.resolve({
          source: 'settings', policy: {}, blocked_keys: [],
          ...(state.brokerEnabled === undefined ? {} : { broker_enabled: state.brokerEnabled }),
        })
      }
      if (url.startsWith('/secrets/env-policy')) {
        if (state.envPolicyFails) return Promise.reject(new ApiErrorMock('Global admin role required', 403))
        return Promise.resolve({
          mode: 'enforce',
          allowlist: structuredClone(state.allowlist),
          report: {
            mode: 'enforce', sinceDays: 30, suggestions: { cto: ['APIFY_API_TOKEN'] },
            rows: [
              { agent: 'cto', key: 'APIFY_API_TOKEN', sessions: 2, uses: 3, lastSeenAt: '2026-12-06 10:00:00', withheldSessions: 2 },
              // already covered by a `*` entry → not suggested
              { agent: 'cto', key: 'EXA_API_KEY', sessions: 1, uses: 1, lastSeenAt: '2026-12-06 10:00:00', withheldSessions: 1 },
            ],
          },
        })
      }
      if (url.startsWith('/secrets/audit')) return Promise.resolve({ entries: [], nextBeforeId: null })
      if (url.startsWith('/secrets/rotation-flags')) return Promise.resolve([])
      if (url.startsWith('/secrets')) return Promise.resolve([row(1, 'STRIPE_KEY', 'global', null)])
      return Promise.resolve(null)
    }),
    post: vi.fn((url: string, body: any) => {
      if (url === '/secrets/env-policy/allowlist') {
        if (state.allowFails) return Promise.reject(new ApiErrorMock('key must be an environment variable name', 400))
        state.allowlist.push({ id: state.allowlist.length + 10, ...body, createdBy: 1, createdAt: '2026-12-07 10:00:00' })
        return Promise.resolve({ changed: true, allowlist: structuredClone(state.allowlist) })
      }
      return Promise.resolve({})
    }),
    patch: vi.fn(() => Promise.resolve({})),
    put: vi.fn((url: string, body: any) => {
      if (url === '/secrets/session-broker') {
        state.brokerEnabled = !!body.enabled
        return Promise.resolve({ enabled: state.brokerEnabled })
      }
      return Promise.resolve({})
    }),
    del: vi.fn((url: string, body?: any) => {
      if (url === '/secrets/env-policy/allowlist') {
        state.allowlist = state.allowlist.filter(e => !(e.subjectType === body.subjectType && e.subject === body.subject && e.key === body.key))
        return Promise.resolve({ changed: true, allowlist: structuredClone(state.allowlist) })
      }
      return Promise.resolve({})
    }),
  }
  return { apiMock, ApiErrorMock, state }
})

vi.mock('../lib/api', () => ({ api: apiMock, ApiError: ApiErrorMock }))
vi.mock('../context/AuthContext', () => ({ useAuth: () => ({ user: { id: 1, role: 'admin', username: 'operator' } }) }))
vi.mock('./ui', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./ui')>()),
  Modal: ({ children }: { children: React.ReactNode }) => <div role="dialog">{children}</div>,
  useConfirm: () => ({ confirm: vi.fn(() => Promise.resolve(true)), confirmDialog: null }),
}))

import { SecretsPage } from './SecretsPage'
import { BotAccessModal } from './secrets/BotAccessModal'

let container: HTMLElement
let root: Root

async function render(node: React.ReactNode) {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  flushSync(() => root.render(node))
  await flush()
}

const section = () => container.querySelector('[data-testid="agent-env-access"]') as HTMLElement
const buttonIn = (el: ParentNode, label: string) =>
  Array.from(el.querySelectorAll('button')).find(b => b.textContent?.trim() === label || b.getAttribute('aria-label') === label) as HTMLButtonElement | undefined

beforeEach(() => {
  state.brokerEnabled = false
  state.envPolicyFails = false
  state.allowFails = false
  state.allowlist = [
    { id: 1, subjectType: 'agent', subject: '*', key: 'EXA_API_KEY', createdBy: 1, createdAt: '2026-12-01 10:00:00' },
    { id: 2, subjectType: 'skill', subject: 'lead-enrich', key: 'HUNTER_API_KEY', createdBy: 1, createdAt: '2026-12-01 10:00:00' },
  ]
  apiMock.post.mockClear()
  apiMock.put.mockClear()
  apiMock.del.mockClear()
})

afterEach(() => {
  flushSync(() => root?.unmount())
  container?.remove()
})

describe('Agent env access section (obj 902603)', () => {
  it('lists the mode and the allow list, names only', async () => {
    await render(<SecretsPage embedded />)
    const s = section()
    expect(s).toBeTruthy()
    expect(container.querySelector('#agent-env-access')).toBeTruthy()
    expect(container.textContent).toContain('Agent env access')
    expect(container.textContent).toContain('Enforce')
    const rows = Array.from(s.querySelectorAll('[data-testid="env-allow-row"]')).map(r => r.textContent)
    expect(rows).toHaveLength(2)
    expect(rows[0]).toContain('EXA_API_KEY')
    expect(rows[0]).toContain('every agent')
    expect(rows[1]).toContain('HUNTER_API_KEY')
    expect(rows[1]).toContain('skill lead-enrich')
  })

  it('suggests what agents asked for and were denied; Allow POSTs that entry', async () => {
    await render(<SecretsPage embedded />)
    const sug = section().querySelector('[data-testid="env-suggestions"]') as HTMLElement
    expect(sug.textContent).toContain('agent cto asked for APIFY_API_TOKEN 3 times in 30 days')
    // EXA_API_KEY is already covered by the `*` entry
    expect(sug.textContent).not.toContain('EXA_API_KEY')
    flushSync(() => buttonIn(sug, 'Allow APIFY_API_TOKEN for agent cto')!.click())
    await flush()
    expect(apiMock.post).toHaveBeenCalledWith('/secrets/env-policy/allowlist', { subjectType: 'agent', subject: 'cto', key: 'APIFY_API_TOKEN' })
    // now allowed: listed, and gone from the suggestions
    expect(Array.from(section().querySelectorAll('[data-testid="env-allow-row"]')).some(r => r.textContent?.includes('APIFY_API_TOKEN'))).toBe(true)
    expect(section().querySelector('[data-testid="env-suggestions"]')).toBeNull()
  })

  it('the form adds an entry through the existing route', async () => {
    await render(<SecretsPage embedded />)
    flushSync(() => setValue(container.querySelector('[data-testid="env-allow-subject"]') as HTMLInputElement, 'general'))
    flushSync(() => setValue(container.querySelector('[data-testid="env-allow-key"]') as HTMLInputElement, 'FIRECRAWL_API_KEY'))
    flushSync(() => (container.querySelector('[data-testid="env-allow-form"]') as HTMLFormElement).dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })))
    await flush()
    expect(apiMock.post).toHaveBeenCalledWith('/secrets/env-policy/allowlist', { subjectType: 'agent', subject: 'general', key: 'FIRECRAWL_API_KEY' })
    expect(section().textContent).toContain('FIRECRAWL_API_KEY')
    expect((container.querySelector('[data-testid="env-allow-key"]') as HTMLInputElement).value).toBe('')
  })

  it('an empty form is refused locally, without a request', async () => {
    await render(<SecretsPage embedded />)
    flushSync(() => (container.querySelector('[data-testid="env-allow-form"]') as HTMLFormElement).dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })))
    await flush()
    expect(apiMock.post).not.toHaveBeenCalled()
    expect(section().querySelector('[data-testid="env-access-error"]')).toBeTruthy()
  })

  it('remove DELETEs the entry with its body', async () => {
    await render(<SecretsPage embedded />)
    flushSync(() => buttonIn(section(), 'Remove HUNTER_API_KEY for skill lead-enrich')!.click())
    await flush()
    expect(apiMock.del).toHaveBeenCalledWith('/secrets/env-policy/allowlist', { subjectType: 'skill', subject: 'lead-enrich', key: 'HUNTER_API_KEY' })
    expect(section().textContent).not.toContain('HUNTER_API_KEY')
  })

  it('shows a save error from the server', async () => {
    state.allowFails = true
    await render(<SecretsPage embedded />)
    flushSync(() => setValue(container.querySelector('[data-testid="env-allow-subject"]') as HTMLInputElement, 'general'))
    flushSync(() => setValue(container.querySelector('[data-testid="env-allow-key"]') as HTMLInputElement, 'bad name'))
    flushSync(() => (container.querySelector('[data-testid="env-allow-form"]') as HTMLFormElement).dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })))
    await flush()
    expect(section().querySelector('[data-testid="env-access-error"]')!.textContent).toContain('key must be an environment variable name')
  })

  it('shows a load error instead of crashing', async () => {
    state.envPolicyFails = true
    await render(<SecretsPage embedded />)
    expect(section().querySelector('[data-testid="env-access-load-error"]')!.textContent).toContain('Global admin role required')
  })

  it('never renders a secret value', async () => {
    // even if a value somehow reached the client, nothing in this section reads one
    await render(<SecretsPage embedded />)
    expect(container.textContent).not.toContain(VALUE)
    expect(section().querySelectorAll('input[type="password"]').length).toBe(0)
  })
})

describe('Secrets broker off warning (obj 902603)', () => {
  it('flag off: amber notice on the page; Turn on PUTs the switch and the notice goes', async () => {
    state.brokerEnabled = false
    await render(<SecretsPage embedded />)
    const notice = container.querySelector('[data-testid="broker-off-notice"]') as HTMLElement
    expect(notice).toBeTruthy()
    expect(notice.textContent).toContain("Cards can't use bot access until the secrets broker is on")
    flushSync(() => (notice.querySelector('[data-testid="broker-turn-on"]') as HTMLButtonElement).click())
    await flush()
    expect(apiMock.put).toHaveBeenCalledWith('/secrets/session-broker', { enabled: true })
    expect(container.querySelector('[data-testid="broker-off-notice"]')).toBeNull()
    expect(container.querySelector('[data-testid="broker-switch"]')!.textContent).toContain('on')
  })

  it('flag on: no notice', async () => {
    state.brokerEnabled = true
    await render(<SecretsPage embedded />)
    expect(container.querySelector('[data-testid="broker-off-notice"]')).toBeNull()
    expect(buttonIn(container, 'Turn secrets broker off')).toBeTruthy()
  })

  it('older server (no broker_enabled field): no notice, no toggle', async () => {
    state.brokerEnabled = undefined
    await render(<SecretsPage embedded />)
    expect(container.querySelector('[data-testid="broker-off-notice"]')).toBeNull()
    expect(container.querySelector('[data-testid="broker-toggle"]')).toBeNull()
  })

  const secret = {
    id: 1, key: 'STRIPE_KEY', scopeType: 'global', workspace: null, userId: null, serviceOnly: false,
    version: 1, createdBy: 1, updatedBy: 1, createdAt: '', updatedAt: '', description: null, lastUsedAt: null,
  } as any

  it('Bot access dialog: notice when the broker is off, hidden when on, and Save still PUTs the same body', async () => {
    const onTurnOn = vi.fn(() => Promise.resolve())
    await render(<BotAccessModal secret={secret} entry={null} organizations={[]} brokerEnabled={false} onTurnOnBroker={onTurnOn} onClose={() => {}} onSaved={() => {}} />)
    const notice = container.querySelector('[data-testid="broker-off-notice"]') as HTMLElement
    expect(notice.textContent).toContain("Cards can't use bot access until the secrets broker is on")
    flushSync(() => (notice.querySelector('[data-testid="broker-turn-on"]') as HTMLButtonElement).click())
    await flush()
    expect(onTurnOn).toHaveBeenCalledTimes(1)
    flushSync(() => setValue(container.querySelector('[data-testid="bot-access-hosts"]') as HTMLTextAreaElement, 'api.stripe.com'))
    flushSync(() => (container.querySelector('[data-testid="bot-access-modal"]') as HTMLFormElement).dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })))
    await flush()
    expect(apiMock.put).toHaveBeenCalledWith('/secrets/bot-access/STRIPE_KEY', { hosts: ['api.stripe.com'], workspaces: [] })
    flushSync(() => root.unmount())
    container.remove()

    await render(<BotAccessModal secret={secret} entry={null} organizations={[]} brokerEnabled onClose={() => {}} onSaved={() => {}} />)
    expect(container.querySelector('[data-testid="broker-off-notice"]')).toBeNull()
  })
})
