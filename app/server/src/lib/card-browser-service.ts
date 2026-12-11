/**
 * card-browser-service.ts — the APP side of the separate card-browser container
 * (obj 901742, public issue #154; the container side is
 * services/card-browser-server.ts).
 *
 * The app image no longer carries Chromium. When the container is configured,
 * the app reaches the browser over the same interface it always used — the
 * Playwright MCP tools — on the internal network:
 *
 *   CARD_BROWSER_SERVICE_URL       e.g. http://card-browser:8931/mcp
 *     reviewer and design-arena sessions: their per-session --mcp-config now
 *     registers `playwright` as an HTTP server at this URL instead of a stdio
 *     `npx @playwright/mcp` child in the app container.
 *   CARD_BROWSER_CHAT_SERVICE_URL  e.g. http://card-browser:8932/mcp
 *     the chat bots' `browser_screenshot` tool, served by the container under
 *     the strict chat policy (no loopback / private network / metadata).
 *
 * Neither is set = the old in-app path, which now needs a Chromium in the app
 * image (only images built before obj 901742 have one) and refuses otherwise.
 * Nothing here holds or sends a credential: the container has none to accept.
 */
import fs from 'node:fs'
import path from 'node:path'

export const CARD_BROWSER_SERVICE_URL_ENV = 'CARD_BROWSER_SERVICE_URL'
export const CARD_BROWSER_CHAT_SERVICE_URL_ENV = 'CARD_BROWSER_CHAT_SERVICE_URL'

/**
 * The configured card-browser MCP endpoint, or null when unset or malformed
 * (logged once by the caller through `cardBrowserServiceProblem`). Plain http
 * is expected: the URL is a compose service name on an internal network.
 */
export function cardBrowserServiceUrl(which: 'review' | 'chat', env: NodeJS.ProcessEnv = process.env): string | null {
  const raw = (env[which === 'review' ? CARD_BROWSER_SERVICE_URL_ENV : CARD_BROWSER_CHAT_SERVICE_URL_ENV] || '').trim()
  if (!raw) return null
  return cardBrowserServiceProblem(raw) ? null : new URL(raw).href
}

/** Why a configured service URL is unusable, or null when it is fine. */
export function cardBrowserServiceProblem(raw: string): string | null {
  let u: URL
  try { u = new URL(raw) } catch { return `not a URL: ${JSON.stringify(raw)}` }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return `unsupported scheme ${u.protocol}`
  if (u.username || u.password) return 'the URL must not carry credentials'
  if (!u.hostname) return 'the URL has no host'
  return null
}

/**
 * Write a one-server MCP config that registers the card-browser container's
 * Playwright MCP over HTTP. Same server NAME (`playwright`) as the stdio form,
 * so the session sees the same `mcp__playwright__browser_*` tools.
 */
export function writeRemotePlaywrightMcpConfig(outPath: string, url: string, mode?: number): string {
  const config = { mcpServers: { playwright: { type: 'http', url } } }
  fs.mkdirSync(path.dirname(outPath), { recursive: true })
  fs.writeFileSync(outPath, JSON.stringify(config, null, 2))
  if (mode !== undefined) fs.chmodSync(outPath, mode)
  return outPath
}

// ── A minimal MCP client for the chat screenshot tool ────────────────────────

export interface RemoteScreenshot {
  finalUrl: string
  pngBase64: string
  widthPx: number
  heightPx: number
  bytes: number
}

/** Thrown when the container's guard (or Playwright's origin list) refused the page. */
export class CardBrowserRefusedError extends Error {}

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>

interface McpContent { type: string; text?: string; data?: string }
interface McpToolResult { content?: McpContent[]; isError?: boolean }

/** One MCP session against a card-browser endpoint (each is its own isolated browser context). */
interface CardBrowserMcpSession {
  call: (name: string, args: Record<string, unknown>) => Promise<McpToolResult>
  close: (closeBrowser?: boolean) => Promise<void>
}

const textOf = (r: McpToolResult) => (r.content ?? []).filter((c) => c.type === 'text').map((c) => c.text ?? '').join('\n')

async function openCardBrowserSession(endpoint: string, deadline: number, clientName: string, fetchImpl: FetchLike): Promise<CardBrowserMcpSession> {
  let sessionId: string | null = null
  let nextId = 1

  const rpc = async (method: string, params?: unknown, notify = false): Promise<unknown> => {
    const id = notify ? undefined : nextId++
    const headers: Record<string, string> = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }
    if (sessionId) headers['mcp-session-id'] = sessionId
    const left = deadline - Date.now()
    if (left <= 0) throw new Error('the card browser did not answer in time')
    const res = await fetchImpl(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify({ jsonrpc: '2.0', method, ...(id !== undefined ? { id } : {}), ...(params !== undefined ? { params } : {}) }),
      signal: AbortSignal.timeout(left),
    })
    const sid = res.headers.get('mcp-session-id')
    if (sid) sessionId = sid
    if (notify) return null
    const raw = await res.text()
    if (!res.ok) throw new Error(`card browser ${method}: HTTP ${res.status} ${raw.slice(0, 200)}`)
    let msg: { id?: number; result?: unknown; error?: { message?: string } } | null = null
    if ((res.headers.get('content-type') || '').includes('text/event-stream')) {
      for (const line of raw.split(/\r?\n/)) {
        if (!line.startsWith('data:')) continue
        try {
          const m = JSON.parse(line.slice(5).trim())
          if (m && m.id === id) msg = m
        } catch { /* not this line */ }
      }
    } else {
      msg = JSON.parse(raw)
    }
    if (!msg) throw new Error(`card browser ${method}: no reply`)
    if (msg.error) throw new Error(`card browser ${method}: ${msg.error.message ?? 'error'}`)
    return msg.result
  }
  const call = async (name: string, args: Record<string, unknown>): Promise<McpToolResult> =>
    (await rpc('tools/call', { name, arguments: args })) as McpToolResult
  const close = async (closeBrowser = true) => {
    if (!sessionId) return
    if (closeBrowser) { try { await call('browser_close', {}) } catch { /* best effort */ } }
    try {
      await fetchImpl(endpoint, { method: 'DELETE', headers: { 'mcp-session-id': sessionId }, signal: AbortSignal.timeout(5_000) })
    } catch { /* best effort: the server reaps idle sessions */ }
  }
  try {
    await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: clientName, version: '1' } })
    await rpc('notifications/initialized', undefined, true)
  } catch (err) {
    await close()
    throw err
  }
  return { call, close }
}

/** Navigate; throw CardBrowserRefusedError when the guard or origin list refused the page. */
async function navigateOrRefuse(s: CardBrowserMcpSession, pageUrl: string): Promise<string> {
  const nav = await s.call('browser_navigate', { url: pageUrl })
  const text = textOf(nav)
  const status = /HTTP status:\s*(\d{3})/.exec(text)
  if (nav.isError || (status && status[1] === '403') || /ERR_TUNNEL_CONNECTION_FAILED|ERR_BLOCKED_BY_CLIENT|card-browser egress guard/.test(text)) {
    throw new CardBrowserRefusedError(`the card browser refused or could not open ${pageUrl}: ${text.replace(/\s+/g, ' ').slice(0, 300)}`)
  }
  return text
}

/**
 * One isolated browser context in the card-browser container: resize →
 * navigate → (wait) → screenshot → close. Every call is its own MCP session,
 * so nothing (cookies, storage, history) carries over between screenshots.
 */
export async function remoteCardBrowserScreenshot(
  endpoint: string,
  pageUrl: string,
  opts: { widthPx: number; heightPx: number; waitMs: number; timeoutMs: number },
  fetchImpl: FetchLike = fetch,
): Promise<RemoteScreenshot> {
  const deadline = Date.now() + Math.max(5_000, opts.timeoutMs + opts.waitMs + 15_000)
  const s = await openCardBrowserSession(endpoint, deadline, 'command-center-chat-browser', fetchImpl)
  try {
    await s.call('browser_resize', { width: opts.widthPx, height: opts.heightPx })
    const text = await navigateOrRefuse(s, pageUrl)
    const finalUrl = /Page URL:\s*(\S+)/.exec(text)?.[1] ?? pageUrl
    if (opts.waitMs > 0) await s.call('browser_wait_for', { time: Math.min(30, opts.waitMs / 1000) })
    const shot = await s.call('browser_take_screenshot', { type: 'png' })
    const img = (shot.content ?? []).find((c) => c.type === 'image' && typeof c.data === 'string')
    if (shot.isError || !img?.data) throw new Error(`the card browser returned no screenshot: ${textOf(shot).slice(0, 200)}`)
    const bytes = Buffer.from(img.data, 'base64').length
    return { finalUrl, pngBase64: img.data, widthPx: opts.widthPx, heightPx: opts.heightPx, bytes }
  } finally {
    await s.close()
  }
}

/** Read `document.title` from a browser_evaluate reply ("### Result\n\"…\"" in 0.0.85). */
export function titleFromEvaluate(text: string): string | null {
  const m = /### Result\s*\n([^\n]*)/.exec(text)
  const raw = (m ? m[1] : text).trim()
  if (!raw) return null
  try {
    const v = JSON.parse(raw)
    return typeof v === 'string' ? v : null
  } catch {
    return null
  }
}

export interface RemotePageTitle { finalUrl: string; title: string }

/**
 * The real smoke test (obj 902618): open a page in one isolated context of the
 * card-browser container and read its title. Proves the whole path a bot or a
 * reviewer uses: MCP endpoint → Playwright → sandboxed Chromium → egress guard.
 */
export async function remoteCardBrowserPageTitle(
  endpoint: string,
  pageUrl: string,
  opts: { timeoutMs: number },
  fetchImpl: FetchLike = fetch,
): Promise<RemotePageTitle> {
  const deadline = Date.now() + Math.max(5_000, opts.timeoutMs)
  const s = await openCardBrowserSession(endpoint, deadline, 'command-center-browser-smoke', fetchImpl)
  try {
    const text = await navigateOrRefuse(s, pageUrl)
    const finalUrl = /Page URL:\s*(\S+)/.exec(text)?.[1] ?? pageUrl
    let title = /Page Title:\s*([^\n]*)/.exec(text)?.[1]?.trim() ?? ''
    if (!title) {
      const ev = await s.call('browser_evaluate', { function: '() => document.title' })
      if (!ev.isError) title = titleFromEvaluate(textOf(ev)) ?? ''
    }
    return { finalUrl, title }
  } finally {
    await s.close()
  }
}

/**
 * Is the endpoint up? An MCP handshake only: no browser is launched. Used for
 * the Settings "running / not running" line; the smoke test above is the real check.
 */
export async function pingCardBrowser(endpoint: string, timeoutMs: number, fetchImpl: FetchLike = fetch): Promise<void> {
  const s = await openCardBrowserSession(endpoint, Date.now() + timeoutMs, 'command-center-browser-ping', fetchImpl)
  await s.close(false)
}
