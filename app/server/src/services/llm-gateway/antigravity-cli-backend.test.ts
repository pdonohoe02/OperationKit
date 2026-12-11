import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import {
  ANTIGRAVITY_CHAT_AGENT_NAME,
  applyAntigravityStreamLine,
  buildAntigravityChatArgs,
  buildAntigravityChatEnv,
  buildAntigravitySpawnCommand,
  buildAntigravityStdin,
  createAntigravityCliBackend,
  isAntigravityAuthError,
  isAntigravityRateLimitError,
  stageAntigravityTurnDir,
} from './antigravity-cli-backend.js'
import { BackendError } from './claude-cli-backend.js'
import type { AccountSlot } from '../account-router.js'

const seat = (id: string, homeDir: string, label?: string): AccountSlot => ({
  id,
  label: label ?? `Google AI ${id}`,
  kind: 'antigravity',
  priority: 0,
  homeDir,
  sessionsToday: 0,
  tokensToday: 0,
  costToday: 0,
  lastRateLimit: null,
  rateLimitResetsAt: null,
  activeSessions: [],
  usageLog: [],
})

function writeFakeSeatLogin(homeDir: string, extraSettings?: Record<string, unknown>): void {
  const dir = path.join(homeDir, '.gemini', 'antigravity-cli')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'antigravity-oauth-token'), JSON.stringify({ fake: 'token-for-unit-tests-0000' }))
  if (extraSettings) {
    fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify(extraSettings))
  }
}

let tmpDir: string

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-agy-chat-test-'))
})

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true })
})

describe('antigravity-cli-backend pure builders', () => {
  it('builds pure-LLM print args without --dangerously-skip-permissions', () => {
    const args = buildAntigravityChatArgs('gemini-4-neon-high', 90_000)
    expect(args).toEqual([
      '--agent', ANTIGRAVITY_CHAT_AGENT_NAME,
      '--input-format', 'stream-json',
      '--output-format', 'stream-json',
      '--disable-slash-commands',
      '--print-timeout', '90s',
      '--model', 'gemini-4-neon-high',
    ])
    expect(args).not.toContain('--dangerously-skip-permissions')
  })

  it('scrubs the env so no API key or server secret reaches agy', () => {
    const env = buildAntigravityChatEnv('/tmp/turn-home', {
      PATH: '/usr/local/bin:/usr/bin',
      GEMINI_API_KEY: 'AIza-secret',
      GOOGLE_API_KEY: 'AIza-other',
      ANTHROPIC_API_KEY: 'sk-ant-secret',
      JWT_SECRET: 'jwt-secret',
    })
    expect(env.HOME).toBe('/tmp/turn-home')
    expect(env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBe('true')
    expect(env.AGY_CLI_DISABLE_AUTO_UPDATE).toBe('1')
    expect(env.GEMINI_API_KEY).toBeUndefined()
    expect(env.GOOGLE_API_KEY).toBeUndefined()
    expect(env.ANTHROPIC_API_KEY).toBeUndefined()
    expect(env.JWT_SECRET).toBeUndefined()
  })

  it('hops to ccuser when root and runs agy directly when non-root', () => {
    const env = buildAntigravityChatEnv('/tmp/turn-home', { PATH: '/usr/bin' })
    const [rootCmd, rootArgv] = buildAntigravitySpawnCommand(env, ['--model', 'gemini-4-neon-high'], true)
    expect(rootCmd).toBe('runuser')
    expect(rootArgv).toContain('HOME=/tmp/turn-home')
    expect(rootArgv).toContain('AGY_CLI_FORCE_FILE_TOKEN_STORAGE=true')
    expect(rootArgv.slice(-3)).toEqual(['agy', '--model', 'gemini-4-neon-high'])

    expect(buildAntigravitySpawnCommand(env, ['--model', 'gemini-4-neon-high'], false)).toEqual([
      'agy',
      ['--model', 'gemini-4-neon-high'],
    ])
  })

  it('formats stdin as a stream-json user event', () => {
    const line = buildAntigravityStdin('Hello Gemini')
    expect(line.endsWith('\n')).toBe(true)
    expect(JSON.parse(line)).toEqual({ event: 'user', message: { role: 'user', content: 'Hello Gemini' } })
  })
})

describe('stageAntigravityTurnDir', () => {
  it('stages a private token copy + tools:[] agent file and cleans up cleanly', () => {
    const seatHome = path.join(tmpDir, 'seat-1')
    writeFakeSeatLogin(seatHome)
    const staged = stageAntigravityTurnDir(seatHome, 'You are a helpful bot.', { root: tmpDir, asRoot: false })
    try {
      const tokenCopy = path.join(staged.turnHome, '.gemini', 'antigravity-cli', 'antigravity-oauth-token')
      expect(fs.existsSync(tokenCopy)).toBe(true)
      const agentMd = fs.readFileSync(path.join(staged.turnCwd, '.agents', 'agents', `${ANTIGRAVITY_CHAT_AGENT_NAME}.md`), 'utf-8')
      expect(agentMd).toContain('tools: []')
      expect(agentMd).toContain('You are a helpful bot.')
    } finally {
      staged.cleanup()
    }
    expect(fs.existsSync(staged.turnDir)).toBe(false)
  })

  it('refuses API-key mode seats and missing token files', () => {
    const apiSeat = path.join(tmpDir, 'seat-api')
    writeFakeSeatLogin(apiSeat, { modelProvider: 'gemini' })
    expect(() => stageAntigravityTurnDir(apiSeat, 'sys', { root: tmpDir, asRoot: false })).toThrow(/API-key mode/)

    const emptySeat = path.join(tmpDir, 'seat-empty')
    fs.mkdirSync(emptySeat, { recursive: true })
    expect(() => stageAntigravityTurnDir(emptySeat, 'sys', { root: tmpDir, asRoot: false })).toThrow(/not signed in/)
  })
})

describe('applyAntigravityStreamLine & error classification', () => {
  const emptyState = () => ({
    text: '',
    sawDelta: false,
    resultText: '',
    usage: null,
    stopReason: null,
    resultError: null,
    rateLimited: null,
    authFailed: null,
    ttftMs: null,
    servedModel: null,
  })

  it('extracts init model, text deltas, and result usage', () => {
    const st = emptyState()
    const deltas: string[] = []
    applyAntigravityStreamLine(JSON.stringify({ event: 'init', init: { model: 'gemini-4-neon-high' } }), st, Date.now(), d => deltas.push(d))
    applyAntigravityStreamLine(JSON.stringify({ event: 'step_update', step_update: { step_type: 'agent_response', text_delta: 'Hi ' } }), st, Date.now(), d => deltas.push(d))
    applyAntigravityStreamLine(JSON.stringify({ event: 'step_update', step_update: { step_type: 'agent_response', text_delta: 'there' } }), st, Date.now(), d => deltas.push(d))
    applyAntigravityStreamLine(JSON.stringify({
      event: 'result',
      result: { status: 'SUCCESS', response: 'Hi there', usage: { input_tokens: 100, output_tokens: 12 } },
    }), st, Date.now(), d => deltas.push(d))

    expect(st.servedModel).toBe('gemini-4-neon-high')
    expect(deltas).toEqual(['Hi ', 'there'])
    expect(st.text).toBe('Hi there')
    expect(st.usage).toEqual({ prompt_tokens: 100, completion_tokens: 12, total_tokens: 112 })
    expect(st.resultError).toBeNull()
  })

  it('classifies auth and rate-limit result errors', () => {
    const st1 = emptyState()
    applyAntigravityStreamLine(JSON.stringify({ event: 'result', result: { status: 'ERROR', error: 'authentication failed: invalid_grant' } }), st1, Date.now())
    expect(st1.authFailed).toContain('invalid_grant')
    expect(isAntigravityAuthError('Not logged in')).toBe(true)

    const st2 = emptyState()
    applyAntigravityStreamLine(JSON.stringify({ event: 'result', result: { status: 'ERROR', error: '5-hour usage limit reached (RESOURCE_EXHAUSTED)' } }), st2, Date.now())
    expect(st2.rateLimited).not.toBeNull()
    expect(isAntigravityRateLimitError('HTTP 429 too many requests')).toBe(true)
  })
})

describe('createAntigravityCliBackend rotation', () => {
  it('rotates across Google AI seats on rate limit and fails with no_account when none are available', async () => {
    const s1 = seat('g1', '/tmp/g1', 'Ultra 1')
    const s2 = seat('g2', '/tmp/g2', 'Ultra 2')
    const seen: string[] = []
    const backend = createAntigravityCliBackend({
      pick: filter => [s1, s2].find(filter) ?? null,
      run: async account => {
        seen.push(account.id)
        if (account.id === 'g1') throw new BackendError('rate_limit', 'quota reached', 'g1')
        return {
          text: 'Hello from Gemini',
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
          stopReason: 'end_turn',
          slot: account.id,
          costUsd: 0,
          ttftMs: 50,
          servedModel: 'gemini-4-neon-high',
          cliVersion: null,
        }
      },
    })
    const res = await backend({ model: 'gemini-4-neon-high', systemPrompt: 'sys', prompt: 'hi' })
    expect(seen).toEqual(['g1', 'g2'])
    expect(res.text).toBe('Hello from Gemini')
    expect(res.servedModel).toBe('gemini-4-neon-high')
    expect(res.moved).toEqual([{ slot: 'g1', label: 'Ultra 1', kind: 'rate_limit' }])

    const noneBackend = createAntigravityCliBackend({ pick: () => null })
    await expect(noneBackend({ model: 'gemini-4-neon-high', systemPrompt: 'sys', prompt: 'hi' })).rejects.toMatchObject({ kind: 'no_account' })
  })
})
