import { describe, it, expect } from 'vitest'
import {
  GOOGLE_TOOLS,
  googleToolsForMode,
  googleModeAllows,
  SEARCH_READ_ONLY_TOOLS,
  missingScopesFor,
  findGoogleTool,
  googleAreaCoverage,
  googleIdentityPromptLines,
  GOOGLE_ABSENT_REASONS,
  GOOGLE_ABSENT_TEXT,
  SCOPE,
} from './google-tool-catalog.js'
import { GOOGLE_SCOPES } from '../services/user-google-connections.js'
import { WORKSPACE_TOOL_IMPLS } from '../services/google-workspace-api.js'

describe('Google tool catalogue (obj 902591)', () => {
  it('names are unique and Gmail has no send tool', () => {
    const names = GOOGLE_TOOLS.map(t => t.name)
    expect(new Set(names).size).toBe(names.length)
    expect(names.some(n => /send/.test(n))).toBe(false)
  })

  it('drafts_only gets ONLY draft tools; read_and_drafts gets every tool', () => {
    expect(googleToolsForMode('drafts_only').map(t => t.name)).toEqual(['gmail_create_draft'])
    // obj 902821: the two search tools exist only in search_and_read_only.
    const searchOnly = GOOGLE_TOOLS.filter(t => t.onlyIn)
    expect(searchOnly.map(t => t.name).sort()).toEqual(['gmail_read_thread', 'gmail_search'])
    expect(googleToolsForMode('read_and_drafts')).toHaveLength(GOOGLE_TOOLS.length - searchOnly.length)
  })

  it('search_and_read_only is exactly Gmail search + thread read + message read (obj 902821)', () => {
    expect(googleToolsForMode('search_and_read_only').map(t => t.name).sort()).toEqual([...SEARCH_READ_ONLY_TOOLS].sort())
    expect([...SEARCH_READ_ONLY_TOOLS].sort()).toEqual(['gmail_read_message', 'gmail_read_thread', 'gmail_search'])
    // The read toggle (obj 902662) adds nothing to it, whatever areas are passed.
    expect(googleToolsForMode('search_and_read_only', ['gmail', 'calendar', 'drive', 'docs']).map(t => t.name).sort()).toEqual([...SEARCH_READ_ONLY_TOOLS].sort())
    for (const t of googleToolsForMode('search_and_read_only')) {
      expect(t.area).toBe('gmail')
      expect(t.needs).toBe('read')
    }
    // No other mode gets the search tools: not read_and_drafts, not drafts-only with Gmail read allowed.
    for (const names of [googleToolsForMode('read_and_drafts'), googleToolsForMode('drafts_only'), googleToolsForMode('drafts_only', ['gmail'])].map(l => l.map(t => t.name))) {
      expect(names).not.toContain('gmail_search')
      expect(names).not.toContain('gmail_read_thread')
    }
    // A tool with no name can never pass (the check is by name).
    expect(googleModeAllows('search_and_read_only', { needs: 'read', area: 'gmail' })).toBe(false)
    expect(googleModeAllows('search_and_read_only', { name: 'gmail_create_draft', needs: 'draft', area: 'gmail' })).toBe(false)
    const lines = googleIdentityPromptLines('search_and_read_only').join('\n')
    expect(lines).toContain('`gmail_search`')
    expect(lines).toContain('`gmail_read_thread`')
    expect(lines).not.toContain('gmail_create_draft')
    expect(lines).not.toContain('calendar_')
  })

  it('every non-Gmail/Calendar-list tool has an implementation (no listed tool is a dead end)', () => {
    // gmail_search / gmail_read_thread (obj 902821) are dispatched in connector-broker.ts, like the other Gmail tools.
    const legacy = new Set(['gmail_list_inbox', 'gmail_read_message', 'gmail_create_draft', 'calendar_list_events', 'gmail_search', 'gmail_read_thread'])
    for (const t of GOOGLE_TOOLS) if (!legacy.has(t.name)) expect(WORKSPACE_TOOL_IMPLS[t.name], t.name).toBeTypeOf('function')
  })

  it('the full consent scope set covers every tool (a fresh connection never needs a second consent)', () => {
    for (const t of GOOGLE_TOOLS) expect(missingScopesFor(t, GOOGLE_SCOPES), t.name).toEqual([])
    expect(GOOGLE_SCOPES).toContain(SCOPE.formsBody)
    expect(GOOGLE_SCOPES).toContain(SCOPE.formsResponsesReadonly)
  })

  it('a pre-Forms grant (Casey-style) covers Docs/Sheets/Slides/Drive/Calendar and misses only Forms', () => {
    const casey = GOOGLE_SCOPES.filter(s => !s.includes('/auth/forms')).join(' ')
    const missing = googleAreaCoverage(casey).filter(c => !c.ok)
    expect(missing.map(c => c.area)).toEqual(['Forms'])
    expect(missingScopesFor(findGoogleTool('docs_create')!, casey)).toEqual([])
    expect(missingScopesFor(findGoogleTool('forms_read')!, casey)).toEqual([SCOPE.formsBody, SCOPE.formsResponsesReadonly])
  })

  it('read tools accept a read-only scope; write tools need the write scope', () => {
    expect(missingScopesFor(findGoogleTool('sheets_read')!, SCOPE.spreadsheetsReadonly)).toEqual([])
    expect(missingScopesFor(findGoogleTool('sheets_create')!, SCOPE.spreadsheetsReadonly)).toEqual([SCOPE.spreadsheets])
    expect(missingScopesFor(findGoogleTool('calendar_create_event')!, SCOPE.calendarReadonly)).toEqual([SCOPE.calendar])
  })

  it('every absent reason has user-facing text', () => {
    for (const r of GOOGLE_ABSENT_REASONS) expect(GOOGLE_ABSENT_TEXT[r]).toBeTruthy()
  })

  it('the prompt lines list the exact tools for the mode and forbid workarounds', () => {
    const full = googleIdentityPromptLines('read_and_drafts').join('\n')
    expect(full).toContain('`docs_create`')
    expect(full).toContain('`sheets_append_rows`')
    expect(full).toContain('`calendar_create_event`')
    expect(full).toContain('Do NOT tell the user you lack Google access')
    expect(full).toContain("Never use another person's saved Google login")
    expect(full).toContain('GOOGLE_WORKSPACE_ABSENT_REASON')
    expect(full).toContain('/google/needs-access')
    const drafts = googleIdentityPromptLines('drafts_only').join('\n')
    expect(drafts).toContain('`gmail_create_draft`')
    expect(drafts).not.toContain('`docs_create`')
  })

  it('drafts_only + a read grant opens only that area\'s READ tools, never a write tool (obj 902662)', () => {
    const names = googleToolsForMode('drafts_only', ['gmail']).map(t => t.name).sort()
    expect(names).toEqual(['gmail_create_draft', 'gmail_list_inbox', 'gmail_read_message'])
    const docs = googleToolsForMode('drafts_only', ['docs'])
    expect(docs.every(t => t.needs !== 'write')).toBe(true)
    expect(docs.some(t => t.name === 'docs_read')).toBe(true)
    expect(docs.some(t => t.name === 'docs_create')).toBe(false)
    const lines = googleIdentityPromptLines('drafts_only', ['gmail']).join('\n')
    expect(lines).toContain('plus read-only Gmail')
    expect(lines).toContain('`gmail_list_inbox`')
    expect(lines).not.toContain('`calendar_list_events`')
    // A read grant means nothing on a card that is already read_and_drafts.
    expect(googleIdentityPromptLines('read_and_drafts', ['gmail']).join('\n')).not.toContain('plus read-only')
  })
})
