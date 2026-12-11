// @vitest-environment jsdom
/**
 * obj 902599 — the branding preview the setup bot leaves in the chat after
 * branding_from_website: name, swatches, logo thumbnails, env-locked fields,
 * and Apply. Nothing is saved before Apply (the admin's confirmation); a
 * different swatch can be picked first.
 */
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { act } from 'react'
import { cleanup, click, render } from '../../test/render'
import type { BrandingProposalView } from './BrandingProposal'

const { apiMock } = vi.hoisted(() => ({ apiMock: { get: vi.fn(), post: vi.fn() } }))
vi.mock('../../lib/api', async () => {
  const actual = await vi.importActual<typeof import('../../lib/api')>('../../lib/api')
  return { ...actual, api: apiMock }
})
vi.mock('../../hooks/useBranding', () => ({ invalidateBranding: vi.fn(async () => ({})) }))

const { ChatBrandingProposal } = await import('./BrandingProposal')

function view(over: Partial<BrandingProposalView> = {}): BrandingProposalView {
  return {
    id: '0123456789abcdef',
    url: 'https://exampleproject.example/',
    final_url: 'https://exampleproject.example/',
    status: 'pending',
    name: 'Example Project',
    name_source: 'og:site_name',
    accent: '#0a7cff',
    colors: [{ hex: '#0a7cff', source: 'theme-color in the page head' }, { hex: '#ff6a00', source: 'used 2 times in the site\'s CSS' }],
    logos: [{ slot: 'wordmark', ext: 'svg', bytes: 300, source: '<img> marked as the logo', source_url: 'https://exampleproject.example/logo.svg', url: '/api/branding/proposals/0123456789abcdef/asset/wordmark' }],
    notes: [],
    env_locked: [],
    current: { name: 'Operation Kit', accent: '#1084FE', logos_set: [] },
    ...over,
  }
}

const button = (root: ParentNode, text: string) => Array.from(root.querySelectorAll('button')).find(b => b.textContent?.trim() === text) ?? null

async function mount(v = view()) {
  apiMock.get.mockResolvedValue(v)
  const r = await render(<ChatBrandingProposal id={v.id} />)
  await act(async () => { await Promise.resolve() })
  return r
}

beforeEach(() => { apiMock.get.mockReset(); apiMock.post.mockReset() })
afterEach(async () => { await cleanup() })

describe('branding preview in chat', () => {
  it('shows the proposed name, swatches and logo, marked not saved yet', async () => {
    const r = await mount()
    expect(apiMock.get).toHaveBeenCalledWith('/branding/proposals/0123456789abcdef')
    const panel = r.container.querySelector('[data-testid="branding-proposal"]')!
    expect(panel.textContent).toContain('Example Project')
    expect(panel.textContent).toContain('Not saved yet')
    expect(panel.querySelectorAll('[role="radio"]')).toHaveLength(2)
    expect(panel.querySelector('img')!.getAttribute('src')).toBe('/api/branding/proposals/0123456789abcdef/asset/wordmark')
    expect(apiMock.post).not.toHaveBeenCalled()
  })

  it('Apply sends the picked accent and then shows Applied', async () => {
    const r = await mount()
    await click(r.container.querySelector('[aria-label^="#ff6a00"]'))
    apiMock.post.mockResolvedValue({ proposal: view({ status: 'applied', applied: { name: 'Example Project', accent: '#ff6a00', logos: ['wordmark'], skipped_env_locked: [], skipped: [] } }) })
    await click(button(r.container, 'Apply branding'))
    expect(apiMock.post).toHaveBeenCalledWith('/branding/proposals/0123456789abcdef/apply', { accent: '#ff6a00' })
    expect(r.container.textContent).toContain('Applied')
    expect(button(r.container, 'Apply branding')).toBeNull()
  })

  it('names env-locked fields', async () => {
    const r = await mount(view({ env_locked: ['name'] }))
    expect(r.container.textContent).toContain('set by the server (env-locked)')
  })
})
