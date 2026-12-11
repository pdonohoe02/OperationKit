import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

/*
 * obj 902825 — "Gemini cannot look at images on this install".
 *
 * A bot answered by a provider that cannot take an image (Gemini over the agy
 * CLI; the Claude CLI with images off) must still answer about a screenshot when
 * another image-capable provider is ALREADY connected: that provider reads the
 * image once, the bot's own provider gets the text. Only when nothing connected
 * can read images does the person get a plain refusal.
 */
process.env.JWT_SECRET = 'test-secret-image-fallback-xxxx'
const TMP_DB = path.join(os.tmpdir(), `cc-image-fallback-${process.pid}-${Date.now()}.db`)
process.env.DB_PATH = TMP_DB
const TMP_AGENTS = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-image-fallback-agents-'))
const TMP_KB = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-image-fallback-kb-'))
process.env.AGENT_FILES_DIR = TMP_AGENTS
process.env.KNOWLEDGE_BASE_DIR = TMP_KB

const { initDb, getDb } = await import('../../db/index.js')
const { findAgent, listMessages, runTurn } = await import('./engine.js')
const { parseIncomingImages } = await import('./attachments.js')
const { BackendError } = await import('../llm-gateway/claude-cli-backend.js')
const { imageReaderCandidates, IMAGE_READER_BATCH, readImagesAsText } = await import('./image-reader.js')
type LlmBackend = import('../llm-gateway/claude-cli-backend.js').LlmBackend
type BackendRequest = import('../llm-gateway/claude-cli-backend.js').BackendRequest
type ProviderDeps = import('./providers.js').ProviderDeps

const PNG_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='
const screenshot = (n = 1) => parseIncomingImages(Array.from({ length: n }, (_, i) => ({ name: `bug-${i + 1}.png`, media_type: 'image/png', data: PNG_B64 })))

const READING = 'Image 1: A settings page. A red banner reads "Payment failed: card declined (code 51)".'

/** A CLI-style backend that records what it was asked and answers `text`. */
function backend(seen: BackendRequest[], text: string | (() => string)): LlmBackend {
  return async req => {
    seen.push(req)
    return {
      text: typeof text === 'function' ? text() : text,
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      stopReason: 'end_turn', slot: 's1', costUsd: 0, ttftMs: 1, attempts: 1,
    }
  }
}

/** No pool seat and no Google seat unless a test injects a backend. */
const none: ProviderDeps = { hasPoolAccount: () => false, hasAntigravitySeat: () => false }

let nextUser = 10
function newUser(): number {
  const id = nextUser++
  getDb().prepare(`INSERT INTO users (id, username, password_hash, role) VALUES (?, ?, 'x', 'member')`).run(id, `u${id}`)
  return id
}

beforeAll(() => {
  if (fs.existsSync(TMP_DB)) fs.unlinkSync(TMP_DB)
  initDb()
  fs.mkdirSync(path.join(TMP_AGENTS, 'helper'))
  fs.writeFileSync(
    path.join(TMP_AGENTS, 'helper', 'agent.yaml'),
    'name: Helper\nsystem_prompt: You help.\nknowledge_folders: []\ntools: []\ncolour: blue\nversion: 1.0.0\nauthor: Test\n',
  )
})

afterAll(() => {
  try { getDb().close() } catch { /* already closed */ }
  for (const s of ['', '-wal', '-shm']) { const f = `${TMP_DB}${s}`; if (fs.existsSync(f)) fs.unlinkSync(f) }
  fs.rmSync(TMP_AGENTS, { recursive: true, force: true })
  fs.rmSync(TMP_KB, { recursive: true, force: true })
})

const gemini = () => ({ ...findAgent('helper')!, provider: 'gemini' as const, model: 'gemini-4-neon-high' })

describe('a Gemini-answered bot gets a real answer about an attached image', () => {
  it('a connected Claude account reads the image, Gemini answers from that text, and one quiet line says so', async () => {
    const user = newUser()
    const claudeSeen: BackendRequest[] = []
    const geminiSeen: BackendRequest[] = []
    const deps: ProviderDeps = { ...none, claudeBackend: backend(claudeSeen, READING), geminiBackend: backend(geminiSeen, 'The card was declined (code 51). Try another card.') }
    const out = await runTurn({ userId: user, username: 'u', agent: gemini(), text: 'Why did this fail?', images: screenshot(), env: {}, deps })

    // The reader got the real image, out of band, in a tool-less call on Claude's own model.
    expect(claudeSeen).toHaveLength(1)
    expect(claudeSeen[0].images).toEqual([{ media_type: 'image/png', data: PNG_B64 }])
    expect(claudeSeen[0].systemPrompt).toMatch(/cannot see images/)
    expect(claudeSeen[0].systemPrompt).not.toMatch(/You help\./)
    expect(claudeSeen[0].model).not.toMatch(/gemini/i)
    expect(claudeSeen[0].prompt).toContain('Why did this fail?')

    // Gemini got the reading as text: no image, no base64.
    expect(geminiSeen).toHaveLength(1)
    expect(geminiSeen[0].images).toBeUndefined()
    expect(geminiSeen[0].prompt).toContain('card declined (code 51)')
    expect(geminiSeen[0].prompt).toContain('Claude read them for you')
    expect(geminiSeen[0].prompt).toContain('Why did this fail?')
    expect(geminiSeen[0].prompt).not.toContain(PNG_B64)

    // The person: a real answer from Gemini, one quiet line, no refusal.
    const answer = out.messages.find(m => m.role === 'assistant')!
    expect(answer.content).toMatch(/declined/)
    expect(answer.provider).toBe('gemini')
    const line = out.messages.find(m => m.meta?.kind === 'images_read')!
    expect(line.role).toBe('error')
    expect(line.content).toBe('Gemini (Google AI) cannot look at images, so Claude read your image for this reply.')
    expect(out.messages.some(m => /cannot look at images, and|Couldn't/.test(m.content) && m.meta?.kind !== 'images_read')).toBe(false)

    // The reading is kept on the message (no new table, no migration) and the image is still there.
    const stored = listMessages(user, 'helper').find(r => r.role === 'user')!
    expect(stored.meta?.image_read).toEqual({ by: 'Claude', text: READING })
    expect(stored.images).toHaveLength(1)

    // Next turn, no new image: nothing is read twice, and Gemini still knows what was in the screenshot.
    await runTurn({ userId: user, username: 'u', agent: gemini(), text: 'Which code was it?', env: {}, deps })
    expect(claudeSeen).toHaveLength(1)
    expect(geminiSeen).toHaveLength(2)
    expect(geminiSeen[1].prompt).toContain('card declined (code 51)')
    expect(listMessages(user, 'helper').filter(r => r.meta?.kind === 'images_read')).toHaveLength(1)
  })

  it('several images are read together and counted in the line; a longer list is read in batches', async () => {
    const user = newUser()
    const claudeSeen: BackendRequest[] = []
    let n = 0
    const deps: ProviderDeps = { ...none, claudeBackend: backend(claudeSeen, () => `reading ${++n}`), geminiBackend: backend([], 'ok') }
    const out = await runTurn({ userId: user, username: 'u', agent: gemini(), text: 'compare', images: screenshot(3), env: {}, deps })
    expect(claudeSeen.map(r => r.images?.length)).toEqual([3])
    expect(out.messages.find(m => m.meta?.kind === 'images_read')!.content).toMatch(/Claude read your 3 images/)

    const [reader] = imageReaderCandidates(findAgent('helper')!, 'gemini', deps)
    const many = Array.from({ length: IMAGE_READER_BATCH + 1 }, () => ({ media_type: 'image/png', data: PNG_B64 }))
    expect(await readImagesAsText(reader, many, '', findAgent('helper')!)).toBe('reading 2\n\nreading 3')
    expect(claudeSeen.slice(1).map(r => r.images?.length)).toEqual([IMAGE_READER_BATCH, 1])
  })

  it('a reader that is at its limit hands over to the next connected one (Anthropic API), in a tool-less call', async () => {
    const user = newUser()
    const bodies: Record<string, unknown>[] = []
    const fetchFn = (async (_url: string, init: RequestInit) => {
      bodies.push(JSON.parse(String(init.body)))
      return new Response(JSON.stringify({ content: [{ type: 'text', text: READING }] }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }) as unknown as typeof fetch
    const geminiSeen: BackendRequest[] = []
    const deps: ProviderDeps = {
      ...none,
      claudeBackend: async () => { throw new BackendError('rate_limit', 'limit') },
      geminiBackend: backend(geminiSeen, 'Declined.'),
      fetch: fetchFn,
    }
    const out = await runTurn({ userId: user, username: 'u', agent: gemini(), text: 'why?', images: screenshot(), env: { ANTHROPIC_API_KEY: 'k' }, deps })
    expect(bodies).toHaveLength(1)
    expect(bodies[0].tools).toBeUndefined()
    expect(JSON.stringify(bodies[0].messages)).toContain('"type":"image"')
    expect(out.messages.find(m => m.meta?.kind === 'images_read')!.content).toMatch(/so Anthropic API read your image/)
    expect(geminiSeen[0].prompt).toContain('card declined (code 51)')
    expect(out.messages.find(m => m.role === 'assistant')!.content).toBe('Declined.')
  })

  it('a secret visible in a screenshot is redacted before it is stored or shown to the bot', async () => {
    const user = newUser()
    const key = `sk-ant-api03-${'A1b2C3d4'.repeat(12)}`
    const geminiSeen: BackendRequest[] = []
    const deps: ProviderDeps = { ...none, claudeBackend: backend([], `Image 1: a terminal showing ANTHROPIC_API_KEY=${key}`), geminiBackend: backend(geminiSeen, 'ok') }
    await runTurn({ userId: user, username: 'u', agent: gemini(), text: 'see', images: screenshot(), env: {}, deps })
    expect(geminiSeen[0].prompt).not.toContain(key)
    expect(JSON.stringify(listMessages(user, 'helper'))).not.toContain(key)
  })
})

describe('no image-capable provider is connected', () => {
  it('Gemini alone: a plain refusal, the image is kept, Gemini is not called; asking again once Claude is connected works without re-attaching', async () => {
    const user = newUser()
    const geminiSeen: BackendRequest[] = []
    const alone: ProviderDeps = { ...none, geminiBackend: backend(geminiSeen, 'ok') }
    const out = await runTurn({ userId: user, username: 'u', agent: gemini(), text: 'look', images: screenshot(), env: {}, deps: alone })
    const last = out.messages.at(-1)!
    expect(last.role).toBe('error')
    expect(last.content).toMatch(/Gemini \(Google AI\), which cannot look at images, and no other AI account that reads images is connected/)
    expect(last.content).toMatch(/Your image is saved in this chat/)
    expect(last.meta?.kind).toBeUndefined()
    expect(geminiSeen).toHaveLength(0)
    expect(listMessages(user, 'helper').find(r => r.role === 'user')!.images).toHaveLength(1)

    // A Claude account is connected later; the person just asks again.
    const claudeSeen: BackendRequest[] = []
    const withClaude: ProviderDeps = { ...alone, claudeBackend: backend(claudeSeen, READING) }
    const again = await runTurn({ userId: user, username: 'u', agent: gemini(), text: 'try the screenshot again', env: {}, deps: withClaude })
    expect(claudeSeen).toHaveLength(1)
    expect(claudeSeen[0].images).toHaveLength(1)
    expect(geminiSeen).toHaveLength(1)
    expect(geminiSeen[0].prompt).toContain('card declined (code 51)')
    expect(again.messages.some(m => m.role === 'assistant')).toBe(true)
  })

  it('every reader failing is a plain "try again" line, not a silent drop', async () => {
    const user = newUser()
    const geminiSeen: BackendRequest[] = []
    const deps: ProviderDeps = { ...none, claudeBackend: async () => { throw new BackendError('rate_limit', 'limit') }, geminiBackend: backend(geminiSeen, 'ok') }
    const out = await runTurn({ userId: user, username: 'u', agent: gemini(), text: 'look', images: screenshot(), env: {}, deps })
    const last = out.messages.at(-1)!
    expect(last.role).toBe('error')
    expect(last.content).toMatch(/Claude could not read it just now\. Your image is saved in this chat: send your message again/)
    expect(geminiSeen).toHaveLength(0)
    expect(listMessages(user, 'helper').find(r => r.role === 'user')!.meta?.image_read).toBeUndefined()
  })

  it('AGENT_CHAT_IMAGE_FALLBACK=0 brings the refusal back even with a reader connected', async () => {
    const user = newUser()
    const claudeSeen: BackendRequest[] = []
    const deps: ProviderDeps = { ...none, claudeBackend: backend(claudeSeen, READING), geminiBackend: backend([], 'ok') }
    const out = await runTurn({ userId: user, username: 'u', agent: gemini(), text: 'look', images: screenshot(), env: { AGENT_CHAT_IMAGE_FALLBACK: '0' }, deps })
    expect(out.messages.at(-1)!.content).toMatch(/cannot look at images/)
    expect(claudeSeen).toHaveLength(0)
  })
})

describe('the same rule for every other provider', () => {
  it('the Claude CLI with images switched off is read for by a connected OpenAI key', async () => {
    const user = newUser()
    const bodies: Record<string, unknown>[] = []
    const fetchFn = (async (url: string, init: RequestInit) => {
      bodies.push({ url, ...JSON.parse(String(init.body)) })
      return new Response(JSON.stringify({ choices: [{ message: { content: READING } }] }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }) as unknown as typeof fetch
    const claudeSeen: BackendRequest[] = []
    const deps: ProviderDeps = { ...none, claudeBackend: backend(claudeSeen, 'Declined.'), fetch: fetchFn }
    const out = await runTurn({
      userId: user, username: 'u', agent: { ...findAgent('helper')!, provider: 'claude' }, text: 'why?', images: screenshot(),
      env: { AGENT_CHAT_CLAUDE_IMAGES: '0', OPENAI_API_KEY: 'k' }, deps,
    })
    expect(bodies).toHaveLength(1)
    expect(String(bodies[0].url)).toContain('api.openai.com')
    expect(JSON.stringify(bodies[0].messages)).toContain('image_url')
    expect(claudeSeen).toHaveLength(1)
    expect(claudeSeen[0].images).toBeUndefined()
    expect(claudeSeen[0].prompt).toContain('card declined (code 51)')
    expect(out.messages.find(m => m.meta?.kind === 'images_read')!.content).toBe('Claude cannot look at images, so OpenAI read your image for this reply.')
  })

  it('providers that read images natively never use a reader', async () => {
    const user = newUser()
    const claudeSeen: BackendRequest[] = []
    const out = await runTurn({
      userId: user, username: 'u', agent: { ...findAgent('helper')!, provider: 'claude' }, text: 'why?', images: screenshot(),
      env: { OPENAI_API_KEY: 'k' }, deps: { ...none, claudeBackend: backend(claudeSeen, 'Declined.') },
    })
    expect(claudeSeen).toHaveLength(1)
    expect(claudeSeen[0].images).toHaveLength(1)
    expect(out.messages.some(m => m.meta?.kind === 'images_read')).toBe(false)
  })

  it('reader candidates: only connected, image-capable providers, never the bot\'s own, never for the scripted demo', () => {
    const agent = findAgent('helper')!
    const env = { ANTHROPIC_API_KEY: 'a', XAI_API_KEY: 'x' }
    const deps: ProviderDeps = { ...none, env, claudeBackend: backend([], ''), geminiBackend: backend([], '') }
    expect(imageReaderCandidates(agent, 'gemini', deps).map(p => p.id)).toEqual(['claude', 'anthropic', 'xai'])
    expect(imageReaderCandidates(agent, 'claude', deps).map(p => p.id)).toEqual(['anthropic', 'xai'])
    expect(imageReaderCandidates(agent, 'demo', deps)).toEqual([])
    expect(imageReaderCandidates(agent, 'gemini', { ...none, env: {} })).toEqual([])
    // The reader runs on its own default model, not the bot's Gemini model id.
    expect(imageReaderCandidates({ ...agent, model: 'gemini-4-neon-high' }, 'gemini', deps)[0].model).not.toMatch(/gemini/i)
  })

  it('an empty reading is a failure, never an empty note', async () => {
    const [reader] = imageReaderCandidates(findAgent('helper')!, 'gemini', { ...none, env: {}, claudeBackend: backend([], '   ') })
    await expect(readImagesAsText(reader, [{ media_type: 'image/png', data: PNG_B64 }], 'q', findAgent('helper')!)).rejects.toThrow(/returned nothing/)
  })
})
