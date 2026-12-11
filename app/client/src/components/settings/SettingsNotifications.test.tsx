// @vitest-environment jsdom
/**
 * Settings → Notifications (obj 902604): status by source name, setup steps,
 * "Send test alert", and the needs_agent webhook as the generic option.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react'
import { SettingsNotifications, type NotificationsResponse } from './SettingsNotifications'

let status: NotificationsResponse
let calls: string[]
let host: HTMLElement
let root: Root

beforeEach(() => {
  calls = []
  status = {
    telegram: { configured: true, source: 'secrets', source_label: 'Settings → Secrets (TELEGRAM_BOT_TOKEN)', chat_id_name: 'TELEGRAM_USER_ID', env_file_set: false, problems: [] },
    needs_agent_webhook: { enabled_count: 2 },
  }
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    calls.push(`${init?.method ?? 'GET'} ${url}`)
    const body = url === '/api/admin/notifications' ? status : { ok: true, source: 'secrets', error: null }
    return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } })
  }))
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
  vi.unstubAllGlobals()
})

async function settle() {
  for (let i = 0; i < 8; i++) await act(async () => { await new Promise(r => setTimeout(r, 0)) })
}

describe('SettingsNotifications', () => {
  it('shows where the login comes from and sends a test alert', async () => {
    await act(async () => { root.render(<SettingsNotifications />) })
    await settle()
    expect(host.querySelector('[data-testid="telegram-status"]')!.textContent).toContain('Settings → Secrets (TELEGRAM_BOT_TOKEN)')
    expect(host.querySelector('[data-testid="webhook-count"]')!.textContent).toContain('2 needs_agent webhooks set up')
    const btn = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('Send test alert'))!
    expect(btn.disabled).toBe(false)
    await act(async () => { btn.click() })
    await settle()
    expect(calls).toContain('POST /api/admin/notifications/telegram/test')
    expect(host.textContent).toContain('Test alert sent')
  })

  it('not set up: lists the problem, explains setup, and the test button is off', async () => {
    status = { ...status, telegram: { configured: false, source: null, source_label: null, chat_id_name: null, env_file_set: false, problems: ['No Telegram login is set up.'] } }
    await act(async () => { root.render(<SettingsNotifications />) })
    await settle()
    expect(host.textContent).toContain('Not set up.')
    expect(host.textContent).toContain('No Telegram login is set up.')
    expect(host.textContent).toContain('TELEGRAM_BOT_TOKEN')
    const btn = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('Send test alert'))!
    expect(btn.disabled).toBe(true)
  })
})
