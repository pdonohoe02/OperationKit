// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { cleanup, click, render } from '../../test/render'
import { Toaster, toast } from '../ui/Toaster'
import { LoopBulkCloseBar, LoopCloseControls, closeResultLine, useLoopCloseSelection } from './closeLoops'
import { LOOPS_CHANGED_EVENT } from './loops-api'

/* obj 902832 (L-27 A7): one-click Close with Undo, and bulk Close, for loops
   that are ready to close. The server decides which cards the close may mark
   done; the client sends close_review_cards and reports what came back. */

type Req = { url: string; method: string; body: Record<string, unknown> | null }
let requests: Req[] = []
let reply: (r: Req) => Response | null

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
const wait = (ms = 0) => act(async () => { await new Promise(r => setTimeout(r, ms)) })
const q = (id: string) => document.querySelector(`[data-testid="${id}"]`)
const all = (id: string) => [...document.querySelectorAll(`[data-testid="${id}"]`)]

beforeEach(() => {
  requests = []
  reply = () => null
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const r: Req = { url: String(url), method: init?.method ?? 'GET', body: init?.body ? JSON.parse(String(init.body)) : null }
    requests.push(r)
    return reply(r) ?? json(404, { error: 'not mocked' })
  }))
})

afterEach(async () => {
  await act(async () => { toast.dismiss() })
  await cleanup()
  vi.unstubAllGlobals()
})

const LOOPS = [
  { id: 12, ref: 'L-12', title: 'Knowledge base update' },
  { id: 13, ref: 'L-13', title: 'Billing export' },
]

function List() {
  const sel = useLoopCloseSelection()
  return (
    <>
      <LoopBulkCloseBar ids={LOOPS.map(l => l.id)} sel={sel} />
      {LOOPS.map(l => <LoopCloseControls key={l.id} loop={l} sel={sel} />)}
      <Toaster />
    </>
  )
}

describe('closeResultLine', () => {
  it('says what was marked done and what stayed open, with why', () => {
    expect(closeResultLine([1, 2], [])).toBe('2 cards marked done')
    expect(closeResultLine([1], [{ id: 9, title: 'x', reasons: ['its pull request is not merged'] }]))
      .toBe('1 card marked done · 1 card left open: #9 (its pull request is not merged)')
    expect(closeResultLine([], [])).toBeUndefined()
  })
})

describe('one-click Close', () => {
  it('closes the loop with its review cards, tells the badges, and Undo puts it back', async () => {
    reply = r => {
      if (r.method === 'POST' && r.url.endsWith('/loops/12/close')) return json(200, { ok: true, closed_cards: [501, 502], held_cards: [{ id: 503, title: 'Has a PR', reasons: ['its pull request is not merged'] }] })
      if (r.method === 'POST' && r.url.endsWith('/loops/12/undo-close')) return json(200, { ok: true, restored_cards: [501, 502] })
      return null
    }
    let fired = 0
    const onChange = () => { fired += 1 }
    window.addEventListener(LOOPS_CHANGED_EVENT, onChange)
    try {
      await render(<List />)
      await click(all('loop-close-one')[0])
      await wait(0)
      await wait(0)
      expect(requests.find(r => r.url.endsWith('/loops/12/close'))?.body).toEqual({ close_review_cards: true })
      expect(fired).toBe(1)
      const body = document.body.textContent ?? ''
      expect(body).toContain('Closed: L-12')
      expect(body).toContain('2 cards marked done')
      expect(body).toContain('#503 (its pull request is not merged)')
      const undo = [...document.querySelectorAll('button')].find(b => b.textContent === 'Undo')
      expect(undo).toBeTruthy()
      await click(undo!)
      await wait(0)
      await wait(0)
      expect(requests.some(r => r.method === 'POST' && r.url.endsWith('/loops/12/undo-close'))).toBe(true)
      expect(fired).toBe(2)
      expect(document.body.textContent).toContain('Close undone')
    } finally {
      window.removeEventListener(LOOPS_CHANGED_EVENT, onChange)
    }
  })

  it('a refused close says why and closes nothing else', async () => {
    reply = r => (r.url.endsWith('/loops/12/close') ? json(403, { error: 'Only the person who asked or a workspace admin can close this loop' }) : null)
    await render(<List />)
    await click(all('loop-close-one')[0])
    await wait(0)
    await wait(0)
    expect(document.body.textContent).toContain('Could not close L-12')
    expect(requests.filter(r => r.method === 'POST')).toHaveLength(1)
  })
})

describe('bulk Close', () => {
  it('shows the bar only once a loop is ticked, closes the ticked loops in one call, and Undo undoes each', async () => {
    reply = r => {
      if (r.method === 'POST' && r.url.endsWith('/loops/bulk-close')) return json(200, { ok: true, results: [
        { id: 12, ok: true, closed_cards: [501], held_cards: [] },
        { id: 13, ok: true, closed_cards: [], held_cards: [] },
      ] })
      if (r.method === 'POST' && /\/loops\/\d+\/undo-close$/.test(r.url)) return json(200, { ok: true, restored_cards: [] })
      return null
    }
    await render(<List />)
    expect(q('loop-bulk-close')).toBeNull()
    for (const box of all('loop-close-select')) await click(box)
    expect(q('loop-bulk-close-button')?.textContent).toBe('Close 2 selected')
    await click(q('loop-bulk-close-button'))
    await wait(0)
    await wait(0)
    expect(requests.find(r => r.url.endsWith('/loops/bulk-close'))?.body).toEqual({ ids: [12, 13], close_review_cards: true })
    expect(document.body.textContent).toContain('Closed 2 loops')
    expect(q('loop-bulk-close')).toBeNull()
    await click([...document.querySelectorAll('button')].find(b => b.textContent === 'Undo')!)
    await wait(0)
    await wait(0)
    expect(requests.filter(r => /undo-close$/.test(r.url)).map(r => r.url.match(/loops\/(\d+)/)![1])).toEqual(['12', '13'])
  })

  it('reports the loops the server did not close', async () => {
    reply = r => (r.url.endsWith('/loops/bulk-close') ? json(200, { ok: true, results: [
      { id: 12, ok: true, closed_cards: [], held_cards: [] },
      { id: 13, ok: false, code: 'forbidden', error: 'Only the person who asked or a workspace admin can close this loop' },
    ] }) : null)
    await render(<List />)
    for (const box of all('loop-close-select')) await click(box)
    await click(q('loop-bulk-close-button'))
    await wait(0)
    await wait(0)
    expect(document.body.textContent).toContain('Closed 1 loop')
    expect(document.body.textContent).toContain('1 loop not closed')
  })
})
