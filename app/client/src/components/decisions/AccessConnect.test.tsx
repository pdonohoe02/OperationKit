import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act } from 'react'
import { MemoryRouter } from 'react-router-dom'
import type { AccessNeedView, DecisionAccessView, DecisionView } from '@operationkit/shared'
import { DecisionPopup, type QueueItem } from './DecisionPopup'
import { NeedsAccessRows, type AccessNeedsItem } from './AccessConnect'
import { render, click, cleanup } from '../../test/render'

/* obj 902654 — card #902643: "A: Add Gmail read access, then re-run" told Operator
   "once read access is on the card…" with no way to add it. The pop-up now shows
   the option's Connect / Grant button, a choice that waits on access stays on
   screen with the button (no auto-advance), and the Needs access rows give the
   same one-click button. */

const gmail = (state: AccessNeedView['state'], button: string | null): AccessNeedView => ({
  connector: 'google-workspace', label: 'Gmail', area: 'gmail', level: 'read', state, button,
  text: state === 'ready' ? 'Gmail is connected.' : 'This card can save Gmail drafts but cannot read mail yet.',
  connect_kind: state === 'grant' || state === 'ready' ? null : 'oauth', settings_path: null,
})

function decision(): DecisionView {
  return {
    id: 7, objective_id: 902643, workspace: 'your-org', agent_slug: 'general', source: 'worker', state: 'open',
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

const accessView = (waiting: boolean, owner = true): DecisionAccessView => ({
  decision_id: 7, objective_id: 902643, owner_user_id: 1, owner_name: 'operator', viewer_is_owner: owner,
  options: { A: [gmail('add_permission', 'Add Gmail read access')] }, waiting,
})

function json(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

let calls: Array<{ url: string; method: string; body: unknown }>
let decided = false
beforeEach(() => {
  calls = []
  decided = false
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const u = String(url)
    calls.push({ url: u, method: init?.method ?? 'GET', body: init?.body ? JSON.parse(String(init.body)) : null })
    if (/\/access-needs\/decisions\/7$/.test(u)) return json(200, accessView(decided))
    if (/\/decisions\/7\/decide$/.test(u)) {
      decided = true
      const d = { ...decision(), state: 'decided', chosen: 'A', outcome: 'waiting_access', outcome_text: 'You chose A. It needs Gmail (read-only) first.' }
      return json(200, { decision: d, outcome: 'waiting_access', outcome_text: d.outcome_text, can_reopen: false })
    }
    if (/\/access-needs\/grant$/.test(u)) return json(200, { need: gmail('ready', null) })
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

function popup(onAdvance = vi.fn()) {
  const item = { decision: decision(), card: { id: 902643, title: 'Inbox sweep', status: 'review', workspace: 'your-org', project: null, bot: 'general', bot_name: 'General' }, urgency: 'blocking' } as QueueItem
  return (
    <MemoryRouter>
      <DecisionPopup inline item={item} position={1} total={2} onClose={() => {}} onMove={() => {}} onAdvance={onAdvance} onDecisionChange={() => {}} autoAdvanceMs={40} />
    </MemoryRouter>
  )
}

describe('Connect button in the decision pop-up (obj 902654)', () => {
  it('shows "Add Gmail read access" on the recommended option before choosing', async () => {
    await render(popup())
    await until(() => button('Add Gmail read access') !== null)
    expect(document.querySelector('[data-testid="decision-access"]')?.getAttribute('data-option')).toBe('A')
    expect(document.body.textContent).toContain('Option A needs access first')
  }, 15000)

  it('a choice that waits on access stays on screen with the button, and the button starts the narrow sign-in back to this page', async () => {
    const onAdvance = vi.fn()
    const assign = vi.fn()
    vi.stubGlobal('location', { ...window.location, assign, pathname: '/needs-you', search: '?decision=7' })
    await render(popup(onAdvance))
    await until(() => button('Approve recommended') !== null)
    await click(button('Approve recommended'))
    await until(() => document.querySelector('[data-testid="stack-result"]') !== null)
    expect(document.querySelector('[data-testid="stack-result"]')?.getAttribute('data-outcome')).toBe('waiting_access')
    await until(() => button('Add Gmail read access') !== null)
    await wait(120)
    expect(onAdvance).not.toHaveBeenCalled()
    expect(document.body.textContent).not.toContain('Moving on in a moment')
    await click(button('Add Gmail read access'))
    await until(() => assign.mock.calls.length > 0)
    const post = calls.find(c => c.url.endsWith('/access-needs/connect'))
    expect(post?.body).toMatchObject({ objective_id: 902643, decision_id: 7, connector: 'google-workspace', area: 'gmail', return_to: '/needs-you?decision=7' })
    expect(assign).toHaveBeenCalledWith(expect.stringContaining('gmail.readonly'))
  }, 15000)
})

describe('Needs access rows (obj 902654)', () => {
  const item = (over: Partial<AccessNeedsItem> = {}): AccessNeedsItem => ({
    kind: 'decision', objective_id: 902643, title: 'Inbox sweep', workspace: 'your-org', decision_id: 7,
    option: { key: 'A', label: 'Add Gmail read access, then re-run' }, owner_user_id: 1, owner_name: 'operator',
    viewer_is_owner: true, needs: [gmail('grant', 'Grant Gmail access')], since: '2026-12-08 10:00:00', ...over,
  })

  it('grant is one click, no sign-in, and the list reloads', async () => {
    const onChanged = vi.fn()
    await render(<NeedsAccessRows items={[item()]} onChanged={onChanged} />)
    expect(document.body.textContent).toContain('You chose A: Add Gmail read access, then re-run')
    await click(button('Grant Gmail access'))
    await until(() => onChanged.mock.calls.length > 0)
    expect(calls.map(c => c.url).some(u => u.endsWith('/access-needs/grant'))).toBe(true)
    expect(calls.some(c => c.url.endsWith('/access-needs/connect'))).toBe(false)
  })

  it('someone who is not the card owner sees who can connect it, not a button', async () => {
    await render(<NeedsAccessRows items={[item({ viewer_is_owner: false })]} onChanged={() => {}} />)
    expect(button('Grant Gmail access')).toBeNull()
    expect(document.querySelector('[data-testid="access-need-owner-only"]')?.textContent).toContain('Only operator can connect this')
  })
})
