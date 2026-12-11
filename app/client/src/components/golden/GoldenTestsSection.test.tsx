// @vitest-environment jsdom
/**
 * obj 902573 — Golden tests on the System page: per model the latest run, each
 * case's result / score / cost / time, the diff against the last passing run,
 * the regression card link, Run now, the auto switch (off) and the caps.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { flushSync } from 'react-dom'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { GoldenTestsSection, changeText, type GoldenStatus } from './GoldenTestsSection'

const { apiMock } = vi.hoisted(() => ({
  apiMock: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), del: vi.fn() },
}))
vi.mock('../../lib/api', () => ({ api: apiMock }))

const STATUS: GoldenStatus = {
  auto_enabled: false,
  killed: false,
  caps: { run_usd: 5, day_usd: 15 },
  spent_today_usd: 0.4,
  set: { version: 1, cases: [
    { id: 'plan-card', title: 'Card planning stays on scope', what_it_checks: '' },
    { id: 'code-fix', title: 'Small code fix makes the test pass', what_it_checks: '' },
  ] },
  set_error: null,
  models: [{
    id: 'claude-example',
    label: 'Example Model',
    engine: 'claude',
    roles: ['default', 'reviewer', 'bot:helper'],
    running: false,
    version: 'served claude-example-20990101 · CLI 2.0.0',
    last_passing_run: { id: 7, started_at: '2099-01-01 10:00:00' },
    latest_run: {
      id: 9, status: 'failed', trigger: 'auto', reason: 'Model changed: the CLI changed from 1.0.0 to 2.0.0.',
      version: 'served claude-example-20990101 · CLI 2.0.0', golden_set_version: 1, cases_total: 2, cases_passed: 1,
      cost_usd: 0.4, tokens: 2000, latency_ms: 42000, capped_reason: null, error: null, regression: true, regression_card_id: 123,
      started_at: '2099-01-02 10:00:00',
      diff: { compare_run_id: 7, cost_delta_usd: 0.1, latency_delta_ms: 3000, cases: [
        { case_id: 'plan-card', before: { passed: true, score: 1 }, flipped: 'pass_to_fail', score_delta: -0.5, regressed: true },
        { case_id: 'code-fix', before: { passed: true, score: 1 }, flipped: null, score_delta: 0, regressed: false },
      ] },
      cases: [
        { case_id: 'plan-card', status: 'failed', passed: false, score: 0.5, cost_usd: 0.2, tokens: 1000, latency_ms: 20000, served_model: null, error: null,
          checks: [{ label: 'Has a Tests section', ok: false, required: true, detail: 'no "Tests" heading' }] },
        { case_id: 'code-fix', status: 'passed', passed: true, score: 1, cost_usd: 0.2, tokens: 1000, latency_ms: 22000, served_model: null, error: null, checks: [] },
      ],
    },
  }],
}

async function flush() {
  for (let i = 0; i < 8; i++) { await new Promise(r => setTimeout(r, 0)); flushSync(() => {}) }
}

describe('GoldenTestsSection', () => {
  let root: Root
  let host: HTMLDivElement
  beforeEach(() => {
    apiMock.get.mockReset().mockResolvedValue(STATUS)
    apiMock.post.mockReset().mockResolvedValue({ started: ['claude-example'] })
    apiMock.put.mockReset().mockResolvedValue({})
    host = document.createElement('div')
    document.body.appendChild(host)
    root = createRoot(host)
  })
  afterEach(() => {
    flushSync(() => root.unmount())
    host.remove()
  })
  const render = async () => {
    flushSync(() => root.render(<MemoryRouter><GoldenTestsSection /></MemoryRouter>))
    await flush()
  }

  it('shows the model, each case with result, score, cost and time, and what changed since the last pass', async () => {
    await render()
    const text = host.textContent ?? ''
    expect(apiMock.get).toHaveBeenCalledWith('/admin/golden')
    expect(text).toContain('Golden tests')
    expect(text).toContain('Example Model')
    expect(text).toContain('Used for: default, AI review, bot helper')
    expect(text).toContain('1 of 2 passed')
    expect(text).toContain('Card planning stays on scope')
    expect(text).toContain('Has a Tests section: no "Tests" heading')
    expect(text).toContain('was passing')
    expect(text).toContain('Compared with the last passing run #7')
    expect(text).toContain('Spent today: $0.40 of $15.00')
    const link = host.querySelector('a[href="/o/123"]')
    expect(link?.textContent).toBe('#123')
    expect(text).toContain('Nothing was switched or turned off automatically')
  })

  it('the auto switch is shown off, and says Run now always works', async () => {
    await render()
    const sw = host.querySelector('[role="switch"]')
    expect(sw?.getAttribute('aria-checked')).toBe('false')
    expect(host.textContent).toContain('Off by default')
  })

  it('Run now and Run this model call the API', async () => {
    await render()
    const buttons = [...host.querySelectorAll('button')]
    flushSync(() => buttons.find(b => b.textContent === 'Run now')!.click())
    await flush()
    expect(apiMock.post).toHaveBeenCalledWith('/admin/golden/run', {})
    flushSync(() => [...host.querySelectorAll('button')].find(b => b.textContent === 'Run this model')!.click())
    await flush()
    expect(apiMock.post).toHaveBeenCalledWith('/admin/golden/run', { model: 'claude-example' })
  })

  it('renders nothing for someone who is not an admin', async () => {
    apiMock.get.mockReset().mockRejectedValue(Object.assign(new Error('Forbidden'), { status: 403 }))
    await render()
    expect(host.textContent).toBe('')
  })

  it('changeText says plainly what changed', () => {
    expect(changeText(undefined)).toBe('')
    expect(changeText({ case_id: 'x', before: { passed: true, score: 1 }, flipped: 'pass_to_fail', score_delta: -1, regressed: true })).toBe('was passing')
    expect(changeText({ case_id: 'x', before: { passed: false, score: 0.5 }, flipped: 'fail_to_pass', score_delta: 0.5, regressed: false })).toBe('now passes')
    expect(changeText({ case_id: 'x', before: { passed: true, score: 1 }, flipped: null, score_delta: -0.25, regressed: true })).toBe('score −0.25')
    expect(changeText({ case_id: 'x', before: { passed: true, score: 1 }, flipped: null, score_delta: 0, regressed: false })).toBe('same')
  })
})
