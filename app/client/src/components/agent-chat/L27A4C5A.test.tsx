// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest'
import { act, createRef } from 'react'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom'
import { cleanup, click, render } from '../../test/render'

vi.mock('../../context/AuthContext', () => ({
  useAuth: () => ({
    user: { id: 1, username: 'admin', role: 'admin', workspaces: [] },
    loading: false,
    login: vi.fn(),
    logout: vi.fn(),
    refresh: vi.fn(),
  }),
}))

import { ThreadableMessage } from './MessageRow'
import { ChatImageGallery } from './ChatItems'
import { ConversationHeader } from './ConversationHeader'
import { ConversationComposer } from './ConversationComposer'
import { AgentInfoPanel } from './AgentInfoPanel'
import { RepoRightsSection } from './RepoRightsSection'
import { HighAgencySection } from './HighAgencySection'
import type { ChatAgentInfo, ChatMessage } from './types'

const AGENT: ChatAgentInfo = {
  slug: 'operation-kit-dev',
  name: 'Operation Kit Dev',
  description: 'Helps set up Operation Kit',
  avatar: 'OD',
  colour: 'blue',
  knowledge_folders: [],
  tools: [],
  model: 'claude-sonnet-4-6',
  provider: 'anthropic',
  version: '1.0.0',
  author: 'Test',
  source: 'builtin',
  answered_by: { id: 'anthropic', model: 'claude-sonnet-4-6' },
}

const MSG: ChatMessage = {
  id: 42,
  role: 'assistant',
  content: 'Card #902815 is ready at https://example.com',
  provider: 'anthropic',
  model: 'claude-sonnet-4-6',
  tool_name: null,
  meta: null,
  images: [],
  created_at: '2026-12-10T12:00:00Z',
}

describe('L-27 Phase A4 — Mobile text selection & touch targets (obj 902815)', () => {
  afterEach(async () => {
    await cleanup()
    vi.restoreAllMocks()
  })

  it('ThreadableMessage does not apply blanket select-none/-webkit-touch-callout:none and yields to active text selection', async () => {
    const onOpenMenu = vi.fn()
    await render(
      <ThreadableMessage
        m={MSG}
        open={false}
        alwaysShowAction={true}
        onReply={vi.fn()}
        onOpenMenu={onOpenMenu}
      >
        <p>{MSG.content}</p>
      </ThreadableMessage>,
    )

    const wrap = document.querySelector('[data-testid="threadable-message"]') as HTMLElement
    expect(wrap).toBeTruthy()
    expect(wrap.className).not.toContain('select-none')
    expect(wrap.className).not.toContain('-webkit-touch-callout:none')

    // Mobile action trigger is present with ≥44px touch target
    const actionBtn = wrap.querySelector('[data-testid="message-actions-trigger"]') as HTMLButtonElement
    expect(actionBtn).toBeTruthy()
    expect(actionBtn.className).toContain('min-h-[44px]')
    expect(actionBtn.className).toContain('min-w-[44px]')

    // Reply in thread button also carries ≥44px mobile touch target
    const replyBtn = [...wrap.querySelectorAll('button')].find(b => b.textContent?.includes('Reply in thread'))!
    expect(replyBtn.className).toContain('min-h-[44px]')

    // When the user has an active text selection, long-press does NOT hijack it
    vi.spyOn(window, 'getSelection').mockReturnValue({
      toString: () => 'Card #902815',
    } as unknown as Selection)
    const touchEv = new Event('touchstart', { bubbles: true, cancelable: true })
    Object.defineProperty(touchEv, 'touches', { value: [{ clientX: 50, clientY: 50 }] })
    await act(async () => {
      wrap.dispatchEvent(touchEv)
      await new Promise(r => setTimeout(r, 500))
    })
    expect(onOpenMenu).not.toHaveBeenCalled()

    // Explicit tap on Message actions button still opens the menu
    await click(actionBtn)
    expect(onOpenMenu).toHaveBeenCalledTimes(1)
  })

  it('ConversationHeader chips use ≥40–44px mobile/coarse touch targets while preserving sm: desktop density', async () => {
    await render(
      <ConversationHeader
        agent={AGENT}
        compact={false}
        sheetOpen={false}
        listCollapsed={false}
        onBack={vi.fn()}
        needsYou={2}
        readyForReview={0}
        needsOpen={false}
        onToggleNeeds={vi.fn()}
        workOpen={false}
        workLabel="3 loops"
        loopsOn={true}
        onPanel={vi.fn()}
        hasToolCatalog={true}
        spokenSupported={false}
        spokenOn={false}
        onToggleSpoken={vi.fn()}
        infoOpen={false}
        onToggleInfo={vi.fn()}
        threads={[]}
        onOpenSide={vi.fn()}
        canClear={false}
        onClear={vi.fn()}
        unreadThreadCount={1}
        unreadOnly={false}
        onToggleUnreadOnly={vi.fn()}
      />,
    )

    for (const tid of ['bot-needs-you-chip', 'unread-threads-toggle', 'bot-work-chip']) {
      const btn = document.querySelector(`[data-testid="${tid}"]`) as HTMLElement
      expect(btn).toBeTruthy()
      expect(btn.className).toContain('min-h-[40px]')
      expect(btn.className).toContain('[@media(pointer:coarse)]:min-h-[44px]')
      expect(btn.className).toContain('sm:min-h-[28px]')
    }
  })
})

describe('L-27 C5(A) — Document attachment chips in composer & sent messages (obj 902815)', () => {
  afterEach(async () => {
    await cleanup()
  })

  it('ConversationComposer renders PDF/CSV/TXT/MD chips, accurate accept/drop copy, and ≥40px mobile remove button', async () => {
    const onRemove = vi.fn()
    await render(
      <ConversationComposer
        agent={AGENT}
        msgKey="k"
        text=""
        onChangeText={vi.fn()}
        images={[
          { key: 'doc-1', name: 'pricing-v2.pdf', media_type: 'application/pdf', size: 20480, dataUrl: 'data:application/pdf;base64,JVBERi0=' },
          { key: 'doc-2', name: 'leads.csv', media_type: 'text/csv', size: 1024, dataUrl: 'data:text/csv;base64,YSxi' },
        ]}
        onRemoveImage={onRemove}
        onAddFiles={vi.fn()}
        onPaste={vi.fn()}
        isDragging={true}
        dropProps={{}}
        compact={false}
        composerMax={240}
        keyboardTouch={false}
        keyboardHeight={null}
        inputRef={createRef()}
        scrollerRef={createRef()}
        sendError={null}
        notice={null}
        askAgain={null}
        onDismissAskAgain={vi.fn()}
        onConfirmSendAgain={vi.fn()}
        working={false}
        stopping={false}
        queuedCount={0}
        queuedRowCount={0}
        onStop={vi.fn()}
        onDiscardQueued={vi.fn()}
        onSend={vi.fn()}
        dictation={{ supported: false, listening: false, interim: '', error: null, toggle: vi.fn() }}
        voiceDraft={false}
        onSilenceSpoken={vi.fn()}
      />,
    )

    const drop = document.querySelector('[data-testid="chat-drop-zone"]')!
    expect(drop.textContent).toContain('PDF, CSV, TXT, MD')

    const input = document.querySelector('[data-testid="agent-chat-file-input"]') as HTMLInputElement
    expect(input.accept).toContain('.pdf')
    expect(input.accept).toContain('.csv')
    expect(input.accept).toContain('.txt')
    expect(input.accept).toContain('.md')

    const chips = [...document.querySelectorAll('[data-testid="attached-file"]')]
    expect(chips).toHaveLength(2)
    expect(chips[0].getAttribute('data-attachment-kind')).toBe('document')
    expect(chips[0].textContent).toContain('PDF')
    expect(chips[0].textContent).toContain('pricing-v2.pdf')
    expect(chips[1].textContent).toContain('CSV')
    expect(chips[1].textContent).toContain('leads.csv')

    const removeBtn = chips[0].querySelector('button[aria-label="Remove pricing-v2.pdf"]') as HTMLButtonElement
    expect(removeBtn.className).toContain('h-10 w-10')
    expect(removeBtn.className).toContain('sm:h-6 sm:w-6')
    await click(removeBtn)
    expect(onRemove).toHaveBeenCalledWith('doc-1')
  })

  it('ChatImageGallery renders document attachments as download chips alongside image thumbnails', async () => {
    await render(
      <ChatImageGallery
        images={[
          { id: 1, name: 'screen.png', media_type: 'image/png', size: 4096, url: '/api/agent-chat/attachments/1' },
          { id: 2, name: 'pricing-v2.pdf', media_type: 'application/pdf', size: 15360, url: '/api/agent-chat/attachments/2' },
          { id: 3, name: 'brief.md', media_type: 'text/markdown', size: 512, url: '/api/agent-chat/attachments/3' },
        ]}
      />,
    )

    expect(document.querySelector('img[alt="screen.png"]')).toBeTruthy()
    const docLinks = [...document.querySelectorAll('[data-testid="chat-document-attachment"]')] as HTMLAnchorElement[]
    expect(docLinks).toHaveLength(2)
    expect(docLinks[0].getAttribute('href')).toBe('/api/agent-chat/attachments/2')
    expect(docLinks[0].getAttribute('download')).toBe('pricing-v2.pdf')
    expect(docLinks[0].textContent).toContain('PDF')
    expect(docLinks[0].textContent).toContain('pricing-v2.pdf')
    expect(docLinks[1].textContent).toContain('MD')
    expect(docLinks[1].textContent).toContain('brief.md')
  })
})

describe('L-27 Phase A4 — Stale copy & /setup discoverability (obj 902815)', () => {
  afterEach(async () => {
    await cleanup()
    vi.restoreAllMocks()
  })

  it('AgentInfoPanel generic instructions no longer mention "+ Side thread"', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ agent: AGENT }), { status: 200, headers: { 'Content-Type': 'application/json' } })))
    await render(
      <AgentInfoPanel
        id="agent-info-panel"
        agent={AGENT}
        prompts={[]}
        onClose={vi.fn()}
        onUsePrompt={vi.fn()}
      />,
    )
    expect(document.body.textContent).not.toContain('+ Side thread')
    vi.unstubAllGlobals()
  })

  it('RepoRightsSection points to the DevOps tab instead of "above"', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      repo_rights: { slug: 'operation-kit-dev', eligible: true, operator_tools_on: false, repos: [] },
    }), { status: 200, headers: { 'Content-Type': 'application/json' } })))
    await render(<RepoRightsSection agent={AGENT} isAdmin={true} />)
    await act(async () => { await new Promise(r => setTimeout(r, 15)) })
    expect(document.body.textContent).toContain('DevOps tab')
    expect(document.body.textContent).not.toContain('turn them on above')
    vi.unstubAllGlobals()
  })

  it('HighAgencySection points to the Workspace access tab instead of "section above this one"', async () => {
    const info = {
      high_agency: {
        enabled: false,
        level: 2,
        workspace: 'example',
        allow_cards: true,
        allow_workflows: false,
        wake_times: ['09:00'],
        timezone: 'UTC',
        cron: '0 9 * * *',
        wake_model: null,
        next_wake_at: null,
        routine: null,
        last_wake: null,
      },
      levels: [1, 2, 3],
      max_new_projects_per_wake: 2,
      workspace_options: ['example'],
    }
    vi.stubGlobal('fetch', vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === 'PUT') {
        return new Response(JSON.stringify({
          error: 'No workspace access',
          code: 'no_wake_workspace',
          grant_options: [],
        }), { status: 400, headers: { 'Content-Type': 'application/json' } })
      }
      return new Response(JSON.stringify(info), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }))

    await render(<HighAgencySection agent={AGENT} isAdmin={true} />)
    await act(async () => { await new Promise(r => setTimeout(r, 15)) })
    const toggle = document.querySelector('button[role="switch"]') as HTMLButtonElement | null
    expect(toggle).toBeTruthy()
    await click(toggle!)
    const saveBtn = [...document.querySelectorAll('button')].find(b => b.textContent?.includes('Save High Agency')) as HTMLButtonElement | undefined
    expect(saveBtn).toBeTruthy()
    await click(saveBtn!)
    await act(async () => { await new Promise(r => setTimeout(r, 15)) })
    const offer = document.querySelector('[data-testid="high-agency-grant-offer"]')
    expect(offer).toBeTruthy()
    expect(offer!.textContent).toContain('Workspace access tab')
    expect(offer!.textContent).not.toContain('section above this one')
    vi.unstubAllGlobals()
  })

  it('SetupPage says "Five steps" and SettingsPage links admins to /setup', async () => {
    const { SetupPage } = await import('../setup/SetupPage')
    const { SettingsPage } = await import('../settings/SettingsPage')

    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ steps: [], all_done: false }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })))

    let currentPath = ''
    function Probe() {
      currentPath = useLocation().pathname
      return null
    }

    await render(
      <MemoryRouter initialEntries={['/settings/api-mcp']}>
        <Probe />
        <Routes>
          <Route path="/settings/*" element={<SettingsPage />} />
          <Route path="/setup" element={<SetupPage />} />
        </Routes>
      </MemoryRouter>,
    )

    const setupBtn = document.querySelector('[data-testid="settings-setup-link"]') as HTMLButtonElement
    expect(setupBtn).toBeTruthy()
    expect(setupBtn.textContent).toContain('Setup checklist')
    await click(setupBtn)
    await act(async () => { await new Promise(r => setTimeout(r, 10)) })

    expect(currentPath).toBe('/setup')
    expect(document.body.textContent).toContain('Five steps to get this workspace ready.')
    expect(document.body.textContent).not.toContain('Four steps')
    vi.unstubAllGlobals()
  })

  it('SettingsFullAuto empty-workspace hint says "Agents → the agent → Settings → Workspace access"', async () => {
    const { SettingsFullAuto } = await import('../settings/SettingsFullAuto')
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      can_manage: true,
      copy: { ships_off: 'Off by default.', hard_stops: 'Hard stops still ask.', not_full_access: 'Full Auto is not Full access.' },
      hard_stops: [],
      workspaces: [{ workspace: 'example', name: 'Example', bots: [] }],
      delivery_loop: { enabled: false, max_deploys_per_day: 3, deploys_today: 0, auto_merge_enabled: false },
    }), { status: 200, headers: { 'Content-Type': 'application/json' } })))

    await render(<SettingsFullAuto />)
    await act(async () => { await new Promise(r => setTimeout(r, 15)) })
    expect(document.body.textContent).toContain('Agents → the agent → Settings → Workspace access')
    expect(document.body.textContent).not.toContain('Bots → the bot → Settings')
    vi.unstubAllGlobals()
  })
})
