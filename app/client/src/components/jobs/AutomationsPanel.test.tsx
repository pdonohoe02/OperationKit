import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { flushSync } from 'react-dom'
import type { AutomationFolder, AutomationItem, AutomationSourceState } from '../../../../shared/automations'
import { AutomationsPanel, type AutomationsPanelProps } from './AutomationsPanel'
import { Toaster } from '../ui/Toaster'

// obj 902559 — the Workflows tab: every automation, folders, paused rows muted, active first.

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = false
const TZ = 'America/New_York'

function item(over: Partial<AutomationItem> & Pick<AutomationItem, 'id' | 'name'>): AutomationItem {
  return {
    kind: 'scheduled-task', description: 'Files a card.', workspace: 'your-org',
    schedule: { cron: '0 14 * * *', cron_tz: 'UTC', interval_ms: null, text: '0 14 * * *', next_fire_at: '2026-12-08T14:00:00.000Z' },
    next_run_at: null, status: 'paused', status_reason: 'paused by an admin', last_run: null, in_flight: 0, source: 'routines',
    folder_id: null, action: { type: 'card', detail: null }, routine_id: 1, flow_id: null, ...over,
  }
}
const FOLDER: AutomationFolder = { id: 7, workspace: null, name: 'Reporting', sort_order: 0, created_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-01T00:00:00Z' }
const EMPTY_FOLDER: AutomationFolder = { ...FOLDER, id: 8, name: 'Later' }

async function settle() { for (let i = 0; i < 8; i++) await new Promise(r => setTimeout(r, 0)) }

let container: HTMLDivElement
let root: Root
let handlers: Pick<AutomationsPanelProps, 'onOpen' | 'onCreateFolder' | 'onRenameFolder' | 'onDeleteFolder' | 'onMove'>
beforeEach(() => {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  handlers = {
    onOpen: vi.fn(),
    onCreateFolder: vi.fn(async () => ({ ok: true })),
    onRenameFolder: vi.fn(async () => ({ ok: true })),
    onDeleteFolder: vi.fn(async () => ({ ok: true })),
    onMove: vi.fn(async () => ({ ok: true })),
  }
})
afterEach(() => { flushSync(() => root.unmount()); container.remove(); document.body.innerHTML = '' })

async function mount(items: AutomationItem[], folders: AutomationFolder[] = [], sources: AutomationSourceState[] = []) {
  flushSync(() => root.render(<><Toaster /><AutomationsPanel items={items} folders={folders} sources={sources} loading={false} labelOf={s => s} timeZone={TZ} {...handlers} /></>))
  await settle()
}
const q = (sel: string) => container.querySelector<HTMLElement>(sel)
const rowIds = (scope: string) => Array.from(container.querySelectorAll(`[data-testid="${scope}-rows"] [data-testid^="automation-row-"]`)).map(r => r.getAttribute('data-testid')!.replace('automation-row-', ''))
function typeInto(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
  setter.call(input, value)
  input.dispatchEvent(new Event('input', { bubbles: true }))
}

describe('AutomationsPanel', () => {
  it('lists active first, mutes paused rows and badges each status', async () => {
    await mount([
      item({ id: 'routine:2', name: 'A paused task' }),
      item({ id: 'routine:3', name: 'Z active task', status: 'active', status_reason: null, next_run_at: '2026-12-08T14:00:00.000Z' }),
      item({ id: 'routine:4', name: 'B auto-paused', status: 'auto-paused', status_reason: 'auto-paused after 5 failures' }),
    ])
    expect(rowIds('folder-unfiled')).toEqual(['routine:3', 'routine:2', 'routine:4'])
    const active = q('[data-testid="automation-row-routine:3"]')!
    const paused = q('[data-testid="automation-row-routine:2"]')!
    expect(active.getAttribute('data-status')).toBe('active')
    expect(active.className).not.toContain('opacity-60')
    expect(paused.className).toContain('opacity-60')
    expect(active.querySelector('[data-testid="automation-status"]')!.textContent).toBe('Active')
    expect(paused.querySelector('[data-testid="automation-status"]')!.textContent).toBe('Paused')
    expect(q('[data-testid="automation-row-routine:4"] [data-testid="automation-status"]')!.textContent).toBe('Auto-paused')
    // Why it is not active, and the schedule in local time with UTC.
    expect(paused.textContent).toContain('paused by an admin')
    expect(active.textContent).toContain('Every day at 9:00 AM (your time) / 14:00 UTC')
    expect(active.textContent).toContain('9:00 AM')
  })

  it('a server-wide row says Server; a missing source says "not available on this install"', async () => {
    await mount(
      [item({ id: 'service:state-poller', name: 'State poller', kind: 'background-service', workspace: null, status: 'active', schedule: { cron: null, cron_tz: null, interval_ms: 3000, text: 'Every 3 seconds', next_fire_at: null } })],
      [],
      [{ source: 'host-schedules', available: false, note: 'Not available on this install: the host has not written its schedule list yet.' }],
    )
    expect(q('[data-testid="automation-row-service:state-poller"]')!.textContent).toContain('Server')
    expect(q('[data-testid="automation-row-service:state-poller"]')!.textContent).toContain('Every 3 seconds')
    expect(q('[data-testid="source-unavailable-host-schedules"]')!.textContent).toContain('Not available on this install')
  })

  it('groups rows in folders with counts; a folder collapses and expands', async () => {
    await mount([
      item({ id: 'routine:1', name: 'Weekly report', folder_id: 7, status: 'active', status_reason: null }),
      item({ id: 'routine:2', name: 'Monthly report', folder_id: 7 }),
      item({ id: 'routine:3', name: 'Loose task' }),
    ], [FOLDER, EMPTY_FOLDER])
    expect(q('[data-testid="folder-7-count"]')!.textContent).toBe('2 · 1 active')
    expect(q('[data-testid="folder-8-count"]')!.textContent).toBe('0 · 0 active')
    expect(q('[data-testid="folder-unfiled-count"]')!.textContent).toBe('1 · 0 active')
    expect(rowIds('folder-7')).toEqual(['routine:1', 'routine:2'])
    q('[data-testid="folder-7-toggle"]')!.click()
    await settle()
    expect(q('[data-testid="folder-7-rows"]')).toBeNull()
    expect(q('[data-testid="folder-7-toggle"]')!.getAttribute('aria-expanded')).toBe('false')
    q('[data-testid="folder-7-toggle"]')!.click()
    await settle()
    expect(rowIds('folder-7')).toHaveLength(2)
  })

  it('New folder creates one by name', async () => {
    await mount([item({ id: 'routine:1', name: 'T' })])
    q('[data-testid="new-folder-button"]')!.click()
    await settle()
    const input = q('[data-testid="folder-name-editor"] input') as HTMLInputElement
    typeInto(input, 'Reporting')
    await settle()
    ;(q('[data-testid="folder-name-editor"]') as HTMLFormElement).requestSubmit()
    await settle()
    expect(handlers.onCreateFolder).toHaveBeenCalledWith('Reporting')
    expect(q('[data-testid="folder-name-editor"]')).toBeNull()
  })

  it('renames a folder inline', async () => {
    await mount([], [FOLDER])
    q('[data-testid="folder-7-rename"]')!.click()
    await settle()
    const input = q('[data-testid="folder-7"] [data-testid="folder-name-editor"] input') as HTMLInputElement
    expect(input.value).toBe('Reporting')
    typeInto(input, 'Weekly reports')
    await settle()
    ;(q('[data-testid="folder-7"] [data-testid="folder-name-editor"]') as HTMLFormElement).requestSubmit()
    await settle()
    expect(handlers.onRenameFolder).toHaveBeenCalledWith(7, 'Weekly reports')
  })

  it('deletes an empty folder; a non-empty one shows the server\'s plain message', async () => {
    await mount([], [EMPTY_FOLDER])
    q('[data-testid="folder-8-delete"]')!.click()
    await settle()
    expect(handlers.onDeleteFolder).toHaveBeenCalledWith(8)

    handlers.onDeleteFolder = vi.fn(async () => ({ ok: false, error: 'This folder still has 2 automations in it. Move them out first, then delete the folder.' }))
    await mount([item({ id: 'routine:1', name: 'A', folder_id: 7 }), item({ id: 'routine:2', name: 'B', folder_id: 7 })], [FOLDER])
    q('[data-testid="folder-7-delete"]')!.click()
    await settle()
    expect(handlers.onDeleteFolder).toHaveBeenCalledWith(7)
    expect(document.body.textContent).toContain('Move them out first, then delete the folder.')
  })

  it('moves an automation into a folder and back out from its menu', async () => {
    await mount([item({ id: 'routine:1', name: 'Weekly report' })], [FOLDER])
    const open = async () => {
      const trigger = q('[data-testid="automation-menu-routine:1"]')!
      trigger.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }))
      trigger.click()
      await settle()
    }
    await open()
    const moveTo = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]')).find(m => m.textContent === 'Move to Reporting')!
    expect(moveTo).toBeTruthy()
    moveTo.click()
    await settle()
    expect(handlers.onMove).toHaveBeenCalledWith('routine:1', 7)

    await mount([item({ id: 'routine:1', name: 'Weekly report', folder_id: 7 })], [FOLDER])
    await open()
    Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]')).find(m => m.textContent === 'Take out of its folder')!.click()
    await settle()
    expect(handlers.onMove).toHaveBeenCalledWith('routine:1', null)
  })

  it('opens the map when a row is picked', async () => {
    const a = item({ id: 'host-cron:operationkit-backup', name: 'Nightly backup', kind: 'host-cron', workspace: null })
    await mount([a])
    ;(q('[data-testid="automation-row-host-cron:operationkit-backup"] button') as HTMLButtonElement).click()
    expect(handlers.onOpen).toHaveBeenCalledWith(a)
  })
})
