/**
 * obj 902821: who gets Google mode `search_and_read_only`. Pure rules here; the
 * broker behaviour (tools/list, search, thread read, refusals) is in
 * routes/session-broker.test.ts.
 */
import { describe, it, expect } from 'vitest'
import Database from 'better-sqlite3'
import { parseSearchReadGrants, searchReadGrants, searchReadModeApplies, SEARCH_READ_ENV, SEARCH_READ_SETTING } from './google-search-read-grants.js'
import { EXAMPLE_BOT_PACKS, sessionBotScope } from './bot-session-scope.js'
import { gmailReadOnly, GmailReadOnlyRefusal, GMAIL_API, type Authed } from './agent-chat/google-connectors.js'

function db(grants?: string): Database.Database {
  const d = new Database(':memory:')
  d.exec('CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT)')
  if (grants !== undefined) d.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run(SEARCH_READ_SETTING, grants)
  return d
}
const scopeOf = (slug: string) => sessionBotScope({ agent_context: slug }, { env: {}, ownerSlugs: () => [] })
const G = (bot: string, workspace = 'your-org', mailbox = 'owner@example.com') => ({ bot, workspace, mailbox })
const ENV: NodeJS.ProcessEnv = {}

describe('search-read grants (obj 902821)', () => {
  it('only example-client-success carries the pack flag', () => {
    expect(Object.values(EXAMPLE_BOT_PACKS).filter(p => (p as { gmailSearchRead?: boolean }).gmailSearchRead).map(p => p.slug)).toEqual(['example-client-success'])
    expect(EXAMPLE_BOT_PACKS['example-client-success'].google).toBe('drafts_only')
  })

  it('parses clean entries and drops everything else (fail closed)', () => {
    expect(parseSearchReadGrants(JSON.stringify([G('Example-Client-Success', 'your-org', ' Owner@Example.com ')]))).toEqual([G('example-client-success')])
    for (const bad of [undefined, null, '', 'nope', '{}', '"x"', '[1, null, "a"]', JSON.stringify([{ bot: 'a' }]), JSON.stringify([G('a', 'w', '*')]), JSON.stringify([G('a', 'w', '*@example.com')]), JSON.stringify([G('a', '*')]), JSON.stringify([G('*')]), JSON.stringify([G('a', 'w', 'a@b.c, d@e.f')])]) {
      expect(parseSearchReadGrants(bad as string | null | undefined), String(bad)).toEqual([])
    }
  })

  it('reads the settings row and the env; a missing table is no grant', () => {
    expect(searchReadGrants(db(JSON.stringify([G('a')])), { [SEARCH_READ_ENV]: JSON.stringify([G('b')]) }).map(g => g.bot)).toEqual(['a', 'b'])
    expect(searchReadGrants(new Database(':memory:'), ENV)).toEqual([])
  })

  it('applies only for the flagged bot + the named workspace + exactly the named mailbox', () => {
    const d = db(JSON.stringify([G('example-client-success')]))
    const cs = scopeOf('example-client-success')
    expect(searchReadModeApplies(d, cs, 'your-org', 'owner@example.com', ENV)).toBe(true)
    expect(searchReadModeApplies(d, cs, 'YOUR-ORG', 'Owner@Example.com', ENV)).toBe(true)
    // other mailbox / no mailbox
    expect(searchReadModeApplies(d, cs, 'your-org', 'other@example.com', ENV)).toBe(false)
    expect(searchReadModeApplies(d, cs, 'your-org', '', ENV)).toBe(false)
    expect(searchReadModeApplies(d, cs, 'your-org', null, ENV)).toBe(false)
    // other workspace
    expect(searchReadModeApplies(d, cs, 'operationkit', 'owner@example.com', ENV)).toBe(false)
    expect(searchReadModeApplies(d, cs, null, 'owner@example.com', ENV)).toBe(false)
    // no grant at all
    expect(searchReadModeApplies(db(), cs, 'your-org', 'owner@example.com', ENV)).toBe(false)
    // an unscoped card (no pack) never gets it
    expect(searchReadModeApplies(d, null, 'your-org', 'owner@example.com', ENV)).toBe(false)
  })

  it('no other bot gets it, even when a grant row names that bot', () => {
    const all = Object.keys(EXAMPLE_BOT_PACKS)
    const d = db(JSON.stringify(all.map(b => G(b))))
    for (const slug of all) {
      expect(searchReadModeApplies(d, scopeOf(slug), 'your-org', 'owner@example.com', ENV), slug).toBe(slug === 'example-client-success')
    }
  })

  it('two scoped bots on one card: refused unless EVERY bot is flagged and granted', () => {
    const d = db(JSON.stringify([G('example-client-success'), G('example-business-development')]))
    const both = sessionBotScope({ agent_context: 'example-client-success', owner_bot: 'x' }, { env: {}, ownerSlugs: () => ['example-business-development'] })
    expect(both?.slugs.sort()).toEqual(['example-business-development', 'example-client-success'])
    expect(searchReadModeApplies(d, both, 'your-org', 'owner@example.com', ENV)).toBe(false)
  })
})

describe('gmailReadOnly: only message / thread GETs leave the server (obj 902821)', () => {
  const calls: { url: string; method: string }[] = []
  const inner: Authed = {
    async call(url, init = {}) {
      calls.push({ url, method: String(init.method ?? 'GET') })
      return new Response('{}', { status: 200 })
    },
  }
  const ro = gmailReadOnly(inner)

  it('lets through GET on messages and threads', async () => {
    for (const u of [`${GMAIL_API}/messages?q=x`, `${GMAIL_API}/messages/abc?format=metadata`, `${GMAIL_API}/threads/abc?format=full`]) {
      await ro.call(u)
    }
    expect(calls.map(c => c.method)).toEqual(['GET', 'GET', 'GET'])
  })

  it('refuses send, delete, trash, label, archive, draft and settings calls, and anything off Gmail', async () => {
    calls.length = 0
    const attempts: [string, RequestInit?][] = [
      [`${GMAIL_API}/messages/send`, { method: 'POST', body: '{}' }],
      [`${GMAIL_API}/messages/abc`, { method: 'DELETE' }],
      [`${GMAIL_API}/messages/abc/trash`, { method: 'POST' }],
      [`${GMAIL_API}/messages/abc/untrash`, { method: 'POST' }],
      [`${GMAIL_API}/messages/abc/modify`, { method: 'POST', body: '{"removeLabelIds":["INBOX"]}' }],
      [`${GMAIL_API}/messages/batchDelete`, { method: 'POST', body: '{}' }],
      [`${GMAIL_API}/messages/batchModify`, { method: 'POST', body: '{}' }],
      [`${GMAIL_API}/threads/abc/trash`, { method: 'POST' }],
      [`${GMAIL_API}/threads/abc/modify`, { method: 'POST' }],
      [`${GMAIL_API}/threads/abc`, { method: 'DELETE' }],
      [`${GMAIL_API}/drafts`, { method: 'POST', body: '{}' }],
      [`${GMAIL_API}/drafts/send`, { method: 'POST', body: '{}' }],
      [`${GMAIL_API}/drafts`],
      [`${GMAIL_API}/labels`, { method: 'POST', body: '{}' }],
      [`${GMAIL_API}/labels`],
      [`${GMAIL_API}/settings/filters`, { method: 'POST', body: '{}' }],
      [`${GMAIL_API}/settings/forwardingAddresses`],
      [`${GMAIL_API}/messages/abc/trash`],
      [`${GMAIL_API}/messages/abc`, { method: 'GET', body: '{}' }],
      [`${GMAIL_API}/messages/abc`, { method: 'post' }],
      ['https://www.googleapis.com/calendar/v3/calendars/primary/events'],
      ['https://gmail.googleapis.com/gmail/v1/users/someone-else@example.com/messages'],
      ['https://evil.example.com/gmail/v1/users/me/messages'],
      ['not a url'],
    ]
    for (const [u, init] of attempts) {
      await expect(ro.call(u, init), u).rejects.toBeInstanceOf(GmailReadOnlyRefusal)
    }
    expect(calls).toEqual([])
  })
})
