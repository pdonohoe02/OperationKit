// @vitest-environment jsdom
//
// obj 902605 — why the last run stopped, and an earlier run's log by session id.
import { describe, it, expect, afterEach, vi, beforeEach } from 'vitest'
import { act } from 'react'

const { apiMock } = vi.hoisted(() => ({ apiMock: { get: vi.fn() } }))
vi.mock('../../lib/api', () => ({ api: apiMock }))

import { RunPicker, runLabel, type CardRun } from './RunPicker'
import { cleanup, render } from '../../test/render'

const runs: CardRun[] = [
  { session_id: 'cc-7-run1', started_at: '2026-12-07T10:00:00Z', current: false, end_reason: 'oom', end_sentence: 'Stopped: ran out of memory (cap 12g).' },
  { session_id: 'cc-7-run2', started_at: '2026-12-07T11:00:00Z', current: true, end_reason: null, end_sentence: null },
]

async function settle() { await act(async () => { await new Promise(r => setTimeout(r, 0)) }) }

async function pick(select: HTMLSelectElement, value: string) {
  await act(async () => {
    select.value = value
    select.dispatchEvent(new Event('change', { bubbles: true }))
  })
  await settle()
}

describe('RunPicker', () => {
  beforeEach(() => { apiMock.get.mockReset() })
  afterEach(async () => { await cleanup() })

  it('labels each run with its own end reason', () => {
    expect(runLabel(runs[0], 0)).toBe('Run 1 · 2026-12-07 10:00 · stopped: ran out of memory (cap 12g).')
    expect(runLabel(runs[1], 1)).toBe('Run 2 · 2026-12-07 11:00 · current')
  })

  it('renders nothing for a one-run card that did not stop early', async () => {
    apiMock.get.mockResolvedValue({ sessions: [runs[1]] })
    const { container } = await render(<RunPicker objectiveId={7} working={false} />)
    await settle()
    expect(apiMock.get).toHaveBeenCalledWith('/objectives/7/sessions')
    expect(container.querySelector('[data-testid="run-picker"]')).toBeNull()
  })

  it('shows the stop sentence when the card is not working, and hides it while it works', async () => {
    apiMock.get.mockResolvedValue({ sessions: [runs[1]] })
    const stopped = await render(<RunPicker objectiveId={7} working={false} lastEndSentence="Stopped: ran out of memory (cap 12g)." />)
    await settle()
    expect(stopped.container.querySelector('[data-testid="run-stop-reason"]')?.textContent).toBe('Stopped: ran out of memory (cap 12g).')
    await cleanup()
    const working = await render(<RunPicker objectiveId={7} working lastEndSentence="Stopped: ran out of memory (cap 12g)." />)
    await settle()
    expect(working.container.querySelector('[data-testid="run-stop-reason"]')).toBeNull()
  })

  it('picking an earlier run loads ONLY that session\'s log', async () => {
    apiMock.get.mockImplementation(async (url: string) => {
      if (url === '/objectives/7/sessions') return { sessions: runs }
      if (url.startsWith('/objectives/7/output?session_id=cc-7-run1')) {
        return { messages: [
          { type: 'assistant', text: 'Building the client bundle.', timestamp: '2026-12-07T10:01:00Z' },
          { type: 'tool', toolName: 'Bash', timestamp: '2026-12-07T10:02:00Z' },
          { type: 'system', text: 'Session ended early. Stopped: ran out of memory (cap 12g).', timestamp: '2026-12-07T10:30:00Z' },
        ] }
      }
      throw new Error(`unexpected ${url}`)
    })
    const { container } = await render(<RunPicker objectiveId={7} working={false} />)
    await settle()
    const select = container.querySelector('select[aria-label="Run"]') as HTMLSelectElement
    expect(select).not.toBeNull()
    expect(Array.from(select.options).map(o => o.textContent)).toEqual([
      'All runs (live thread)',
      'Run 1 · 2026-12-07 10:00 · stopped: ran out of memory (cap 12g).',
      'Run 2 · 2026-12-07 11:00 · current',
    ])
    expect(container.querySelector('[data-testid="run-log"]')).toBeNull()
    await pick(select, 'cc-7-run1')
    expect(apiMock.get).toHaveBeenCalledWith('/objectives/7/output?session_id=cc-7-run1&limit=200')
    const log = container.querySelector('[data-testid="run-log"]')!
    expect(log.textContent).toContain('Building the client bundle.')
    expect(log.textContent).toContain('Bash')
    expect(log.textContent).toContain('Stopped: ran out of memory (cap 12g).')
    await pick(select, '')
    expect(container.querySelector('[data-testid="run-log"]')).toBeNull()
  })
})
