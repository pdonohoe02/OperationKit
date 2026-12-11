import { describe, it, expect } from 'vitest'
import { availableProviders, chooseProviderId, createProvider, resolveModel, toAnthropicMessages, ProviderError, ProviderUnavailableError } from './providers.js'
import { BackendError } from '../llm-gateway/claude-cli-backend.js'
import type { ChatAgent } from './agent-defs.js'
import type { ToolSpec } from './tools.js'

const agent: ChatAgent = {
  slug: 'pa', name: 'PA', description: '', avatar: 'P', colour: 'green', system_prompt: 'Be helpful.',
  knowledge_folders: [], tools: ['search'], model: null, provider: null, schedules: [], version: null, author: null, how_to_use: '', example_prompts: [], source: 'file', file: 'x',
}
const tools: ToolSpec[] = [{ type: 'function', function: { name: 'search', description: 'Search', parameters: { type: 'object', properties: { q: { type: 'string' } } } } }]
const none = { hasPoolAccount: () => false, hasAntigravitySeat: () => false }

function fakeFetch(reply: unknown, seen: { url?: string; init?: RequestInit }[]) {
  return (async (url: string, init: RequestInit) => {
    seen.push({ url, init })
    return new Response(JSON.stringify(reply), { status: 200, headers: { 'Content-Type': 'application/json' } })
  }) as unknown as typeof fetch
}

describe('provider choice', () => {
  it('agent file wins, then install default, then env, then the first one set up, else demo', () => {
    expect(chooseProviderId({ ...agent, provider: 'xai' }, 'openai', { env: {}, ...none })).toBe('xai')
    expect(chooseProviderId(agent, 'openai', { env: {}, ...none })).toBe('openai')
    expect(chooseProviderId(agent, null, { env: { AGENT_CHAT_PROVIDER: 'anthropic' }, ...none })).toBe('anthropic')
    expect(chooseProviderId(agent, null, { env: { OPENAI_API_KEY: 'k' }, ...none })).toBe('openai')
    expect(chooseProviderId(agent, null, { env: { OPENAI_API_KEY: 'k', SESSION_JAIL_CLAUDE_OAUTH_TOKEN: 't' }, ...none })).toBe('claude')
    expect(chooseProviderId(agent, null, { env: { ANTHROPIC_API_KEY: 'k' }, ...none })).toBe('anthropic')
    expect(chooseProviderId(agent, null, { env: {}, hasPoolAccount: () => true })).toBe('claude')
    expect(chooseProviderId(agent, null, { env: {}, ...none })).toBe('demo')
  })

  it('a missing key is a plain-language error naming the secret, never a value', () => {
    expect(() => createProvider('xai', agent, { env: {} })).toThrow(ProviderError)
    expect(() => createProvider('xai', agent, { env: {} })).toThrow(/XAI_API_KEY/)
    expect(() => createProvider('anthropic', agent, { env: {} })).toThrow(/ANTHROPIC_API_KEY/)
  })
})

describe('OpenAI-style providers (OpenAI, Grok, custom)', () => {
  it('sends system + tools and returns tool calls', async () => {
    const seen: { url?: string; init?: RequestInit }[] = []
    const call = { id: 'c1', type: 'function', function: { name: 'search', arguments: '{"q":"x"}' } }
    const p = createProvider('xai', agent, { env: { XAI_API_KEY: 'secret-xai' }, fetch: fakeFetch({ choices: [{ message: { content: null, tool_calls: [call] } }] }, seen) })
    expect(p.label).toBe('Grok (xAI)')
    expect(p.model).toBe('grok-4')
    const out = await p.complete({ system: 'SYS', messages: [{ role: 'user', content: 'hi' }], tools, agent })
    expect(out.toolCalls).toEqual([call])
    expect(seen[0].url).toBe('https://api.x.ai/v1/chat/completions')
    const body = JSON.parse(String(seen[0].init?.body))
    expect(body.messages[0]).toEqual({ role: 'system', content: 'SYS' })
    expect(body.tools[0].function.name).toBe('search')
    expect((seen[0].init?.headers as Record<string, string>).Authorization).toBe('Bearer secret-xai')
  })

  it('custom endpoint uses its base URL and the model from the agent file', async () => {
    const seen: { url?: string; init?: RequestInit }[] = []
    const p = createProvider('openai-compatible', { ...agent, model: 'local-model' }, {
      env: { AGENT_CHAT_OPENAI_COMPAT_BASE_URL: 'http://litellm:4000/v1/' },
      fetch: fakeFetch({ choices: [{ message: { content: 'hello' } }] }, seen),
    })
    const out = await p.complete({ system: 's', messages: [{ role: 'user', content: 'hi' }], tools: [], agent })
    expect(out).toEqual({ content: 'hello', toolCalls: [] })
    expect(seen[0].url).toBe('http://litellm:4000/v1/chat/completions')
    expect(JSON.parse(String(seen[0].init?.body)).model).toBe('local-model')
  })
})

describe('Anthropic provider', () => {
  it('converts tool history and maps tool_use back', async () => {
    const seen: { url?: string; init?: RequestInit }[] = []
    const p = createProvider('anthropic', agent, {
      env: { ANTHROPIC_API_KEY: 'k' },
      fetch: fakeFetch({ content: [{ type: 'text', text: 'Looking.' }, { type: 'tool_use', id: 'tu1', name: 'search', input: { q: 'inbox' } }] }, seen),
    })
    const out = await p.complete({
      system: 'SYS',
      messages: [
        { role: 'user', content: 'hi' },
        { role: 'assistant', content: null, tool_calls: [{ id: 'a', type: 'function', function: { name: 'search', arguments: '{"q":"a"}' } }] },
        { role: 'tool', tool_call_id: 'a', content: '{"results":[]}' },
      ],
      tools,
      agent,
    })
    expect(out.content).toBe('Looking.')
    expect(out.toolCalls).toEqual([{ id: 'tu1', type: 'function', function: { name: 'search', arguments: '{"q":"inbox"}' } }])
    const body = JSON.parse(String(seen[0].init?.body))
    expect(body.system).toBe('SYS')
    expect(body.tools[0]).toMatchObject({ name: 'search', input_schema: { type: 'object' } })
    expect(body.messages).toEqual([
      { role: 'user', content: [{ type: 'text', text: 'hi' }] },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'a', name: 'search', input: { q: 'a' } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'a', content: '{"results":[]}' }] },
    ])
  })

  it('merges consecutive tool results into one user turn', () => {
    const m = toAnthropicMessages([
      { role: 'tool', tool_call_id: 'a', content: '1' },
      { role: 'tool', tool_call_id: 'b', content: '2' },
    ])
    expect(m).toHaveLength(1)
    expect(m[0].content).toHaveLength(2)
  })
})

describe('Claude subscription provider', () => {
  it('drives the CLI backend with the tool envelope and parses tool calls out of the reply', async () => {
    const prompts: { systemPrompt: string; prompt: string }[] = []
    const p = createProvider('claude', agent, {
      env: {},
      claudeBackend: async req => {
        prompts.push(req)
        return { text: '<tool_calls>[{"name":"search","arguments":{"q":"todo"}}]</tool_calls>', usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }, stopReason: null, slot: 'b', costUsd: 0, ttftMs: null, attempts: 1 }
      },
    })
    const out = await p.complete({ system: 'You are PA.', messages: [{ role: 'user', content: 'todo?' }], tools, agent })
    expect(out.toolCalls[0].function).toEqual({ name: 'search', arguments: '{"q":"todo"}' })
    expect(prompts[0].systemPrompt).toContain('You are PA.')
    expect(prompts[0].systemPrompt).toContain('search')
  })
})

// ── images (obj 900157) ──

const PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='
const imagePart = { type: 'image_url', image_url: { url: `data:image/png;base64,${PNG_B64}` } }

describe('images in the conversation', () => {
  it('toAnthropicMessages turns an image part into a real image block, image first', () => {
    const out = toAnthropicMessages([{ role: 'user', content: [imagePart, { type: 'text', text: 'what is this?' }] }])
    expect(out).toEqual([
      {
        role: 'user',
        content: [
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG_B64 } },
          { type: 'text', text: 'what is this?' },
        ],
      },
    ])
  })

  it('a content ARRAY is never stringified into the prompt (the obj 900157 bug)', () => {
    const out = toAnthropicMessages([{ role: 'user', content: [imagePart, { type: 'text', text: 'hi' }] }])
    const text = out.flatMap(m => m.content).filter(b => b.type === 'text').map(b => (b as { text: string }).text).join()
    expect(text).toBe('hi')
    expect(text).not.toContain('image_url')
    expect(text).not.toContain('data:image')
  })

  it('a text-only conversation is unchanged', () => {
    expect(toAnthropicMessages([{ role: 'user', content: 'plain' }])).toEqual([{ role: 'user', content: [{ type: 'text', text: 'plain' }] }])
  })

  it('only providers that can actually look at an image say they can', () => {
    expect(createProvider('anthropic', agent, { env: { ANTHROPIC_API_KEY: 'k' } }).supportsImages).toBe(true)
    expect(createProvider('openai', agent, { env: { OPENAI_API_KEY: 'k' } }).supportsImages).toBe(true)
    expect(createProvider('demo', agent, { env: {} }).supportsImages).toBe(false)
    expect(createProvider('claude', agent, { env: {} }).supportsImages).toBe(true)
    expect(createProvider('claude', agent, { env: { AGENT_CHAT_CLAUDE_IMAGES: '0' } }).supportsImages).toBe(false)
  })

  it('the Claude CLI backend gets the images out of band, with markers left in the transcript', async () => {
    const seen: { prompt: string; images?: { media_type: string; data: string }[] }[] = []
    const backend = async (r: { prompt: string; images?: { media_type: string; data: string }[] }) => {
      seen.push({ prompt: r.prompt, images: r.images })
      return { text: 'ok', usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }, stopReason: null, slot: 's', costUsd: 0, ttftMs: null, attempts: 1 }
    }
    const p = createProvider('claude', agent, { env: {}, claudeBackend: backend as never })
    await p.complete({ system: 'SYS', messages: [{ role: 'user', content: [imagePart, { type: 'text', text: 'look' }] }], tools: [], agent })
    expect(seen[0].images).toEqual([{ media_type: 'image/png', data: PNG_B64 }])
    expect(seen[0].prompt).toContain('[attached image 1]')
    expect(seen[0].prompt).toContain('look')
    // The base64 never gets pasted into the text prompt.
    expect(seen[0].prompt).not.toContain(PNG_B64)
  })
})

describe('Gemini (Google AI subscription) provider (obj 902680)', () => {
  it('availableProviders reflects the connected Google AI seat state', () => {
    expect(availableProviders({ env: {}, hasPoolAccount: () => false, hasAntigravitySeat: () => false }).gemini).toBe(false)
    expect(availableProviders({ env: {}, hasPoolAccount: () => false, hasAntigravitySeat: () => true }).gemini).toBe(true)
  })

  it('chooseProviderId picks gemini when explicitly set, when a Neon model is set on a connected seat, or as fallback', () => {
    expect(chooseProviderId({ ...agent, provider: 'gemini' }, 'claude', { env: {}, ...none })).toBe('gemini')
    expect(chooseProviderId({ ...agent, model: 'gemini-4-neon-high' }, 'claude', { env: {}, hasPoolAccount: () => true, hasAntigravitySeat: () => true })).toBe('gemini')
    expect(chooseProviderId(agent, null, { env: {}, hasPoolAccount: () => false, hasAntigravitySeat: () => true })).toBe('gemini')
    // Claude still wins automatic order when both seats exist and no provider/model was picked.
    expect(chooseProviderId(agent, null, { env: {}, hasPoolAccount: () => true, hasAntigravitySeat: () => true })).toBe('claude')
  })

  it('resolveModel keeps Gemini ids on gemini and never forwards a Claude model id to agy (or vice versa)', () => {
    expect(resolveModel('gemini', { model: 'gemini-4-neon-xhigh' }, {})).toBe('gemini-4-neon-xhigh')
    expect(resolveModel('gemini', { model: 'claude-opus-5-5' }, {})).toBe('gemini-4-neon-high')
    expect(resolveModel('gemini', { model: null }, { AGENT_CHAT_GEMINI_MODEL: 'gemini-4-neon-low' })).toBe('gemini-4-neon-low')
    expect(resolveModel('claude', { model: 'gemini-4-neon-high' }, {})).toBe('claude-sonnet-5')
  })

  it('drives the Antigravity CLI backend with tool emulation and parses <tool_calls>', async () => {
    const seen: { model: string; systemPrompt: string; prompt: string }[] = []
    const p = createProvider('gemini', { ...agent, provider: 'gemini', model: 'gemini-4-neon-high' }, {
      env: {},
      geminiBackend: async req => {
        seen.push({ model: req.model, systemPrompt: req.systemPrompt, prompt: req.prompt })
        return {
          text: '<tool_calls>[{"name":"search","arguments":{"q":"roadmap"}}]</tool_calls>',
          usage: { prompt_tokens: 10, completion_tokens: 8, total_tokens: 18 },
          stopReason: 'end_turn',
          slot: 'g1',
          costUsd: 0,
          ttftMs: 40,
          attempts: 1,
          servedModel: 'gemini-4-neon-high',
        }
      },
    })
    expect(p.id).toBe('gemini')
    expect(p.label).toBe('Gemini (Google AI)')
    expect(p.model).toBe('gemini-4-neon-high')
    expect(p.supportsImages).toBe(false)
    const out = await p.complete({ system: 'You are PA.', messages: [{ role: 'user', content: 'find roadmap' }], tools, agent })
    expect(seen[0].model).toBe('gemini-4-neon-high')
    expect(seen[0].systemPrompt).toContain('You are PA.')
    expect(seen[0].systemPrompt).toContain('search')
    expect(out.toolCalls[0].function).toEqual({ name: 'search', arguments: '{"q":"roadmap"}' })
  })

  it('never falls back to Claude when no Google AI seat is available — surfaces a clear ProviderUnavailableError', async () => {
    const p = createProvider('gemini', { ...agent, provider: 'gemini' }, {
      env: {},
      geminiBackend: async () => { throw new BackendError('no_account', 'no connected Google AI seat') },
    })
    await expect(p.complete({ system: 'SYS', messages: [{ role: 'user', content: 'hi' }], tools: [], agent }))
      .rejects.toThrow(ProviderUnavailableError)
    await expect(p.complete({ system: 'SYS', messages: [{ role: 'user', content: 'hi' }], tools: [], agent }))
      .rejects.toThrow(/Google AI.*Settings → Seats/)
  })
})
