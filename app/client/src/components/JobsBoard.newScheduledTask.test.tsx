import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { flushSync } from 'react-dom'
import type { StrategyJobInput } from '../hooks/useRoutines'

// obj 902559 — New scheduled task: no strategy, the workspace the person is in, and the time in their own zone.

vi.mock('./SessionViewer', () => ({ SessionViewer: () => null }))
const { NewScheduledTaskModal, scheduledTaskDefaultWorkspace, scheduledTaskCron } = await import('./JobsBoard')

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = false
async function settle() { for (let i = 0; i < 8; i++) await new Promise(r => setTimeout(r, 0)) }

const WS = [{ slug: 'example', name: 'Example' }, { slug: 'your-org', name: 'Example Growth' }, { slug: 'operationkit', name: 'Operation Kit' }]
let container: HTMLDivElement
let root: Root
let onCreate: ReturnType<typeof vi.fn<(input: StrategyJobInput) => Promise<{ ok: boolean }>>>
beforeEach(() => {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  onCreate = vi.fn(async () => ({ ok: true }))
})
afterEach(() => { flushSync(() => root.unmount()); container.remove(); document.body.innerHTML = '' })

async function mount(defaultWorkspace: string) {
  flushSync(() => root.render(
    <NewScheduledTaskModal workspaces={WS} defaultWorkspace={defaultWorkspace} routineClockTz="UTC" timeZone="America/New_York" onClose={() => {}} onCreate={onCreate} />,
  ))
  await settle()
}
const dialog = () => document.querySelector<HTMLElement>('[data-testid="new-scheduled-task-dialog"]')!
function setValue(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
  Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value)
  el.dispatchEvent(new Event('input', { bubbles: true }))
}
async function pick(label: string, option: string) {
  const trigger = dialog().querySelector<HTMLElement>(`[role="combobox"][aria-label="${label}"]`)!
  for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
    const Ctor = type.startsWith('pointer') ? (globalThis.PointerEvent ?? MouseEvent) : MouseEvent
    trigger.dispatchEvent(new Ctor(type, { bubbles: true, cancelable: true, button: 0 }))
  }
  await settle()
  Array.from(document.querySelectorAll<HTMLElement>('[role="option"]')).find(o => o.textContent?.trim() === option)!.click()
  await settle()
}

describe('scheduledTaskDefaultWorkspace', () => {
  const known = WS.map(w => w.slug)
  it('the page filter first, then the workspace the person is in, never the first in the list', () => {
    expect(scheduledTaskDefaultWorkspace('operationkit', 'your-org', known)).toBe('operationkit')
    expect(scheduledTaskDefaultWorkspace('all', 'your-org', known)).toBe('your-org')
    expect(scheduledTaskDefaultWorkspace('__server__', 'your-org', known)).toBe('your-org')
    expect(scheduledTaskDefaultWorkspace('all', 'all', known)).toBe('')
    expect(scheduledTaskDefaultWorkspace('all', 'gone', known)).toBe('')
  })
})

describe('NewScheduledTaskModal', () => {
  it('has no strategy field and no strategy wording', async () => {
    await mount('your-org')
    const text = dialog().textContent!
    expect(text).not.toMatch(/strategy/i)
    expect(dialog().querySelector('[aria-label="Owning strategy"]')).toBeNull()
    expect(dialog().querySelector('[aria-label="Workspace"]')!.textContent).toContain('Example Growth')
  })

  it('with no workspace to default to, asks for one instead of taking the first', async () => {
    await mount('')
    expect(dialog().querySelector('[aria-label="Workspace"]')!.textContent).toContain('Pick a workspace')
    expect(dialog().querySelector('[aria-label="Workspace"]')!.textContent).not.toContain('Example')
  })

  it('shows the time in the person\'s zone with UTC, and saves it on the routine clock', async () => {
    await mount('your-org')
    await pick('Schedule', 'Every weekday')
    setValue(dialog().querySelector<HTMLInputElement>('input[type="time"]')!, '21:00')
    await settle()
    expect(dialog().querySelector('[data-testid="schedule-preview"]')!.textContent).toBe('Weekdays at 9:00 PM (your time) / 02:00 UTC')
    setValue(dialog().querySelector<HTMLInputElement>('input[aria-label="Task name"]')!, 'Evening digest')
    setValue(dialog().querySelector<HTMLTextAreaElement>('textarea')!, 'Summarize the day.')
    await settle()
    Array.from(dialog().querySelectorAll('button')).find(b => b.textContent === 'Create scheduled task')!.click()
    await settle()
    expect(onCreate).toHaveBeenCalledTimes(1)
    const input = onCreate.mock.calls[0][0]
    expect(input).toMatchObject({ workspace: 'your-org', job_title: 'Evening digest', cadence: 'weekdays', hour: 2, minute: 0, days_of_week: [2, 3, 4, 5, 6] })
    expect(input).not.toHaveProperty('strategy_title')
    expect(input).not.toHaveProperty('strategy_objective_id')
  })

  it('a morning daily time converts without a day shift', async () => {
    await mount('example')
    await pick('Schedule', 'Daily')
    setValue(dialog().querySelector<HTMLInputElement>('input[type="time"]')!, '09:30')
    await settle()
    expect(dialog().querySelector('[data-testid="schedule-preview"]')!.textContent).toBe('Every day at 9:30 AM (your time) / 14:30 UTC')
  })
})

describe('scheduledTaskCron', () => {
  it('mirrors the server\'s cadence → cron', () => {
    const c = { hour: 2, minute: 0, dayOfWeek: 2, dayOfMonth: 3 }
    expect(scheduledTaskCron('daily', c)).toBe('0 2 * * *')
    expect(scheduledTaskCron('weekdays', c)).toBe('0 2 * * 1-5')
    expect(scheduledTaskCron('weekdays', { ...c, daysOfWeek: [6, 2, 3, 4, 5] })).toBe('0 2 * * 2,3,4,5,6')
    expect(scheduledTaskCron('weekly', c)).toBe('0 2 * * 2')
    expect(scheduledTaskCron('monthly', c)).toBe('0 2 3 * *')
    expect(scheduledTaskCron('hourly', c)).toBe('0 * * * *')
  })
})
