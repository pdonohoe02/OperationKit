import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act } from 'react'
import { MemoryRouter } from 'react-router-dom'
import type { AccessNeedView, DecisionAccessView, DecisionView } from '@operationkit/shared'
import { DecisionPopup, type QueueItem } from './DecisionPopup'
import { NeedsAccessRows, type AccessNeedsItem } from './AccessConnect'
import { render, click, cleanup } from '../../test/render'

/* obj 902662 — card #902643's bot is Google drafts only, and 1145 showed that
   as a dead end ("an admin changes that on the bot's settings page"). Now the
   owner gets ONE button, "Allow <bot> to read Gmail (read-only)", in the pop-up
   and in Needs access; the press carries straight on into Google consent when
   the read permission is still missing, coming back to this page. */

const ALLOW = 'Allow Example Client Success to read Gmail (read-only)'
const gmail = (state: AccessNeedView['state'], button: string | null): AccessNeedView => ({
  connector: 'google-workspace', label: 'Gmail', area: 'gmail', level: 'read', state, button,
  text: state === 'allow_bot_read' ? 'Example Client Success is set to Google drafts only, so it cannot read Gmail.' : 'Gmail.',
  connect_kind: state === 'add_permission' || state === 'connect' ? 'oauth' : null, settings_path: null,
})

function decision(): DecisionView {
  return {
    id: 7, objective_id: 902643, workspace: 'your-org', agent_slug: 'example-client-success', source: 'worker', state: 'open',
    incomplete: false, flags: [],
    briefing: {
      context: 'The reply sweep needs to read the inbox.',
      question: 'Should the card get Gmail read access?',
      options: [
        { key: 'A', label: 'Add Gmail read access, then re-run', pros: ['Done today'], cons: ['One more permission'], next: 'I re-run the sweep.' },
        { key: 'B', label: 'Skip the sweep', pros: ['No new permission'], cons: ['Replies stay unread'], next: 'I close the card.' },
      ],
      recommended: 'A', recommended_why: 'Read-only is the narrowest access.',
    },
    raw_note: null, chosen: null, decided_by: null, decided_at: null, decision_note: null, outcome: null, outcome_text: null,
    thread: [], created_at: '2026-12-08 10:00:00', updated_at: '2026-12-08 10:00:00',
  } as DecisionView
}

function json(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

let calls: Array<{ url: string; body: unknown }>
let afterAllow: AccessNeedView
let allowed = false
beforeEach(() => {
  calls = []
  allowed = false
  afterAllow = gmail('add_permission', 'Add Gmail read access')
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const u = String(url)
    calls.push({ url: u, body: init?.body ? JSON.parse(String(init.body)) : null })
    if (/\/access-needs\/decisions\/7$/.test(u)) {
      const v: DecisionAccessView = {
        decision_id: 7, objective_id: 902643, owner_user_id: 1, owner_name: 'operator', viewer_is_owner: true,
        options: { A: [allowed ? afterAllow : gmail('allow_bot_read', ALLOW)] }, waiting: false,
      }
      return json(200, v)
    }
    if (/\/access-needs\/allow-bot-read$/.test(u)) {
      allowed = true
      return json(200, { need: afterAllow })
    }
    if (/\/access-needs\/connect$/.test(u)) return json(200, { redirect_url: 'https://accounts.google.com/o/oauth2/v2/auth?scope=gmail.readonly' })
    return json(404, { error: 'not mocked' })
  }))
})

afterEach(async () => {
  await cleanup()
  vi.unstubAllGlobals()
})

const wait = (ms: number) => act(async () => { await new Promise(r => setTimeout(r, ms)) })
async function until(ok: () => boolean, max = 2000) {
  for (let i = 0; i < max; i++) {
    if (ok()) return
    await wait(0)
  }
}
const button = (label: string) => [...document.querySelectorAll('button')].find(b => b.textContent?.trim() === label) ?? null

const item = (over: Partial<AccessNeedsItem> = {}): AccessNeedsItem => ({
  kind: 'decision', objective_id: 902643, title: 'Inbox sweep', workspace: 'your-org', decision_id: 7,
  option: { key: 'A', label: 'Add Gmail read access, then re-run' }, owner_user_id: 1, owner_name: 'operator',
  viewer_is_owner: true, needs: [gmail('allow_bot_read', ALLOW)], since: '2026-12-08 10:00:00', ...over,
})

describe('Allow a drafts-only bot to read (obj 902662)', () => {
  it('the pop-up shows the one-click allow button on the option, not a dead end', async () => {
    const it = { decision: decision(), card: { id: 902643, title: 'Inbox sweep', status: 'review', workspace: 'your-org', project: null, bot: 'example-client-success', bot_name: 'Example Client Success' }, urgency: 'blocking' } as QueueItem
    await render(
      <MemoryRouter>
        <DecisionPopup inline item={it} position={1} total={1} onClose={() => {}} onMove={() => {}} onAdvance={() => {}} onDecisionChange={() => {}} autoAdvanceMs={40} />
      </MemoryRouter>,
    )
    await until(() => button(ALLOW) !== null)
    expect(button(ALLOW)).not.toBeNull()
    expect(document.body.textContent).not.toContain("bot's settings page")
  }, 15000)

  it('one press allows the bot, then carries on into the narrow Google consent back to this page', async () => {
    const assign = vi.fn()
    vi.stubGlobal('location', { ...window.location, assign, pathname: '/needs-you', search: '?decision=7' })
    await render(<NeedsAccessRows items={[item()]} onChanged={() => {}} />)
    await click(button(ALLOW))
    await until(() => assign.mock.calls.length > 0)
    const urls = calls.map(c => c.url)
    expect(urls.findIndex(u => u.endsWith('/access-needs/allow-bot-read'))).toBeLessThan(urls.findIndex(u => u.endsWith('/access-needs/connect')))
    expect(calls.find(c => c.url.endsWith('/access-needs/allow-bot-read'))?.body).toMatchObject({ objective_id: 902643, decision_id: 7, connector: 'google-workspace', area: 'gmail' })
    expect(calls.find(c => c.url.endsWith('/access-needs/connect'))?.body).toMatchObject({ return_to: '/needs-you?decision=7' })
    expect(assign).toHaveBeenCalledWith(expect.stringContaining('gmail.readonly'))
  })

  it('when consent is already there, the press is all it takes: no sign-in, the list reloads', async () => {
    afterAllow = gmail('ready', null)
    const onChanged = vi.fn()
    await render(<NeedsAccessRows items={[item()]} onChanged={onChanged} />)
    await click(button(ALLOW))
    await until(() => onChanged.mock.calls.length > 0)
    expect(calls.some(c => c.url.endsWith('/access-needs/connect'))).toBe(false)
  })

  it('someone who is not the card owner gets no button', async () => {
    await render(<NeedsAccessRows items={[item({ viewer_is_owner: false })]} onChanged={() => {}} />)
    expect(button(ALLOW)).toBeNull()
  })
})
