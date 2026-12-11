import { spawn } from 'child_process'
import fs from 'fs'
import os from 'os'
import path from 'path'
import {
  pickChatSeatOfKind,
  recordRateLimit,
  recordAuthFailure,
  recordEmptyTurn,
  liftEmptyTurnRest,
  getAccountLabel,
  parseResetTime,
  type AccountSlot,
  type EmptyTurnRest,
} from '../account-router.js'
import {
  ANTIGRAVITY_CLI_SUBDIR,
  ANTIGRAVITY_LOGIN_DIRNAME,
  ANTIGRAVITY_SESSION_ENV,
  antigravityApiKeyMode,
  antigravityLoginDir,
  antigravityTokenFile,
  parseAgyInitModel,
  parseAgyResult,
} from '../antigravity-engine.js'
import {
  BackendError,
  isRotatableKind,
  safeSeatLabel,
  type BackendRequest,
  type BackendResult,
  type BackendUsage,
  type LlmBackend,
  type SeatAttempt,
} from './claude-cli-backend.js'

// ── Antigravity CLI (`agy`) backend for bot chat (obj 902680) ──
//
// One bot-chat turn = one headless `agy` print-mode turn on a connected Google
// AI subscription seat. Mirrors `claude-cli-backend.ts`:
//   - PURE LLM call: a per-turn agent file (`.agents/agents/cc-chat.md`) with
//     `tools: []` strips every built-in file, shell, browser, web and subagent
//     tool, and carries the bot's translated system prompt; `--disable-slash-commands`
//     blocks skill/command expansion; no `--dangerously-skip-permissions`.
//   - Prompt goes over stdin via `--input-format stream-json` (never argv, so no
//     128 KiB limit and no chat content visible in `ps`).
//   - Per-turn throwaway HOME + cwd: only the seat's OAuth token file (and
//     non-API-key settings.json, if any) is copied read-only (no symlinks) into
//     a private 0700 temp HOME that is deleted in `finally`. The live seat dir
//     is never modified, so concurrent chat turns and active card sessions never
//     collide.
//   - Scrubbed env from scratch: zero server secrets, zero GEMINI_API_KEY /
//     GOOGLE_API_KEY / Vertex / ADC vars — subscription seat only.

export const ANTIGRAVITY_CHAT_AGENT_NAME = 'cc-chat'

const MAX_STAGED_FILE_BYTES = 8 * 1024 * 1024

const AGY_AUTH_RE = /\b(?:unauthenticated|not authenticated|not logged in|invalid_grant|authentication failed|login required|select login method|invalid credentials|token expired|sign in again)\b|\b401\b/i
const AGY_RATE_LIMIT_RE = /\b(?:rate[_ ]?limit|usage limit|quota|resource_exhausted|too many requests|limit reached|overloaded)\b|\b429\b/i

export function isAntigravityAuthError(text: string): boolean {
  return !!text && AGY_AUTH_RE.test(text)
}

export function isAntigravityRateLimitError(text: string): boolean {
  return !!text && AGY_RATE_LIMIT_RE.test(text)
}

/** Exported for tests: exact `agy` argv for a pure-LLM bot-chat turn. */
export function buildAntigravityChatArgs(model: string, timeoutMs: number): string[] {
  const timeoutSec = Math.max(1, Math.ceil(timeoutMs / 1000))
  return [
    '--agent', ANTIGRAVITY_CHAT_AGENT_NAME,
    '--input-format', 'stream-json',
    '--output-format', 'stream-json',
    '--disable-slash-commands',
    '--print-timeout', `${timeoutSec}s`,
    '--model', model,
  ]
}

/** Exported for tests: scrubbed subscription-only env for `agy` chat turns. */
export function buildAntigravityChatEnv(homeDir: string, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return {
    PATH: base.PATH ?? '/usr/local/bin:/usr/bin:/bin',
    HOME: homeDir,
    USER: 'ccuser',
    TERM: 'dumb',
    LANG: base.LANG ?? 'C.UTF-8',
    TZ: 'UTC',
    DBUS_SESSION_BUS_ADDRESS: 'unix:path=/nonexistent',
    ...ANTIGRAVITY_SESSION_ENV,
  }
}

/** Exported for tests: hop to ccuser when the server runs as root, preserving HOME/PATH/agy env. */
export function buildAntigravitySpawnCommand(env: NodeJS.ProcessEnv, args: string[], asRoot: boolean): [string, string[]] {
  if (!asRoot) return ['agy', args]
  const envPairs = [
    `HOME=${env.HOME}`,
    `PATH=${env.PATH}`,
    `TZ=${env.TZ ?? 'UTC'}`,
    `DBUS_SESSION_BUS_ADDRESS=${env.DBUS_SESSION_BUS_ADDRESS ?? 'unix:path=/nonexistent'}`,
    ...Object.entries(ANTIGRAVITY_SESSION_ENV).map(([k, v]) => `${k}=${v}`),
  ]
  return ['runuser', ['-u', 'ccuser', '--', 'env', ...envPairs, 'agy', ...args]]
}

/** Exported for tests: NDJSON user message written to `agy --input-format stream-json` stdin. */
export function buildAntigravityStdin(prompt: string): string {
  return `${JSON.stringify({ event: 'user', message: { role: 'user', content: prompt } })}\n`
}

/** Resolve ccuser's uid/gid from /etc/passwd when running as root (for 0700 staged dirs). */
function lookupCcuserIds(): { uid: number; gid: number } | null {
  try {
    const raw = fs.readFileSync('/etc/passwd', 'utf-8')
    for (const line of raw.split('\n')) {
      if (!line.startsWith('ccuser:')) continue
      const parts = line.split(':')
      const uid = Number(parts[2])
      const gid = Number(parts[3])
      if (Number.isInteger(uid) && Number.isInteger(gid)) return { uid, gid }
    }
  } catch { /* ignore */ }
  return null
}

function chownTree(dir: string, uid: number, gid: number): void {
  fs.chownSync(dir, uid, gid)
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isSymbolicLink()) continue
    if (entry.isDirectory()) chownTree(full, uid, gid)
    else fs.chownSync(full, uid, gid)
  }
}

function copyRegularFileNoFollow(src: string, dest: string): boolean {
  let st: fs.Stats
  try { st = fs.lstatSync(src) } catch { return false }
  if (!st.isFile() || st.isSymbolicLink() || st.size > MAX_STAGED_FILE_BYTES) return false
  const fd = fs.openSync(src, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW)
  try {
    const data = fs.readFileSync(fd)
    fs.writeFileSync(dest, data, { mode: 0o600 })
    return true
  } finally {
    fs.closeSync(fd)
  }
}

export interface StagedAntigravityTurn {
  turnDir: string
  turnHome: string
  turnCwd: string
  cleanup: () => void
}

/**
 * Create a private per-turn HOME (with a read-only copy of the seat's OAuth
 * token) and a private cwd containing ONLY `.agents/agents/cc-chat.md`
 * (`tools: []` + the translated system prompt).
 */
export function stageAntigravityTurnDir(
  seatHomeDir: string,
  systemPrompt: string,
  opts: { root?: string; asRoot?: boolean } = {},
): StagedAntigravityTurn {
  if (antigravityApiKeyMode(seatHomeDir)) {
    throw new BackendError('auth', 'Google AI seat is configured for API-key mode; reconnect it with Google OAuth in Settings → Seats.')
  }
  const tokenSrc = antigravityTokenFile(seatHomeDir)
  let tokenStat: fs.Stats
  try {
    tokenStat = fs.lstatSync(tokenSrc)
  } catch {
    throw new BackendError('auth', 'Google AI seat is not signed in (OAuth token file is missing).')
  }
  if (!tokenStat.isFile() || tokenStat.isSymbolicLink() || tokenStat.size <= 8) {
    throw new BackendError('auth', 'Google AI seat OAuth token file is invalid or empty.')
  }

  const root = opts.root ?? os.tmpdir()
  const turnDir = fs.mkdtempSync(path.join(root, 'cc-agy-chat-'))
  const cleanup = () => {
    try { fs.rmSync(turnDir, { recursive: true, force: true }) } catch { /* best effort */ }
  }
  try {
    const turnHome = path.join(turnDir, 'home')
    const turnCwd = path.join(turnDir, 'cwd')
    const geminiRoot = path.join(turnHome, ANTIGRAVITY_LOGIN_DIRNAME)
    const cliDir = path.join(geminiRoot, ANTIGRAVITY_CLI_SUBDIR)
    const agentDir = path.join(turnCwd, '.agents', 'agents')

    fs.mkdirSync(cliDir, { recursive: true, mode: 0o700 })
    fs.mkdirSync(agentDir, { recursive: true, mode: 0o700 })

    // Copy the token file to the same relative path under .gemini so agy finds it.
    const seatGemini = antigravityLoginDir(seatHomeDir)
    const relToken = path.relative(seatGemini, tokenSrc)
    if (!relToken || relToken.startsWith('..') || path.isAbsolute(relToken)) {
      throw new BackendError('auth', 'Google AI seat token path is outside .gemini.')
    }
    const tokenDest = path.join(geminiRoot, relToken)
    fs.mkdirSync(path.dirname(tokenDest), { recursive: true, mode: 0o700 })
    if (!copyRegularFileNoFollow(tokenSrc, tokenDest)) {
      throw new BackendError('auth', 'Could not stage Google AI seat token file.')
    }

    // Carry over settings.json (already verified not API-key mode) if present.
    const seatSettings = path.join(seatGemini, ANTIGRAVITY_CLI_SUBDIR, 'settings.json')
    copyRegularFileNoFollow(seatSettings, path.join(cliDir, 'settings.json'))

    // Pure-LLM agent file: `tools: []` removes built-in file/shell/browser tools.
    const agentDoc = [
      '---',
      `name: ${ANTIGRAVITY_CHAT_AGENT_NAME}`,
      'description: Pure LLM chat turn with no built-in tools',
      'tools: []',
      '---',
      systemPrompt,
      '',
    ].join('\n')
    fs.writeFileSync(path.join(agentDir, `${ANTIGRAVITY_CHAT_AGENT_NAME}.md`), agentDoc, { mode: 0o600 })

    fs.chmodSync(turnDir, 0o700)
    fs.chmodSync(turnHome, 0o700)
    fs.chmodSync(turnCwd, 0o700)

    const asRoot = opts.asRoot ?? (typeof process.getuid === 'function' && process.getuid() === 0)
    if (asRoot) {
      const ids = lookupCcuserIds()
      if (ids) chownTree(turnDir, ids.uid, ids.gid)
    }

    return { turnDir, turnHome, turnCwd, cleanup }
  } catch (err) {
    cleanup()
    throw err
  }
}

export interface AgyStreamState {
  text: string
  sawDelta: boolean
  resultText: string
  usage: BackendUsage | null
  stopReason: string | null
  resultError: string | null
  rateLimited: { reset?: Date; raw: string } | null
  authFailed: string | null
  ttftMs: number | null
  servedModel: string | null
}

function newAgyState(): AgyStreamState {
  return {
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
  }
}

/** Exported for tests: apply one `agy --output-format stream-json` NDJSON line. */
export function applyAntigravityStreamLine(
  line: string,
  st: AgyStreamState,
  startedAt: number,
  onText?: (delta: string) => void,
): void {
  let ev: Record<string, unknown>
  try {
    ev = JSON.parse(line) as Record<string, unknown>
  } catch {
    return
  }
  const initModel = parseAgyInitModel(ev)
  if (initModel) {
    st.servedModel = initModel
    return
  }
  if (ev.event === 'step_update' && ev.step_update && typeof ev.step_update === 'object') {
    const su = ev.step_update as Record<string, unknown>
    if (su.step_type === 'agent_response' && typeof su.text_delta === 'string' && su.text_delta.length > 0) {
      if (st.ttftMs === null) st.ttftMs = Date.now() - startedAt
      st.sawDelta = true
      st.text += su.text_delta
      onText?.(su.text_delta)
    }
    return
  }
  const res = parseAgyResult(ev)
  if (res) {
    st.usage = {
      prompt_tokens: res.input_tokens,
      completion_tokens: res.output_tokens,
      total_tokens: res.input_tokens + res.output_tokens,
    }
    if (res.status === 'SUCCESS') {
      st.stopReason = 'end_turn'
      st.resultText = res.response
      if (!st.sawDelta && res.response) {
        if (st.ttftMs === null) st.ttftMs = Date.now() - startedAt
        st.text = res.response
        onText?.(res.response)
      }
    } else {
      const msg = (res.error || res.status || 'Antigravity returned an error').trim()
      st.resultError = msg
      if (isAntigravityAuthError(msg)) st.authFailed = msg
      else if (isAntigravityRateLimitError(msg)) st.rateLimited = { reset: parseResetTime(msg) ?? undefined, raw: msg.slice(0, 500) }
    }
  }
}

/** Run one pure-LLM Gemini turn on a specific Google AI subscription seat. */
export function runAntigravityTurn(
  account: AccountSlot,
  req: BackendRequest,
  timeoutMs: number,
  opts: { homeRoot?: string } = {},
): Promise<Omit<BackendResult, 'attempts'>> {
  const startedAt = Date.now()
  const asRoot = typeof process.getuid === 'function' && process.getuid() === 0
  let staged: StagedAntigravityTurn
  try {
    staged = stageAntigravityTurnDir(account.homeDir, req.systemPrompt, { root: opts.homeRoot, asRoot })
  } catch (err) {
    if (err instanceof BackendError) return Promise.reject(new BackendError(err.kind, err.message, account.id))
    return Promise.reject(new BackendError('auth', err instanceof Error ? err.message : String(err), account.id))
  }

  const args = buildAntigravityChatArgs(req.model, timeoutMs)
  const env = buildAntigravityChatEnv(staged.turnHome)
  const [cmd, argv] = buildAntigravitySpawnCommand(env, args, asRoot)

  return new Promise((resolve, reject) => {
    const st = newAgyState()
    let stderr = ''
    let settled = false
    let emitted = false
    const proc = spawn(cmd, argv, { cwd: staged.turnCwd, env, stdio: ['pipe', 'pipe', 'pipe'] })

    const finish = () => {
      clearTimeout(timer)
      req.signal?.removeEventListener('abort', onAbort)
      staged.cleanup()
    }
    const fail = (err: BackendError) => {
      if (settled) return
      settled = true
      finish()
      try { proc.kill('SIGTERM') } catch { /* already gone */ }
      reject(err)
    }
    const timer = setTimeout(() => fail(new BackendError('timeout', `Gemini turn exceeded ${timeoutMs}ms`, account.id, emitted)), timeoutMs)
    const onAbort = () => fail(new BackendError('aborted', 'client disconnected', account.id, emitted))
    if (req.signal?.aborted) return onAbort()
    req.signal?.addEventListener('abort', onAbort)

    let lineBuf = ''
    const pushDelta = (d: string) => {
      if (req.onText) emitted = true
      if (!settled) req.onText?.(d)
    }
    proc.stdout.on('data', (chunk: Buffer) => {
      lineBuf += chunk.toString()
      let nl: number
      while ((nl = lineBuf.indexOf('\n')) >= 0) {
        const line = lineBuf.slice(0, nl).trim()
        lineBuf = lineBuf.slice(nl + 1)
        if (line) applyAntigravityStreamLine(line, st, startedAt, pushDelta)
      }
    })
    proc.stderr.on('data', (chunk: Buffer) => {
      if (stderr.length < 4000) stderr += chunk.toString()
    })
    proc.on('error', err => fail(new BackendError('cli_error', `spawn agy failed: ${err.message}`, account.id, emitted)))
    proc.on('close', code => {
      if (lineBuf.trim()) applyAntigravityStreamLine(lineBuf.trim(), st, startedAt, pushDelta)
      if (settled) return
      if (st.authFailed || (!st.usage && isAntigravityAuthError(stderr))) {
        const msg = (st.authFailed ?? stderr).slice(0, 500)
        recordAuthFailure(account.id, msg)
        return fail(new BackendError('auth', `Google AI seat ${account.id} needs sign-in: ${msg.slice(0, 200)}`, account.id, emitted))
      }
      if (st.rateLimited || (!st.usage && isAntigravityRateLimitError(stderr))) {
        const rl = st.rateLimited ?? { reset: parseResetTime(stderr) ?? undefined, raw: stderr.slice(0, 500) }
        recordRateLimit(account.id, rl.reset, rl.raw)
        if (!st.usage || st.resultError !== null) {
          return fail(new BackendError('rate_limit', 'Google AI seat rate-limited', account.id, emitted))
        }
      }
      const text = (st.text || st.resultText).trim()
      if (st.resultError !== null || code !== 0 || (!st.usage && !text)) {
        const reason = (st.resultError || stderr).trim()
        if (!reason && !st.usage) {
          const err = new BackendError('empty', `Gemini returned no answer and no error text on seat ${account.id} (exit code ${code})`, account.id, emitted)
          err.emptyRest = recordEmptyTurn(account.id, `empty Gemini chat turn (exit code ${code}, model ${req.model})`)
          return fail(err)
        }
        return fail(new BackendError('cli_error', `agy exited ${code}: ${reason ? reason.slice(0, 300) : 'no error text was given'}`, account.id, emitted))
      }
      settled = true
      finish()
      resolve({
        text: st.text || st.resultText,
        usage: st.usage ?? { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
        stopReason: st.stopReason,
        slot: account.id,
        costUsd: 0,
        ttftMs: st.ttftMs,
        servedModel: st.servedModel,
        cliVersion: null,
      })
    })

    proc.stdin.end(buildAntigravityStdin(req.prompt))
  })
}

export interface AntigravityCliBackendOptions {
  env?: NodeJS.ProcessEnv
  pick?: (filter: (a: AccountSlot) => boolean) => AccountSlot | null
  run?: typeof runAntigravityTurn
  maxAttempts?: number | (() => number)
  timeoutMs?: number
  homeRoot?: string
}

/**
 * Pool backend for Google AI (Antigravity) subscription seats (obj 902680).
 * Picks healthy `antigravity` seats, rotates across seats on rate-limit/auth/
 * empty failures before output is streamed, and NEVER fails over to Claude.
 */
export function createAntigravityCliBackend(opts: AntigravityCliBackendOptions = {}): LlmBackend {
  const pick = opts.pick ?? (filter => pickChatSeatOfKind('antigravity', filter))
  const run = opts.run ?? runAntigravityTurn
  return async req => {
    const env = opts.env ?? process.env
    const timeoutMs = opts.timeoutMs ?? (Number(env.AGENT_CHAT_TIMEOUT_MS) > 0 ? Number(env.AGENT_CHAT_TIMEOUT_MS) : 180_000)
    const maxAttempts = typeof opts.maxAttempts === 'function' ? opts.maxAttempts() : (opts.maxAttempts ?? 3)
    const triedSeats = new Set<string>()
    let lastErr: BackendError | null = null
    let attempts = 0
    const tried: SeatAttempt[] = []
    const emptyRests: EmptyTurnRest[] = []
    const labelOf = (account: AccountSlot) => safeSeatLabel(account.id, account.customLabel || account.label || getAccountLabel(account.id))

    while (attempts < maxAttempts) {
      const account = pick(a => !triedSeats.has(a.id))
      if (!account) break
      triedSeats.add(account.id)
      attempts++
      try {
        const r = await run(account, req, timeoutMs, { homeRoot: opts.homeRoot })
        return { ...r, attempts, slotLabel: labelOf(account), moved: [...tried] }
      } catch (err) {
        const be = err instanceof BackendError ? err : new BackendError('cli_error', String(err), account.id)
        lastErr = be
        if (be.emitted || !isRotatableKind(be.kind)) throw be
        tried.push({ slot: account.id, label: labelOf(account), kind: be.kind })
        if (be.emptyRest) emptyRests.push(be.emptyRest)
        console.warn(`[antigravity-cli] seat ${account.id}: ${be.kind} — trying next Google AI seat`)
      }
    }
    const finalErr: BackendError = lastErr ?? new BackendError('no_account', 'no connected Google AI seat is available')
    finalErr.tried = tried
    if (tried.length >= 2 && tried.every(t => t.kind === 'empty')) for (const r of emptyRests) liftEmptyTurnRest(r)
    throw finalErr
  }
}
