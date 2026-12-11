// @vitest-environment jsdom
/**
 * obj 902617 — the request_secret form in a bot chat and the message box's
 * paste guard. Masked by default with a show/hide eye; Save posts the values to
 * the save route and nowhere else; after Save the form shows "Saved NAME ••••tail"
 * with Replace and Delete and the typed value is gone from the page; a name that
 * already holds a value says Replace; a login renders one field per entry; a
 * key typed in the message box is offered a secure save and swapped for a
 * [REDACTED:NAME] marker in the draft.
 */
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { act, useState } from 'react'
import type { ChatSecretRequestView } from '@operationkit/shared'
import { cleanup, click, render } from '../../test/render'

const { apiMock } = vi.hoisted(() => ({ apiMock: { get: vi.fn(), post: vi.fn(), del: vi.fn() } }))
vi.mock('../../lib/api', async () => {
  const actual = await vi.importActual<typeof import('../../lib/api')>('../../lib/api')
  return { ...actual, api: apiMock }
})

const { ChatSecretRequestPanel } = await import('./ChatSecretRequest')
const { PasteSecretGuard } = await import('./PasteSecretGuard')

const VALUE = 'apify_api_Zq81LmXv0PkW27sTt9RbYc4N'

function view(over: Partial<ChatSecretRequestView> = {}): ChatSecretRequestView {
  return {
    id: 5, agent_slug: 'gtm', workspace: 'growth', name: 'APIFY_API_TOKEN', label: 'Apify API token',
    description: 'Settings → Integrations in the Apify console.', kind: 'token',
    fields: [{ key: '', label: 'Value', sensitive: true, optional: false }],
    status: 'pending', store_names: ['APIFY_API_TOKEN'], existing: [], tail: null, saved_scope: null, origin: 'bot',
    created_at: '2026-12-08 10:00:00', resolved_at: null, ...over,
  }
}

async function type(el: Element | null, value: string) {
  if (!(el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement)) throw new Error('type: not an input')
  await act(async () => {
    const proto = el instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype
    Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value)
    el.dispatchEvent(new Event('input', { bubbles: true }))
  })
}
const button = (root: ParentNode, text: string) => Array.from(root.querySelectorAll('button')).find(b => b.textContent?.trim() === text) ?? null

function Harness({ initial }: { initial: ChatSecretRequestView }) {
  const [v, setV] = useState(initial)
  return <ChatSecretRequestPanel view={v} onChange={setV} />
}

beforeEach(() => { apiMock.get.mockReset(); apiMock.post.mockReset(); apiMock.del.mockReset() })
afterEach(cleanup)

describe('ChatSecretRequestPanel', () => {
  it('shows the label and help text, a masked field with a show/hide eye, Save and Cancel', async () => {
    const { container } = await render(<Harness initial={view()} />)
    expect(container.textContent).toContain('Apify API token')
    expect(container.textContent).toContain('Apify console')
    const input = container.querySelector('input#chat-secret-5-value') as HTMLInputElement
    expect(input.type).toBe('password')
    expect(input.getAttribute('autocomplete')).toBe('off')
    const eye = container.querySelector('button[aria-label^="Show"]')!
    await click(eye)
    expect(input.type).toBe('text')
    await click(container.querySelector('button[aria-label^="Hide"]'))
    expect(input.type).toBe('password')
    expect(button(container, 'Save')).toBeTruthy()
    expect(button(container, 'Cancel')).toBeTruthy()
  })

  it('Save posts the value to the save route only, then shows Saved with the masked tail and no value on the page', async () => {
    apiMock.post.mockResolvedValue({ request: view({ status: 'saved', tail: '••••Yc4N', saved_scope: 'workspace:growth' }) })
    const { container } = await render(<Harness initial={view()} />)
    await type(container.querySelector('input#chat-secret-5-value'), VALUE)
    await click(button(container, 'Save'))
    expect(apiMock.post).toHaveBeenCalledTimes(1)
    expect(apiMock.post).toHaveBeenCalledWith('/agent-chat/secret-requests/5/save', { values: { '': VALUE }, scope: 'workspace' })
    const saved = container.querySelector('[data-testid="chat-secret-saved"]')!
    expect(saved.textContent).toContain('APIFY_API_TOKEN')
    expect(saved.textContent).toContain('••••Yc4N')
    expect(container.innerHTML).not.toContain(VALUE)
    expect(button(container, 'Replace')).toBeTruthy()
    expect(button(container, 'Delete')).toBeTruthy()
  })

  it('Replace reopens the form; a name that already holds a value says Replace from the start', async () => {
    const { container } = await render(<Harness initial={view({ status: 'saved', tail: '••••Yc4N', saved_scope: 'workspace:growth' })} />)
    await click(button(container, 'Replace'))
    expect(container.querySelector('input#chat-secret-5-value')).toBeTruthy()
    expect(container.textContent).toContain('replaces the saved value')
    await cleanup()
    const again = await render(<Harness initial={view({ existing: ['APIFY_API_TOKEN'] })} />)
    expect(button(again.container, 'Replace')).toBeTruthy()
    expect(button(again.container, 'Save')).toBeNull()
  })

  it('Delete calls the delete route and shows it is gone', async () => {
    apiMock.del.mockResolvedValue({ request: view({ status: 'removed' }) })
    const { container } = await render(<Harness initial={view({ status: 'saved', tail: '••••Yc4N', saved_scope: 'workspace:growth' })} />)
    await click(button(container, 'Delete'))
    expect(apiMock.del).toHaveBeenCalledWith('/agent-chat/secret-requests/5/secret')
    expect(container.textContent).toContain('was deleted from the secrets store')
  })

  it('a login renders one field per entry; only the sensitive ones are masked; Save needs the required ones', async () => {
    const fields = [
      { key: 'URL', label: 'Site or login URL', sensitive: false, optional: true },
      { key: 'USERNAME', label: 'Username or email', sensitive: false, optional: false },
      { key: 'PASSWORD', label: 'Password', sensitive: true, optional: false },
    ]
    apiMock.post.mockResolvedValue({ request: view({ kind: 'login', fields, status: 'saved', store_names: ['ACME_USERNAME', 'ACME_PASSWORD'], name: 'ACME' }) })
    const { container } = await render(<Harness initial={view({ kind: 'login', name: 'ACME', label: 'Acme login', fields, store_names: ['ACME_URL', 'ACME_USERNAME', 'ACME_PASSWORD'] })} />)
    const user = container.querySelector('input#chat-secret-5-USERNAME') as HTMLInputElement
    const pass = container.querySelector('input#chat-secret-5-PASSWORD') as HTMLInputElement
    expect(user.type).toBe('text')
    expect(pass.type).toBe('password')
    await type(user, 'ops@acme.test')
    expect((button(container, 'Save') as HTMLButtonElement).disabled).toBe(true)
    await type(pass, 'hunter2-portal-pass')
    expect((button(container, 'Save') as HTMLButtonElement).disabled).toBe(false)
    await click(button(container, 'Save'))
    expect(apiMock.post).toHaveBeenCalledWith('/agent-chat/secret-requests/5/save', { values: { USERNAME: 'ops@acme.test', PASSWORD: 'hunter2-portal-pass' }, scope: 'workspace' })
    expect(container.innerHTML).not.toContain('hunter2-portal-pass')
  })

  it('Cancel closes the form through the cancel route', async () => {
    apiMock.post.mockResolvedValue({ request: view({ status: 'cancelled' }) })
    const { container } = await render(<Harness initial={view()} />)
    await click(button(container, 'Cancel'))
    expect(apiMock.post).toHaveBeenCalledWith('/agent-chat/secret-requests/5/cancel')
    expect(container.textContent).toContain('Closed without saving')
  })
})

describe('PasteSecretGuard (the bot chat message box)', () => {
  function Box() {
    const [text, setText] = useState(`here you go ghp_${'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8'}`)
    return <><PasteSecretGuard slug="gtm" threadId={null} text={text} onChangeText={setText} /><output data-testid="draft">{text}</output></>
  }

  it('offers a secure save for a pasted key and swaps it for a redaction marker in the draft', async () => {
    apiMock.post.mockResolvedValue({ saved: ['GITHUB_TOKEN'] })
    const { container } = await render(<Box />)
    expect(container.textContent).toContain('This looks like a key')
    await click(button(container, 'Save securely'))
    await click(button(container, 'Save'))
    expect(apiMock.post).toHaveBeenCalledWith('/agent-chat/agents/gtm/secret-requests', { name: 'GITHUB_TOKEN', value: 'ghp_' + 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8' })
    expect(container.querySelector('[data-testid="draft"]')!.textContent).toBe('here you go [REDACTED:GITHUB_TOKEN]')
    expect(container.textContent).toContain('Saved GITHUB_TOKEN securely')
  })

  it('stays quiet for ordinary text', async () => {
    const { container } = await render(<PasteSecretGuard slug="gtm" threadId={null} text="summarise the Q3 board deck" onChangeText={() => {}} />)
    expect(container.textContent).toBe('')
  })
})
