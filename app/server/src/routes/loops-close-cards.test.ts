import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import http from 'http'
import express from 'express'
import cookieParser from 'cookie-parser'
import jwt from 'jsonwebtoken'

/*
 * obj 902832 (L-27 A7 + C3 option A): the close routes on the REAL router behind the REAL
 * agentKeyGuard, on a temp DB. The linked cards move through the real status change.
 *   - POST /:id/close {close_review_cards}: eligible review cards go to done, the rest are listed;
 *   - POST /:id/undo-close: the loop and those cards are back in review;
 *   - POST /bulk-close: several loops, each with its own result;
 *   - GET /:id carries close_cards for the person who may close; feed rows carry can_close;
 *   - complete with fyi: archived as Completed (FYI), refused when a card has a pull request;
 *   - none of the new routes is on the agent-key surface.
 */
// db/index.ts's import graph reaches node-pty; nothing here opens a terminal.
vi.mock('node-pty', () => ({ spawn: () => { throw new Error('node-pty is not available in this test') } }))

process.env.JWT_SECRET = 'test-secret-loops-close-routes-xxxxx'
const TMP_DB = path.join(os.tmpdir(), `cc-loops-close-routes-${process.pid}-${Date.now()}.db`)
process.env.DB_PATH = TMP_DB
const TMP_AGENTS = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-loops-close-routes-agents-'))
process.env.AGENT_FILES_DIR = TMP_AGENTS
process.env.AGENT_CHAT_BUILTINS = '0'

const { initDb, getDb } = await import('../db/index.js')
const { default: loopsRouter, setLoopBotDepsForTest } = await import('./loops.js')
const { agentKeyGuard, requiredScope } = await import('../middleware/agent-key-guard.js')
const { createAgentKey } = await import('../lib/agent-keys.js')

const A = 'ws-alpha'
const B = 'ws-bravo'
const ADMIN = 1 // install admin
const WS_ADMIN = 2 // admin of A (workspace role), sees all of A
const MEMBER = 3 // member of A, sees all of A
const OWN = 4 // member of A, own cards only
const ONLY_B = 5 // member of B only

const BOT_LISTS: Record<string, string[] | null> = { 'dev-bot': null, 'legal-bot': [A], 'bravo-bot': [B] }

let server: http.Server
let baseUrl: string
const cards: Record<string, number> = {}

type Res = { status: number; json: Record<string, any> }

function token(as: number): string {
  const role = as === ADMIN ? 'admin' : 'member'
  return jwt.sign({ id: as, username: `user${as}`, role }, process.env.JWT_SECRET as string, { expiresIn: '1h' })
}
const asUser = (id: number) => ({ Cookie: `token=${token(id)}` })
const asBearer = (id: number) => ({ Authorization: `Bearer ${token(id)}` })

async function call(method: string, url: string, headers: Record<string, string>, body?: unknown): Promise<Res> {
  const res = await fetch(`${baseUrl}${url}`, {
    method,
    headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  })
  return { status: res.status, json: (await res.json().catch(() => ({}))) as Record<string, any> }
}

function card(key: string, workspace: string, owner: number, status = 'working', parent: number | null = null) {
  const r = getDb()
    .prepare(
      `INSERT INTO objectives (title, description, workspace, status, type, category, created_by, assigned_user_id, origin, parent_id, updated_at)
       VALUES (?, '', ?, ?, 'task', 'general', ?, ?, 'manual', ?, datetime('now'))`,
    )
    .run(key, workspace, status, owner, owner, parent)
  cards[key] = Number(r.lastInsertRowid)
  return cards[key]
}

function key(label: string, workspaces: string[] | null, scopes?: string[]): string {
  const issued = createAgentKey({ id: ADMIN, role: 'admin' }, { label, workspaces, ...(scopes ? { scopes } : {}) })
  if (!issued.ok) throw new Error(issued.error)
  return issued.key.token
}
const bearer = (t: string) => ({ Authorization: `Bearer ${t}` })

async function startLoop(as: Record<string, string>, body: Record<string, unknown>): Promise<Res> {
  return call('POST', '/api/loops', as, { workspace: A, owner_bot: 'dev-bot', goal: 'Every part is done', ...body })
}

let keyA: string

beforeAll(async () => {
  if (fs.existsSync(TMP_DB)) fs.unlinkSync(TMP_DB)
  initDb()
  const db = getDb()
  for (const [id, role] of [[ADMIN, 'admin'], [WS_ADMIN, 'member'], [MEMBER, 'member'], [OWN, 'member'], [ONLY_B, 'member']] as const) {
    db.prepare(`INSERT OR REPLACE INTO users (id, username, password_hash, role) VALUES (?, ?, 'x', ?)`).run(id, `user${id}`, role)
  }
  for (const ws of [A, B]) db.prepare(`INSERT OR IGNORE INTO workspaces (slug, name) VALUES (?, ?)`).run(ws, ws)
  const member = db.prepare(`INSERT INTO user_workspaces (user_id, workspace, role, objective_visibility) VALUES (?, ?, ?, ?)`)
  member.run(WS_ADMIN, A, 'admin', 'all')
  member.run(MEMBER, A, 'member', 'all')
  member.run(OWN, A, 'member', 'own')
  member.run(ONLY_B, B, 'member', 'all')

  setLoopBotDepsForTest({
    installedBotSlugs: () => Object.keys(BOT_LISTS),
    botWorkspaceAllowlist: slug => (slug in BOT_LISTS ? BOT_LISTS[slug] : []),
    botMayUseWorkspace: (slug, ws) => {
      const l = slug in BOT_LISTS ? BOT_LISTS[slug] : []
      return l === null || l.includes(ws)
    },
  })

  keyA = key('alpha connector', [A])

  const app = express()
  app.use(express.json())
  app.use(cookieParser())
  app.use(agentKeyGuard)
  app.use('/api/loops', loopsRouter)
  await new Promise<void>(resolve => { server = app.listen(0, () => resolve()) })
  const addr = server.address()
  baseUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`
})

afterAll(async () => {
  setLoopBotDepsForTest(null)
  await new Promise<void>(resolve => server.close(() => resolve()))
  try { fs.unlinkSync(TMP_DB) } catch { /* gone */ }
})


const OUT = [{ criterion: 'Part', evidence: 'Checked' }]
const statusOf = (id: number) => (getDb().prepare('SELECT status FROM objectives WHERE id = ?').get(id) as { status: string }).status
let seq = 0
async function reviewLoop(cardKeys: Array<[string, string]>, opts: { complete?: boolean } = {}): Promise<number> {
  const r = await startLoop(asUser(ADMIN), { title: `Close me ${++seq} ${Date.now()}`, file_anyway: true })
  const id = r.json.loop.id as number
  const ids = cardKeys.map(([k, status]) => card(`${k}-${seq}`, A, ADMIN, status))
  if (ids.length) {
    const linked = await call('POST', `/api/loops/${id}/cards`, bearer(keyA), { card_ids: ids, as_bot: 'dev-bot' })
    expect(linked.status).toBe(200)
  }
  if (opts.complete !== false) {
    const done = await call('POST', `/api/loops/${id}/complete`, bearer(keyA), { summary: 'Built', outcomes: OUT, as_bot: 'dev-bot' })
    expect(done.status).toBe(200)
  }
  return id
}
const cid = (k: string) => cards[`${k}-${seq}`]

beforeAll(() => {
  getDb().prepare("INSERT INTO settings (key, value) VALUES ('loops_enabled', '1') ON CONFLICT(key) DO UPDATE SET value = '1'").run()
})

describe('close also closes linked review cards', () => {
  it('the loop page is told which review cards the close would mark done and which stay open', async () => {
    const id = await reviewLoop([['clean', 'review'], ['failed', 'review'], ['finished', 'done']])
    getDb().prepare("UPDATE objectives SET ai_review_verdict = 'fail' WHERE id = ?").run(cid('failed'))
    const d = await call('GET', `/api/loops/${id}`, asUser(ADMIN))
    expect(d.json.viewer.can_close).toBe(true)
    expect(d.json.close_cards.eligible.map((c: { id: number }) => c.id)).toEqual([cid('clean')])
    expect(d.json.close_cards.held).toEqual([expect.objectContaining({ id: cid('failed'), reasons: ['its AI review failed'] })])
    // A member who may not close, and a key, get no close plan.
    expect((await call('GET', `/api/loops/${id}`, asUser(MEMBER))).json.close_cards).toBeNull()
    expect((await call('GET', `/api/loops/${id}`, bearer(keyA))).json.close_cards).toBeNull()
  })

  it('close_review_cards: true marks the eligible cards done through the real status change; undo restores them', async () => {
    const id = await reviewLoop([['clean', 'review'], ['failed', 'review']])
    getDb().prepare("UPDATE objectives SET ai_review_verdict = 'fail' WHERE id = ?").run(cid('failed'))
    const r = await call('POST', `/api/loops/${id}/close`, asUser(ADMIN), { close_review_cards: true })
    expect(r.status).toBe(200)
    expect(r.json.loop.state).toBe('closed')
    expect(r.json.closed_cards).toEqual([cid('clean')])
    expect(r.json.held_cards.map((c: { id: number }) => c.id)).toEqual([cid('failed')])
    expect(statusOf(cid('clean'))).toBe('done')
    expect(statusOf(cid('failed'))).toBe('review')
    const audit = getDb().prepare('SELECT actor, pathway, to_status FROM objective_audit WHERE objective_id = ? ORDER BY id DESC LIMIT 1').get(cid('clean'))
    expect(audit).toMatchObject({ actor: 'user', pathway: 'loop-close', to_status: 'done' })

    // Undo: someone else may not; the closer may.
    expect((await call('POST', `/api/loops/${id}/undo-close`, asUser(WS_ADMIN), {})).status).toBe(403)
    const undo = await call('POST', `/api/loops/${id}/undo-close`, asUser(ADMIN), {})
    expect(undo.status).toBe(200)
    expect(undo.json.loop.state).toBe('review')
    expect(undo.json.restored_cards).toEqual([cid('clean')])
    expect(statusOf(cid('clean'))).toBe('review')
    expect((await call('POST', `/api/loops/${id}/undo-close`, asUser(ADMIN), {})).status).toBe(409)
  })

  it('without the flag no card moves (the old behaviour), and a bad flag is a 400', async () => {
    const id = await reviewLoop([['clean', 'review']])
    expect((await call('POST', `/api/loops/${id}/close`, asUser(ADMIN), { close_review_cards: 'yes' })).status).toBe(400)
    const r = await call('POST', `/api/loops/${id}/close`, asUser(ADMIN), {})
    expect(r.status).toBe(200)
    expect(r.json.closed_cards).toEqual([])
    expect(statusOf(cid('clean'))).toBe('review')
  })

  it('bulk close: each loop gets its own result; one refusal does not stop the rest', async () => {
    const ready = await reviewLoop([['clean', 'review']])
    const readyCard = cid('clean')
    const stillOpen = await reviewLoop([], { complete: false })
    const r = await call('POST', '/api/loops/bulk-close', asUser(ADMIN), { ids: [ready, `L-${stillOpen}`, 999999], close_review_cards: true })
    expect(r.status).toBe(200)
    expect(r.json.ok).toBe(false)
    expect(r.json.results).toEqual([
      expect.objectContaining({ id: ready, ok: true, closed_cards: [readyCard] }),
      expect.objectContaining({ id: stillOpen, ok: false, code: 'invalid_transition' }),
      expect.objectContaining({ id: 999999, ok: false, code: 'not_found' }),
    ])
    expect(statusOf(readyCard)).toBe('done')
    expect((await call('POST', '/api/loops/bulk-close', asUser(ADMIN), { ids: [] })).status).toBe(400)
  })

  it('feed rows say which loops this person may close with one click', async () => {
    const id = await reviewLoop([])
    const row = (r: Res) => (r.json.loops as Array<{ id: number; can_close?: boolean }>).find(l => l.id === id)
    expect(row(await call('GET', '/api/loops?status=review&limit=50', asUser(ADMIN)))?.can_close).toBe(true)
    expect(row(await call('GET', '/api/loops?status=review&limit=50', asUser(MEMBER)))?.can_close).toBe(false)
    expect(row(await call('GET', '/api/loops?status=review&limit=50', bearer(keyA)))?.can_close).toBe(false)
    expect(row(await call('GET', '/api/loops/feed?limit=50', asUser(ADMIN)))?.can_close).toBe(true)
  })

  it('a bot, an agent key and a bearer token never close, undo or bulk-close', async () => {
    const id = await reviewLoop([['clean', 'review']])
    for (const path of [`/api/loops/${id}/close`, `/api/loops/${id}/undo-close`, '/api/loops/bulk-close']) {
      const viaKey = await call('POST', path, bearer(keyA), { ids: [id], close_review_cards: true, as_bot: 'dev-bot' })
      expect(viaKey.status, path).toBe(403)
      const viaBearer = await call('POST', path, asBearer(ADMIN), { ids: [id], close_review_cards: true })
      expect(viaBearer.status, path).toBe(403)
      expect(viaBearer.json.code, path).toBe('browser_only')
    }
    expect(requiredScope('POST', `/api/loops/${id}/undo-close`, {})).toEqual({ kind: 'off_surface' })
    expect(requiredScope('POST', '/api/loops/bulk-close', {})).toEqual({ kind: 'off_surface' })
    expect(statusOf(cid('clean'))).toBe('review')
  })
})

describe('Completed (FYI) over the API', () => {
  it('refused when a linked card has a pull request; the loop stays open', async () => {
    const id = await reviewLoop([['shipped', 'done']], { complete: false })
    getDb().prepare("UPDATE objectives SET pr_number = 12, pr_url = 'https://github.com/a/b/pull/12' WHERE id = ?").run(cid('shipped'))
    const r = await call('POST', `/api/loops/${id}/complete`, bearer(keyA), { summary: 'FYI', outcomes: OUT, fyi: true, as_bot: 'dev-bot' })
    expect(r.status).toBe(409)
    expect(r.json.code).toBe('fyi_not_allowed')
    expect(r.json.card_ids).toEqual([cid('shipped')])
    expect((await call('GET', `/api/loops/${id}`, asUser(ADMIN))).json.state).toBe('open')
  })

  it('a loop with no shipped change is archived as Completed (FYI) and is not in Ready to close', async () => {
    const id = await reviewLoop([['never-ran', 'cancelled']], { complete: false })
    const r = await call('POST', `/api/loops/${id}/complete`, bearer(keyA), { summary: 'Looked, nothing to change', outcomes: OUT, fyi: true, as_bot: 'dev-bot' })
    expect(r.status).toBe(200)
    expect(r.json.loop).toMatchObject({ state: 'closed', display_status: 'closed', status_label: 'Completed (FYI)', completion_kind: 'fyi' })
    const ready = await call('GET', '/api/loops?status=review&limit=50', asUser(ADMIN))
    expect((ready.json.loops as Array<{ id: number }>).some(l => l.id === id)).toBe(false)
    const archived = await call('GET', '/api/loops?status=closed&limit=50', asUser(ADMIN))
    expect((archived.json.loops as Array<{ id: number }>).some(l => l.id === id)).toBe(true)
    // A person's close on it is refused (it is already archived); they may reopen it.
    expect((await call('POST', `/api/loops/${id}/close`, asUser(ADMIN), {})).status).toBe(409)
    expect((await call('POST', `/api/loops/${id}/reopen`, asUser(ADMIN), {})).json.loop.state).toBe('open')
  })
})
