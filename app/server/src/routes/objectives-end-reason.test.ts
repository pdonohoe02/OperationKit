/**
 * obj 902605 — the end reason over the agent API, and earlier runs readable by
 * session id. HTTP against the real objectives router (cookie + API key), plus
 * the MCP get_objective / get_progress / get_output tools over a fake REST call.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import http from 'http'
import express from 'express'
import cookieParser from 'cookie-parser'
import jwt from 'jsonwebtoken'

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-end-reason-route-'))
process.env.DB_PATH = path.join(TMP, 'db.sqlite')
process.env.JWT_SECRET = 'test-secret-end-reason-route'
process.env.TRANSCRIPT_DIR = TMP

// The terminal bridge is never exercised here; keep its native module out of the import graph.
vi.mock('node-pty', () => ({ spawn: vi.fn() }))

const { getDb, initDb } = await import('../db/index.js')
const { default: objectivesRouter } = await import('./objectives.js')
const { issueApiKey } = await import('../lib/api-keys.js')
const { classifyEndReason, recordSessionEndReason } = await import('../services/session-end-reason.js')
const { getCard } = await import('./agent-mcp-helpers.js')
const { BOARD_TOOLS } = await import('./agent-mcp-board.js')

const ADMIN = 1
const MEMBER = 2
let server: http.Server
let baseUrl: string
let card: number
let other: number
let memberKey: string
const adminCookie = () => `token=${jwt.sign({ id: ADMIN, username: 'admin', role: 'admin' }, process.env.JWT_SECRET as string, { expiresIn: '1h' })}`

function transcript(sessionId: string, text: string): void {
  fs.writeFileSync(path.join(TMP, `${sessionId}.jsonl`), [
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text }] } }),
  ].join('\n') + '\n')
}

async function call(p: string, auth: Record<string, string>): Promise<{ status: number; json: any }> {
  const res = await fetch(`${baseUrl}/api/objectives${p}`, { headers: { ...auth } })
  const text = await res.text()
  let json: any = null
  try { json = JSON.parse(text) } catch { json = text }
  return { status: res.status, json }
}

beforeAll(async () => {
  initDb()
  const db = getDb()
  db.prepare(`INSERT INTO users (id, username, password_hash, role) VALUES (?, 'admin', 'x', 'admin')`).run(ADMIN)
  db.prepare(`INSERT INTO users (id, username, password_hash, role) VALUES (?, 'member', 'x', 'member')`).run(MEMBER)
  db.prepare(`INSERT INTO user_workspaces (user_id, workspace, role, objective_visibility) VALUES (?, 'ws-a', 'member', 'all')`).run(MEMBER)
  card = Number(db.prepare(
    `INSERT INTO objectives (title, workspace, created_by, status, session_id) VALUES ('reworked card', 'ws-a', ?, 'review', 'cc-er-run2')`,
  ).run(MEMBER).lastInsertRowid)
  other = Number(db.prepare(
    `INSERT INTO objectives (title, workspace, created_by, status, session_id) VALUES ('other card', 'ws-a', ?, 'review', 'cc-er-other')`,
  ).run(MEMBER).lastInsertRowid)
  // Two runs: run 1 ran out of memory, run 2 (current) also stopped early.
  db.prepare(`INSERT INTO session_intel (session_id, objective_id, started_at, ended_at) VALUES ('cc-er-run1', ?, '2026-12-07T10:00:00Z', '2026-12-07T10:00:00Z')`).run(card)
  db.prepare(`INSERT INTO session_intel (session_id, objective_id, started_at, ended_at) VALUES ('cc-er-run2', ?, '2026-12-07T11:00:00Z', '2026-12-07T11:00:00Z')`).run(card)
  db.prepare(`INSERT INTO session_intel (session_id, objective_id, started_at, ended_at) VALUES ('cc-er-other', ?, '2026-12-07T11:00:00Z', '2026-12-07T11:00:00Z')`).run(other)
  transcript('cc-er-run1', 'run one was building the bundle')
  transcript('cc-er-run2', 'run two picked it up')
  transcript('cc-er-other', 'another card')
  const GiB = 1024 ** 3
  recordSessionEndReason(db, { id: card }, 'cc-er-run1', classifyEndReason({
    jail: { status: 'exited', oomKilled: true, exitCode: 0, error: '', memoryBytes: 12 * GiB, sessionId: 'cc-er-run1', finishedAt: null },
  }))
  recordSessionEndReason(db, { id: card }, 'cc-er-run2', classifyEndReason({ limitHit: true }))

  memberKey = issueApiKey(MEMBER).token
  const app = express()
  app.use(express.json())
  app.use(cookieParser())
  app.use('/api/objectives', objectivesRouter)
  server = http.createServer(app)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address()
  baseUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`
})
afterAll(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()))
  try { getDb().close() } catch { /* ignore */ }
  fs.rmSync(TMP, { recursive: true, force: true })
})

describe('end reason over the agent API (obj 902605)', () => {
  it('GET /:id (get_objective) carries last_end_reason + the sentence', async () => {
    const r = await call(`/${card}`, { Authorization: `Bearer ${memberKey}` })
    expect(r.status).toBe(200)
    expect(r.json.last_end_reason).toBe('usage_limit')
    expect(r.json.last_end_sentence).toBe('Stopped: the AI account hit its usage limit.')
  })

  it('GET /:id/progress (get_progress) carries end_reason', async () => {
    const r = await call(`/${card}/progress`, { Authorization: `Bearer ${memberKey}` })
    expect(r.status).toBe(200)
    expect(r.json.end_reason).toMatchObject({ reason: 'usage_limit', session_id: 'cc-er-run2' })
  })

  it('GET /:id/sessions lists every run with its own end reason', async () => {
    const r = await call(`/${card}/sessions`, { Cookie: adminCookie() })
    expect(r.status).toBe(200)
    expect(r.json.sessions.map((s: any) => [s.session_id, s.end_reason, s.current])).toEqual([
      ['cc-er-run1', 'oom', false],
      ['cc-er-run2', 'usage_limit', true],
    ])
    expect(r.json.sessions[0].end_sentence).toBe('Stopped: ran out of memory (cap 12g).')
  })

  it('GET /:id/output?session_id= reads ONE earlier run; another card\'s session is a 404', async () => {
    const one = await call(`/${card}/output?session_id=cc-er-run1`, { Authorization: `Bearer ${memberKey}` })
    expect(one.status).toBe(200)
    const texts = one.json.messages.map((m: any) => m.text).join('\n')
    expect(texts).toContain('run one was building the bundle')
    expect(texts).not.toContain('run two picked it up')
    // The synthetic end line names the recorded reason, not "crash/OOM/budget".
    expect(texts).toContain('Session ended early. Stopped: ran out of memory (cap 12g).')

    const all = await call(`/${card}/output`, { Cookie: adminCookie() })
    expect(all.json.messages.map((m: any) => m.text).join('\n')).toContain('run two picked it up')

    const foreign = await call(`/${card}/output?session_id=cc-er-other`, { Cookie: adminCookie() })
    expect(foreign.status).toBe(404)
  })

  const rest = async (_m: string, p: string) => {
    const r = await call(p.replace('/api/objectives', ''), { Authorization: `Bearer ${memberKey}` })
    if (r.status >= 400) throw new Error(`${r.status} ${JSON.stringify(r.json)}`)
    return r.json
  }
  const tool = (name: string) => BOARD_TOOLS.find(t => t.name === name)!

  it('MCP get_objective returns end_reason as one field', async () => {
    const out = await getCard({ id: card }, rest as never) as Record<string, any>
    expect(out.end_reason).toMatchObject({ reason: 'usage_limit', sentence: 'Stopped: the AI account hit its usage limit.' })
  })

  it('MCP get_progress returns end_reason; get_output reads one run by session_id and lists runs', async () => {
    const p = await tool('get_progress').run({ id: card }, rest as never) as Record<string, any>
    expect(p.end_reason).toMatchObject({ reason: 'usage_limit' })
    const runs = await tool('get_output').run({ id: card, view: 'sessions' }, rest as never) as Record<string, any>
    expect(runs.sessions.map((s: any) => s.end_reason)).toEqual(['oom', 'usage_limit'])
    const one = await tool('get_output').run({ id: card, session_id: 'cc-er-run1' }, rest as never)
    expect(JSON.stringify(one)).toContain('run one was building the bundle')
    expect(JSON.stringify(one)).not.toContain('run two picked it up')
  })
})
