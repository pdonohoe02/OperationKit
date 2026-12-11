// @vitest-environment jsdom
/**
 * obj 902580 — a repo whose stored folder is missing on this server shows a red
 * warning (same style as the knowledge-folder one) with Edit path, and every
 * repo row menu has "Edit path". The server validates the path; its refusal is
 * shown and nothing changes. "Fix paths" calls the server fixer.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act } from 'react'
import type { WorkspaceRepo } from '@operationkit/shared'

const ACME = {
  slug: 'acme', name: 'Acme', short_label: 'AC', badge_color: null,
  vault_path: null, doc_read_roots: [], doc_write_roots: [], default_agent_pool: [],
  archived: false, sort_order: 0, created_at: '', updated_at: '',
}
const base = (over: Partial<WorkspaceRepo>): WorkspaceRepo => ({
  id: 1, workspace: 'acme', name: 'x', description: null, github: null, repo_path: null,
  stack: [], docs_path: 'docs/product', docs_enabled: false, created_at: '', ...over,
})
const GONE = base({ id: 7, name: 'example-website', repo_path: '/home/operator/projects/example-website-main', path_exists: false })
const FINE = base({ id: 8, name: 'crm', repo_path: '/home/operator/projects/crm', path_exists: true })
let reposResponse: WorkspaceRepo[] = []

vi.mock('../../hooks/useWorkspaces', () => ({
  useWorkspaces: () => ({
    workspaces: [ACME], slugs: [ACME.slug], loading: false, refresh: vi.fn(() => Promise.resolve()),
    labelOf: (s: string) => s, shortOf: (s: string) => s, badgeOf: () => null, agentPoolOf: () => [],
  }),
}))
vi.mock('../../hooks/useAgents', () => ({ useAgents: () => ({ slugs: [], loading: false, labelOf: (s: string) => s }) }))
vi.mock('../../context/AuthContext', () => ({
  useAuth: () => ({ user: { id: 1, username: 'owner', role: 'admin' }, loading: false }),
}))

const patch = vi.fn()
const post = vi.fn()
vi.mock('../../lib/api', () => ({
  api: {
    get: (p: string) => {
      if (p === '/admin/workspaces') return Promise.resolve([ACME])
      if (p === '/workspaces-config') return Promise.resolve({ workspaces: {} })
      if (p === '/admin/workspaces/acme/repos') return Promise.resolve(reposResponse)
      return Promise.resolve([])
    },
    post: (p: string, b?: unknown) => post(p, b),
    patch: (p: string, b: unknown) => patch(p, b),
    put: vi.fn(() => Promise.resolve({})),
    del: vi.fn(() => Promise.resolve({})),
  },
}))

import { WorkspacesTab } from './WorkspacesTab'

const flush = () => act(async () => { await new Promise(r => setTimeout(r, 0)) })

async function openAcme() {
  const { render, click } = await import('../../test/render')
  const r = await render(<WorkspacesTab />)
  const expand = Array.from(r.container.querySelectorAll('button[aria-expanded]')).find(b => b.textContent?.includes('Acme'))
  await click(expand ?? null)
  await flush()
  return r.container
}
async function typeInto(input: HTMLInputElement, value: string) {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!
    setter.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}
async function submit(form: HTMLFormElement) {
  await act(async () => { form.requestSubmit() })
  await flush()
}

describe('WorkspacesTab — repo paths (obj 902580)', () => {
  beforeEach(() => { patch.mockReset(); post.mockReset(); reposResponse = [GONE, FINE] })
  afterEach(async () => { const { cleanup } = await import('../../test/render'); await cleanup() })

  it('shows the red warning only on the repo whose folder is missing', async () => {
    const container = await openAcme()
    const warn = container.querySelector('[data-testid="repo-path-missing-7"]')
    expect(warn).toBeTruthy()
    expect(warn?.textContent).toContain('The stored folder for this repo does not exist on this server')
    expect(warn?.textContent).toContain('/home/operator/projects/example-website-main')
    expect(warn?.textContent).toContain('Edit path')
    expect(warn?.textContent).toContain('Fix paths')
    expect(container.querySelector('[data-testid="repo-path-missing-8"]')).toBeNull()
  })

  it('every repo row menu offers "Edit path"', async () => {
    const { click } = await import('../../test/render')
    const container = await openAcme()
    for (const name of ['example-website', 'crm']) {
      const trigger = container.querySelector(`[aria-label="Actions for ${name}"]`)
      await click(trigger)
      const menuId = trigger?.getAttribute('aria-controls')
      const menu = (menuId && document.getElementById(menuId)) || document
      const items = Array.from(menu.querySelectorAll<HTMLElement>('[role="menuitem"]')).map(m => m.textContent?.trim())
      expect(items).toContain('Edit path')
      await click(trigger)
    }
  })

  it('the warning\'s Edit path saves through the server and clears the warning', async () => {
    const { click } = await import('../../test/render')
    patch.mockResolvedValue({ ...GONE, repo_path: '/home/operator/projects/example-website-main', path_exists: true })
    const container = await openAcme()
    const btn = Array.from(container.querySelectorAll('[data-testid="repo-path-missing-7"] button')).find(b => b.textContent?.includes('Edit path'))
    await click(btn ?? null)
    const input = container.querySelector('#repo-path-7') as HTMLInputElement
    expect(input.value).toBe('/home/operator/projects/example-website-main')
    await typeInto(input, '/home/operator/projects/example-website-main')
    await submit(input.closest('form') as HTMLFormElement)
    expect(patch).toHaveBeenCalledWith('/admin/workspaces/acme/repos/7', { repo_path: '/home/operator/projects/example-website-main' })
    expect(container.querySelector('[data-testid="repo-path-missing-7"]')).toBeNull()
    expect(container.querySelector('#repo-path-7')).toBeNull()
    expect(container.textContent).toContain('/home/operator/projects/example-website-main')
  })

  it('a path the server refuses shows its message and keeps the form and the warning', async () => {
    const { click } = await import('../../test/render')
    patch.mockRejectedValue(new Error('/nope does not exist on this server. Nothing was saved.'))
    const container = await openAcme()
    const btn = Array.from(container.querySelectorAll('[data-testid="repo-path-missing-7"] button')).find(b => b.textContent?.includes('Edit path'))
    await click(btn ?? null)
    const input = container.querySelector('#repo-path-7') as HTMLInputElement
    await typeInto(input, '/nope')
    await submit(input.closest('form') as HTMLFormElement)
    expect(container.textContent).toContain('/nope does not exist on this server. Nothing was saved.')
    expect(container.querySelector('#repo-path-7')).toBeTruthy()
    expect(container.querySelector('[data-testid="repo-path-missing-7"]')).toBeTruthy()
  })

  it('Fix paths calls the server fixer and shows the returned list', async () => {
    const { click } = await import('../../test/render')
    post.mockResolvedValue({
      changed: [{ id: 7 }], skipped: [], workspaces_json: [],
      repos: [{ ...GONE, repo_path: '/home/operator/projects/example-website-main', path_exists: true }, FINE],
    })
    const container = await openAcme()
    const btn = Array.from(container.querySelectorAll('[data-testid="repo-path-missing-7"] button')).find(b => b.textContent?.includes('Fix paths'))
    await click(btn ?? null)
    await flush()
    expect(post).toHaveBeenCalledWith('/admin/workspaces/acme/repos/fix-paths', undefined)
    expect(container.querySelector('[data-testid="repo-path-missing-7"]')).toBeNull()
  })

  it('no Fix paths button for a missing path that is not a /home/operator leftover', async () => {
    reposResponse = [base({ id: 9, name: 'other', repo_path: '/srv/gone', path_exists: false })]
    const container = await openAcme()
    const warn = container.querySelector('[data-testid="repo-path-missing-9"]')
    expect(warn?.textContent).toContain('Edit path')
    expect(warn?.textContent).not.toContain('Fix paths')
  })
})
