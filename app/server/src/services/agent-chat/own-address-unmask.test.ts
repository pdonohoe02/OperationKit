import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

/*
 * A bot reply must not show "[REDACTED:EMAILGUARD_EMAIL]" where the person's
 * own connected address belongs — obj 902641.
 *
 * The screenshot case (2026-12-08): the owner's Gmail address is also saved in
 * the secrets store as the login `EMAILGUARD_EMAIL`. The write scrubber masks
 * every known store value in `agent_chat_messages`, so the reply "I can read
 * Gmail and Calendar for <address>" was stored, and shown, with the raw marker.
 * The chat read path now puts THAT address back for its own person only.
 * Masking on write, other people's rows and every real secret are unchanged.
 */
process.env.JWT_SECRET = 'test-secret-own-address-xxxxxx'
const TMP_DB = path.join(os.tmpdir(), `cc-own-address-${process.pid}-${Date.now()}.db`)
process.env.DB_PATH = TMP_DB
process.env.CC_REDACT_ENV_FILES = ''

const { initDb, getDb } = await import('../../db/index.js')
const { addMessage, listMessages, getMessage, replyThreadContextForModel } = await import('./engine.js')
const { lastMessages } = await import('./sidebar.js')
const { openReplyThread, replyParentOf } = await import('./threads.js')
const { registerKnownSecret, clearRegisteredSecretsForTests, restoreOwnAddresses } = await import('../secret-redaction.js')

const OWNER_ADDRESS = 'owner@example-co.test'
const OTHER_ADDRESS = 'someone.else@example-co.test'
const NOT_AN_ADDRESS = 'abcd1234efgh5678ijkl'
const REPLY = `I can read Gmail and Calendar for ${OWNER_ADDRESS}, and the vault notes the old Buy-Side bot kept.`
const MASKED = 'I can read Gmail and Calendar for [REDACTED:EMAILGUARD_EMAIL], and the vault notes the old Buy-Side bot kept.'
const SLUG = 'business-development'
let owner = 0
let teammate = 0

function user(name: string): number {
  return Number(getDb().prepare("INSERT INTO users (username, password_hash, role) VALUES (?, 'x', 'admin')").run(name).lastInsertRowid)
}
function connectGoogle(userId: number, email: string): void {
  getDb().prepare("INSERT INTO user_google_connections (user_id, google_email, refresh_token_encrypted) VALUES (?, ?, 'x')").run(userId, email)
}
function stored(id: number): string {
  return (getDb().prepare('SELECT content FROM agent_chat_messages WHERE id = ?').get(id) as { content: string }).content
}
function say(userId: number, content: string, meta: Record<string, unknown> | null = null) {
  return addMessage(userId, SLUG, { role: 'assistant', content, provider: null, model: null, tool_name: null, meta: meta as never })
}

beforeAll(() => {
  initDb()
  owner = user('own-address-owner')
  teammate = user('own-address-teammate')
  connectGoogle(owner, OWNER_ADDRESS)
  connectGoogle(teammate, OTHER_ADDRESS)
})

beforeEach(() => {
  clearRegisteredSecretsForTests()
  registerKnownSecret('EMAILGUARD_EMAIL', OWNER_ADDRESS)
  registerKnownSecret('VENDOR_LOGIN', NOT_AN_ADDRESS)
})

afterAll(() => {
  clearRegisteredSecretsForTests()
  for (const f of [TMP_DB, `${TMP_DB}-wal`, `${TMP_DB}-shm`]) fs.rmSync(f, { force: true })
})

describe('a bot reply naming the person\'s own connected address (obj 902641)', () => {
  it('the screenshot case: the reply is still masked on disk, and reads back with the address', () => {
    const row = say(owner, REPLY)
    expect(stored(row.id)).toBe(MASKED)
    expect(row.content).toBe(REPLY)
    expect(getMessage(owner, SLUG, row.id)?.content).toBe(REPLY)
    const listed = listMessages(owner, SLUG).find(m => m.id === row.id)
    expect(listed?.content).toBe(REPLY)
    expect(listed?.content).not.toContain('[REDACTED:')
  })

  it('the address inside a row\'s meta comes back too', () => {
    const row = say(owner, 'ok', { note: `Connected: Gmail (${OWNER_ADDRESS})` })
    expect((row.meta as Record<string, unknown>).note).toBe(`Connected: Gmail (${OWNER_ADDRESS})`)
  })

  it('another person never gets that address back: it is not theirs', () => {
    const row = say(teammate, REPLY)
    expect(stored(row.id)).toBe(MASKED)
    expect(row.content).toBe(MASKED)
    expect(listMessages(teammate, SLUG).find(m => m.id === row.id)?.content).toBe(MASKED)
  })

  it('a real secret in the same reply stays masked for the owner', () => {
    const row = say(owner, `Mail for ${OWNER_ADDRESS}; the key is ${NOT_AN_ADDRESS}.`)
    expect(row.content).toBe(`Mail for ${OWNER_ADDRESS}; the key is [REDACTED:VENDOR_LOGIN].`)
    expect(row.content).not.toContain(NOT_AN_ADDRESS)
  })
})

describe('the same text outside the message list (obj 902648)', () => {
  const WITH_KEY = `Mail for ${OWNER_ADDRESS}; the key is ${NOT_AN_ADDRESS}.`
  const WITH_KEY_OWNER = `Mail for ${OWNER_ADDRESS}; the key is [REDACTED:VENDOR_LOGIN].`
  const WITH_KEY_MASKED = 'Mail for [REDACTED:EMAILGUARD_EMAIL]; the key is [REDACTED:VENDOR_LOGIN].'

  it('sidebar preview: the owner sees their address, a real secret stays masked, the row stays masked', () => {
    const row = say(owner, WITH_KEY)
    expect(lastMessages(owner).get(SLUG)?.preview).toBe(WITH_KEY_OWNER)
    expect(stored(row.id)).toBe(WITH_KEY_MASKED)
  })

  it('sidebar preview: another person does not get the address', () => {
    say(teammate, WITH_KEY)
    const preview = lastMessages(teammate).get(SLUG)?.preview
    expect(preview).toBe(WITH_KEY_MASKED)
    expect(preview).not.toContain(OWNER_ADDRESS)
  })

  it('reply thread: the quoted parent, and what the bot is told about it, name the owner\'s address; a real secret stays masked', () => {
    const row = say(owner, WITH_KEY)
    const opened = openReplyThread(owner, SLUG, row.id)
    expect(opened.parent.content).toBe(WITH_KEY_OWNER)
    const parent = replyParentOf(owner, SLUG, { kind: 'thread', id: opened.thread.id })
    expect(parent?.content).toBe(WITH_KEY_OWNER)
    const forModel = replyThreadContextForModel(parent!)
    expect(forModel).toContain(OWNER_ADDRESS)
    expect(forModel).not.toContain('[REDACTED:EMAILGUARD_EMAIL]')
    expect(forModel).not.toContain(NOT_AN_ADDRESS)
    expect(stored(row.id)).toBe(WITH_KEY_MASKED)
  })

  it('reply thread: another person\'s quoted parent keeps the marker', () => {
    const row = say(teammate, WITH_KEY)
    const opened = openReplyThread(teammate, SLUG, row.id)
    expect(opened.parent.content).toBe(WITH_KEY_MASKED)
    expect(replyParentOf(teammate, SLUG, { kind: 'thread', id: opened.thread.id })?.content).toBe(WITH_KEY_MASKED)
  })
})

describe('restoreOwnAddresses', () => {
  it('puts back only a marker whose NAME stands for the given address', () => {
    expect(restoreOwnAddresses(MASKED, [OWNER_ADDRESS])).toBe(REPLY)
    expect(restoreOwnAddresses(MASKED, [OTHER_ADDRESS])).toBe(MASKED)
    expect(restoreOwnAddresses(MASKED, [])).toBe(MASKED)
    expect(restoreOwnAddresses('[REDACTED:VENDOR_LOGIN]', [OWNER_ADDRESS])).toBe('[REDACTED:VENDOR_LOGIN]')
  })

  it('never reveals a value that is not an email address, even when the caller names it', () => {
    expect(restoreOwnAddresses('[REDACTED:VENDOR_LOGIN]', [NOT_AN_ADDRESS])).toBe('[REDACTED:VENDOR_LOGIN]')
  })

  it('leaves the marker when the same NAME holds two different values (ambiguous)', () => {
    registerKnownSecret('EMAILGUARD_EMAIL', OTHER_ADDRESS)
    expect(restoreOwnAddresses(MASKED, [OWNER_ADDRESS])).toBe(MASKED)
  })
})
