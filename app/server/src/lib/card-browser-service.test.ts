/**
 * The app side of the separate card-browser container (obj 901742): the MCP
 * config the reviewer gets, and the chat tool's MCP conversation with the
 * container — driven against a REAL local HTTP server speaking the same
 * streamable-HTTP MCP shape Playwright MCP does (SSE-framed replies + a
 * session id header).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import {
  CardBrowserRefusedError,
  cardBrowserServiceProblem,
  cardBrowserServiceUrl,
  pingCardBrowser,
  remoteCardBrowserPageTitle,
  remoteCardBrowserScreenshot,
  titleFromEvaluate,
  writeRemotePlaywrightMcpConfig,
} from './card-browser-service.js'

const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex').toString('base64')

/** A stand-in for the container's MCP endpoint. Records every tool call. */
function stubMcp(navText: (url: string) => { text: string; isError?: boolean }) {
  const calls: Array<{ method: string; name?: string; args?: Record<string, unknown>; session?: string }> = []
  const deleted: string[] = []
  const server = http.createServer((req, res) => {
    if (req.method === 'DELETE') { deleted.push(String(req.headers['mcp-session-id'])); res.end(); return }
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', () => {
      const msg = JSON.parse(body)
      calls.push({ method: msg.method, name: msg.params?.name, args: msg.params?.arguments, session: req.headers['mcp-session-id'] as string | undefined })
      if (msg.id === undefined) { res.writeHead(202); res.end(); return }
      let result: unknown = {}
      if (msg.method === 'initialize') result = { protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'Playwright', version: 'x' } }
      if (msg.method === 'tools/call' && msg.params.name === 'browser_navigate') {
        const r = navText(msg.params.arguments.url)
        result = { content: [{ type: 'text', text: r.text }], ...(r.isError ? { isError: true } : {}) }
      }
      if (msg.method === 'tools/call' && msg.params.name === 'browser_evaluate') {
        result = { content: [{ type: 'text', text: '### Result\n"Evaluated title"\n### Ran Playwright code\nawait page.evaluate()' }] }
      }
      if (msg.method === 'tools/call' && msg.params.name === 'browser_take_screenshot') {
        result = { content: [{ type: 'text', text: 'shot' }, { type: 'image', data: PNG, mimeType: 'image/png' }] }
      }
      res.writeHead(200, { 'content-type': 'text/event-stream', 'mcp-session-id': 'sess-1' })
      res.end(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result })}\n\n`)
    })
  })
  return { server, calls, deleted }
}

describe('cardBrowserServiceUrl', () => {
  it('reads the review and chat endpoints separately, and refuses unusable values', () => {
    expect(cardBrowserServiceUrl('review', {} as NodeJS.ProcessEnv)).toBeNull()
    expect(cardBrowserServiceUrl('review', { CARD_BROWSER_SERVICE_URL: 'http://card-browser:8931/mcp' } as NodeJS.ProcessEnv)).toBe('http://card-browser:8931/mcp')
    expect(cardBrowserServiceProblem('ftp://card-browser/')).toMatch(/scheme/)
    expect(cardBrowserServiceProblem('http://a:b@card-browser/')).toMatch(/credentials/)
  })

  it('writes the HTTP form of the `playwright` server (same name, no command)', () => {
    const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cbs-')), 'x.mcp.json')
    writeRemotePlaywrightMcpConfig(out, 'http://card-browser:8931/mcp', 0o640)
    expect(JSON.parse(fs.readFileSync(out, 'utf8'))).toEqual({ mcpServers: { playwright: { type: 'http', url: 'http://card-browser:8931/mcp' } } })
    expect(fs.statSync(out).mode & 0o777).toBe(0o640)
  })
})

describe('remoteCardBrowserScreenshot — the chat tool over MCP', () => {
  const stub = stubMcp((url) => {
    if (url.includes('refused-http')) return { text: '### Page\n- Page URL: http://example.com/\n- HTTP status: 403 Forbidden' }
    if (url.includes('refused-https')) return { text: '### Error\nError: net::ERR_TUNNEL_CONNECTION_FAILED', isError: true }
    return { text: `### Page\n- Page URL: ${url}final\n- Page Title: ok` }
  })
  let endpoint = ''
  beforeAll(async () => {
    await new Promise<void>((r) => stub.server.listen(0, '127.0.0.1', () => r()))
    endpoint = `http://127.0.0.1:${(stub.server.address() as AddressInfo).port}/mcp`
  })
  afterAll(async () => { await new Promise<void>((r) => stub.server.close(() => r())) })

  it('resizes, navigates, waits, screenshots and closes — one session, deleted after', async () => {
    stub.calls.length = 0
    const shot = await remoteCardBrowserScreenshot(endpoint, 'https://ops.example.com/', { widthPx: 800, heightPx: 600, waitMs: 1500, timeoutMs: 5000 })
    expect(shot).toMatchObject({ finalUrl: 'https://ops.example.com/final', widthPx: 800, heightPx: 600, pngBase64: PNG })
    expect(shot.bytes).toBe(Buffer.from(PNG, 'base64').length)
    const tools = stub.calls.filter((c) => c.method === 'tools/call').map((c) => c.name)
    expect(tools).toEqual(['browser_resize', 'browser_navigate', 'browser_wait_for', 'browser_take_screenshot', 'browser_close'])
    expect(stub.calls.find((c) => c.name === 'browser_resize')?.args).toEqual({ width: 800, height: 600 })
    expect(stub.calls.find((c) => c.name === 'browser_wait_for')?.args).toEqual({ time: 1.5 })
    // Every call after initialize carries the server's session id; the session is deleted at the end.
    expect(stub.calls.slice(1).every((c) => c.session === 'sess-1')).toBe(true)
    expect(stub.deleted).toContain('sess-1')
  })

  it('reports the guard\'s 403 page and a refused https tunnel as a refusal, not a screenshot', async () => {
    await expect(remoteCardBrowserScreenshot(endpoint, 'http://refused-http/', { widthPx: 800, heightPx: 600, waitMs: 0, timeoutMs: 5000 }))
      .rejects.toBeInstanceOf(CardBrowserRefusedError)
    await expect(remoteCardBrowserScreenshot(endpoint, 'https://refused-https/', { widthPx: 800, heightPx: 600, waitMs: 0, timeoutMs: 5000 }))
      .rejects.toBeInstanceOf(CardBrowserRefusedError)
  })

  it('fails (never hangs) when the container is not reachable', async () => {
    await expect(remoteCardBrowserScreenshot('http://127.0.0.1:1/mcp', 'https://ops.example.com/', { widthPx: 800, heightPx: 600, waitMs: 0, timeoutMs: 1000 }))
      .rejects.toThrow()
  })
})

describe('remoteCardBrowserPageTitle — the smoke test over MCP (obj 902618)', () => {
  const stub = stubMcp((url) => {
    if (url.includes('refused')) return { text: '### Page\n- Page URL: http://x/\n- HTTP status: 403 Forbidden' }
    if (url.includes('untitled')) return { text: `### Page\n- Page URL: ${url}` }
    return { text: `### Page\n- Page URL: ${url}\n- Page Title: Acme Ops` }
  })
  let endpoint = ''
  beforeAll(async () => {
    await new Promise<void>((r) => stub.server.listen(0, '127.0.0.1', () => r()))
    endpoint = `http://127.0.0.1:${(stub.server.address() as AddressInfo).port}/mcp`
  })
  afterAll(async () => { await new Promise<void>((r) => stub.server.close(() => r())) })

  it('opens the page, reads the title from the navigate reply, and closes the session', async () => {
    stub.calls.length = 0
    const r = await remoteCardBrowserPageTitle(endpoint, 'http://localhost:3002/', { timeoutMs: 5000 })
    expect(r).toEqual({ finalUrl: 'http://localhost:3002/', title: 'Acme Ops' })
    expect(stub.calls.filter((c) => c.method === 'tools/call').map((c) => c.name)).toEqual(['browser_navigate', 'browser_close'])
    expect(stub.deleted).toContain('sess-1')
  })

  it('falls back to document.title when the navigate reply has no title line', async () => {
    const r = await remoteCardBrowserPageTitle(endpoint, 'http://localhost:3002/untitled', { timeoutMs: 5000 })
    expect(r.title).toBe('Evaluated title')
  })

  it('a refused page is a refusal, and an unreachable container fails fast', async () => {
    await expect(remoteCardBrowserPageTitle(endpoint, 'http://refused/', { timeoutMs: 5000 })).rejects.toBeInstanceOf(CardBrowserRefusedError)
    await expect(remoteCardBrowserPageTitle('http://127.0.0.1:1/mcp', 'http://x/', { timeoutMs: 1000 })).rejects.toThrow()
  })

  it('ping is a handshake only: no tool call, no browser launched', async () => {
    stub.calls.length = 0
    await pingCardBrowser(endpoint, 3000)
    expect(stub.calls.filter((c) => c.method === 'tools/call')).toEqual([])
    expect(stub.calls[0].method).toBe('initialize')
  })

  it('titleFromEvaluate reads the JSON string after ### Result', () => {
    expect(titleFromEvaluate('### Result\n"Hello"\n### Ran Playwright code')).toBe('Hello')
    expect(titleFromEvaluate('"Bare"')).toBe('Bare')
    expect(titleFromEvaluate('### Result\n42')).toBeNull()
    expect(titleFromEvaluate('')).toBeNull()
  })
})
