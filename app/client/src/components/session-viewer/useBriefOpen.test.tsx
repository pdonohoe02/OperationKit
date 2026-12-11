// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import type { Objective } from '@operationkit/shared'
import { cleanup, click, render } from '../../test/render'
import { briefOpenByDefault, useBriefOpen } from './useBriefOpen'

/* obj 902832: a card in review opens with its Brief showing, and the Brief has
   an ARTIFACT.md tab fed by the existing artifacts routes. */

vi.mock('./SpendPanel', () => ({ SpendPanel: () => null }))
const { BriefPanel } = await import('./BriefPanel')

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
const wait = (ms = 0) => act(async () => { await new Promise(r => setTimeout(r, ms)) })
let requests: string[] = []
let hasArtifact = true

beforeEach(() => {
  requests = []
  hasArtifact = true
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    const u = String(url)
    requests.push(u)
    if (u.endsWith('/objectives/7/artifacts')) return json(200, { objective_id: 7, status: 'review', truncated: false, entries: hasArtifact ? [{ path: 'ARTIFACT.md', size: 20, modified_at: 'x', kind: 'text' }] : [] })
    if (u.includes('/objectives/7/artifacts/file?path=ARTIFACT.md')) return json(200, { path: 'ARTIFACT.md', content: '# What shipped\n\nThe vendor list, 14 rows.', truncated: false })
    return json(404, { error: 'not mocked' })
  }))
})

afterEach(async () => {
  await cleanup()
  vi.unstubAllGlobals()
})

function Probe({ status }: { status: string }) {
  const [open, setOpen] = useBriefOpen(status)
  return <button data-testid="probe" data-open={String(open)} onClick={() => setOpen(!open)}>toggle</button>
}
const open = (c: HTMLElement) => c.querySelector('[data-testid="probe"]')!.getAttribute('data-open')

describe('the Brief is open by default on a review card', () => {
  it('only review opens it', () => {
    expect(briefOpenByDefault('review')).toBe(true)
    for (const s of ['working', 'queue', 'done', 'ai_review', 'cancelled', undefined]) expect(briefOpenByDefault(s)).toBe(false)
  })

  it('starts open in review and closed otherwise; a person can still close it', async () => {
    const a = await render(<Probe status="review" />)
    expect(open(a.container)).toBe('true')
    await click(a.container.querySelector('[data-testid="probe"]'))
    expect(open(a.container)).toBe('false')
    await a.rerender(<Probe status="review" />)
    expect(open(a.container)).toBe('false')
    const b = await render(<Probe status="working" />)
    expect(open(b.container)).toBe('false')
  })

  it('opens when the card arrives in review while the page is open', async () => {
    const a = await render(<Probe status="working" />)
    expect(open(a.container)).toBe('false')
    await a.rerender(<Probe status="review" />)
    expect(open(a.container)).toBe('true')
  })
})

describe('the ARTIFACT.md tab', () => {
  const card = { id: 7, title: 'A card', status: 'review', description: 'Find vendors', ai_review_verdict: null, ai_review_findings: null } as unknown as Objective
  const q = (c: HTMLElement, id: string) => c.querySelector(`[data-testid="${id}"]`)

  it('shows the artifact in place when the card has one', async () => {
    const { container } = await render(<BriefPanel objective={card} reviews={[]} prs={[]} />)
    await wait(0)
    expect(q(container, 'brief-tab-artifact')?.textContent).toBe('ARTIFACT.md')
    expect(q(container, 'artifact-preview')).toBeNull()
    expect(requests.some(u => u.includes('/artifacts/file'))).toBe(false)
    await click(q(container, 'brief-tab-artifact'))
    await wait(0)
    expect(q(container, 'artifact-preview')?.textContent).toContain('The vendor list, 14 rows.')
    expect(q(container, 'brief-tab-artifact')?.getAttribute('aria-selected')).toBe('true')
    await click(q(container, 'brief-tab-brief'))
    expect(q(container, 'artifact-preview')).toBeNull()
    expect(container.textContent).toContain('Find vendors')
  })

  it('shows no tabs when the card has no ARTIFACT.md', async () => {
    hasArtifact = false
    const { container } = await render(<BriefPanel objective={card} reviews={[]} prs={[]} />)
    await wait(0)
    expect(q(container, 'brief-tabs')).toBeNull()
    expect(container.textContent).toContain('Find vendors')
  })
})
