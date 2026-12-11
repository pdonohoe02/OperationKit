// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest'
import { act } from 'react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import type { Objective } from '@operationkit/shared'
import { cleanup, click, render } from '../test/render'

const card = {
  id: 200,
  title: 'Review uploaded report',
  status: 'review',
  workspace: 'example',
  session_id: 'sess-200',
  parent_id: null,
  updated_at: '2026-12-10T00:00:00Z',
} as unknown as Objective

const apiGet = vi.fn((url: string): Promise<unknown> => {
  if (url === '/objectives/200') return Promise.resolve(card)
  if (url === '/objectives/200/intel') {
    return Promise.resolve([
      {
        session_id: 'sess-200',
        ended_at: '2026-12-10T10:00:00Z',
        files_created: ['/kb/workspaces/example/notes/audit.md'],
        files_modified: ['app/client/src/preview/PreviewWorkspace.tsx'],
      },
    ])
  }
  if (url === '/objectives/200/uploads') {
    return Promise.resolve({
      files: [{ name: 'summary.txt', path: '/app/data/uploads/200/summary.txt' }],
    })
  }
  if (url.startsWith('/docs/file?path=')) {
    return Promise.resolve({ content: '# Audit Report\nEverything looks clean.' })
  }
  return Promise.resolve([])
})

vi.mock('../lib/api', () => ({
  api: { get: (url: string) => apiGet(url), post: () => Promise.resolve({}) },
}))
vi.mock('../hooks/useObjectives', () => ({
  useObjectives: () => ({
    objectives: [card],
    changeStatus: vi.fn(),
    createObjective: vi.fn(),
    updateObjective: vi.fn(),
    deleteObjective: vi.fn(),
  }),
}))
vi.mock('../hooks/useAgents', () => ({ useAgents: () => ({ labelOf: (s: string) => s }) }))
vi.mock('../context/AuthContext', () => ({ useAuth: () => ({ user: { id: 1, role: 'admin', username: 'admin' } }) }))
vi.mock('../components/SessionViewer', () => ({ SessionViewer: () => <div data-testid="session-viewer-stub" /> }))
vi.mock('../components/ObjectiveModal', () => ({ ObjectiveModal: () => null }))

const { PreviewWorkspace } = await import('./PreviewWorkspace')

const settle = () => act(async () => { await new Promise(r => setTimeout(r, 10)) })

describe('PreviewWorkspace wires FileRail onOpen (obj 902815)', () => {
  afterEach(async () => {
    await cleanup()
    apiGet.mockClear()
    vi.unstubAllGlobals()
  })

  it('clicking an uploaded file in FileRail opens FilePreviewModal with preview text and download link', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url === '/api/objectives/200/uploads/summary.txt') {
        return new Response('Uploaded summary contents', { status: 200 })
      }
      return new Response('', { status: 404 })
    }))

    await render(
      <MemoryRouter initialEntries={['/o/200']}>
        <Routes>
          <Route path="/o/:id" element={<PreviewWorkspace workspaces={['example' as never]} />} />
        </Routes>
      </MemoryRouter>,
    )
    await settle()

    const buttons = [...document.querySelectorAll('aside button')]
    const uploadBtn = buttons.find(b => b.textContent?.includes('summary.txt')) as HTMLButtonElement | undefined
    expect(uploadBtn).toBeTruthy()

    await click(uploadBtn!)
    await settle()

    const modal = document.querySelector('[data-testid="file-preview-modal"]')
    expect(modal).toBeTruthy()
    expect(modal!.textContent).toContain('summary.txt')
    expect(modal!.textContent).toContain('Attachment')
    expect(modal!.querySelector('[data-testid="file-preview-content"]')?.textContent).toContain('Uploaded summary contents')
    expect(modal!.querySelector('a[download="summary.txt"]')?.getAttribute('href')).toBe('/api/objectives/200/uploads/summary.txt?download=1')
  })

  it('clicking a created markdown file in FileRail loads KB preview and links to Memory', async () => {
    await render(
      <MemoryRouter initialEntries={['/o/200']}>
        <Routes>
          <Route path="/o/:id" element={<PreviewWorkspace workspaces={['example' as never]} />} />
        </Routes>
      </MemoryRouter>,
    )
    await settle()

    const mdBtn = [...document.querySelectorAll('aside button')].find(b => b.textContent?.includes('audit.md')) as HTMLButtonElement | undefined
    expect(mdBtn).toBeTruthy()

    await click(mdBtn!)
    await settle()

    const modal = document.querySelector('[data-testid="file-preview-modal"]')
    expect(modal).toBeTruthy()
    expect(modal!.textContent).toContain('audit.md')
    expect(modal!.textContent).toContain('Created')
    expect(modal!.querySelector('[data-testid="file-preview-content"]')?.textContent).toContain('Audit Report')
    expect(modal!.textContent).toContain('Open in Memory')
  })
})
