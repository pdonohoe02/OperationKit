/**
 * obj 902606 — client issue list rows #11 and #13, end to end over the real
 * agentKeyGuard + objectives + MCP routers (temp DB, fixtures only).
 *
 * #11: a card an agent key files with `project` text gets a real project_id
 *      (or a clear 400 listing what is registered), the repo link is the
 *      registered repo name, project_id can be passed on create/update, and the
 *      default model matches a card made in the app.
 * #13: a plain message to a queued card is STORED (no spawn) and reaches the
 *      next start; wake:true starts it; a working card is unchanged; a bot key
 *      can stop AND re-queue a card.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import http from 'http'
import express from 'express'
import cookieParser from 'cookie-parser'
import jwt from 'jsonwebtoken'

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-agent-project-'))
process.env.DB_PATH = path.join(TMP, 'db.sqlite')
process.env.JWT_SECRET = 'test-secret-agent-project-xxxx'
process.env.TRANSCRIPT_DIR = TMP

vi.mock('node-pty', () => ({ spawn: vi.fn(), default: { spawn: vi.fn() } }))
const sendFollowUp = vi.hoisted(() => vi.fn((sid: string) => sid))
const stopSession = vi.hoisted(() => vi.fn(async () => {}))
vi.mock('../services/session-manager.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/session-manager.js')>()),
  getSessionState: () => 'review',
  sendFollowUp,
  stopSession,
}))
// workspaces.json is a host file; this suite registers repos in the DB only.
vi.mock('../services/prompt-builder-workdir.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/prompt-builder-workdir.js')>()),
  loadWorkspacesConfig: () => null,
}))

const { initDb, getDb } = await import('../db/index.js')
const { seedLegacyWorkspaces } = await import('../__fixtures__/legacy-workspaces.js')
const { createAgentKey } = await import('../lib/agent-keys.js')
const { agentKeyGuard } = await import('../middleware/agent-key-guard.js')
const { default: authRouter } = await import('./auth.js')
const { default: objectivesRouter } = await import('./objectives.js')
const { default: workspacesRouter } = await import('./workspaces.js')
const { default: agentMcpRouter, MCP_TOOLS } = await import('./agent-mcp.js')
const { getDefaultModelId, resolveObjectiveModel } = await import('../services/model-registry.js')
const { listPendingFollowUps } = await import('../services/followup-queue.js')
const { claimStartNotes, queuedNotesPromptBlock } = await import('../services/start-handoff.js')

const ADMIN_ID = 1
const WS = 'example'
const OTHER_WS = 'operator'

/** The JSON bodies these routes return, narrowed to the fields the tests read. */
interface ApiBody {
  id: number
  project_id?: number | null
  status?: string
  delivery?: string
  code?: string
  error?: string
  registered_projects?: { name: string }[]
  registered_repos?: string[]
  [field: string]: unknown
}
type Row = Record<string, unknown>
type ToolSchema = { properties: Record<string, unknown> }

let server: http.Server
let baseUrl: string
let key: string
let projectId: number
let otherWsProjectId: number
const adminCookie = () => `token=${jwt.sign({ id: ADMIN_ID, username: 'admin', role: 'admin' }, process.env.JWT_SECRET as string, { expiresIn: '1h' })}`

function mint(label: string, scopes?: string[]): string {
  const r = createAgentKey({ id: ADMIN_ID, role: 'admin' }, { label, ...(scopes ? { scopes } : {}) } as never)
  if (!r.ok) throw new Error(r.error)
  return r.key.token
}

async function call(method: string, p: string, opts: { bearer?: string; body?: unknown } = {}) {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (opts.bearer) headers.Authorization = `Bearer ${opts.bearer}`
  else headers.Cookie = adminCookie()
  const res = await fetch(`${baseUrl}${p}`, { method, headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) })
  const text = await res.text()
  let json = null as unknown as ApiBody
  try { json = JSON.parse(text) as ApiBody } catch { json = { id: 0, error: text } }
  return { status: res.status, json }
}

let rpcId = 1
async function callTool(name: string, args: Record<string, unknown>, token: string) {
  const res = await fetch(`${baseUrl}/api/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: rpcId++, method: 'tools/call', params: { name, arguments: args } }),
  })
  const json = await res.json() as { result: unknown }
  const result = json.result as { content: { text: string }[]; isError?: boolean }
  return { result, text: result.content[0].text, data: result.isError ? null : JSON.parse(result.content[0].text) }
}

const row = (id: number) => getDb().prepare('SELECT * FROM objectives WHERE id = ?').get(id) as Row
const tick = () => new Promise(r => setTimeout(r, 30))

beforeAll(async () => {
  initDb()
  const db = getDb()
  await seedLegacyWorkspaces(db)
  db.prepare(`INSERT INTO users (id, username, password_hash, role) VALUES (?, 'admin', 'x', 'admin')`).run(ADMIN_ID)
  db.prepare(`INSERT INTO settings (key, value) VALUES ('duplicate_guard_enabled', '0') ON CONFLICT(key) DO UPDATE SET value = '0'`).run()
  projectId = Number(db.prepare(`INSERT INTO projects (workspace, name) VALUES (?, 'Widget Rating')`).run(WS).lastInsertRowid)
  otherWsProjectId = Number(db.prepare(`INSERT INTO projects (workspace, name) VALUES (?, 'Elsewhere')`).run(OTHER_WS).lastInsertRowid)
  db.prepare(`INSERT INTO projects (workspace, name) VALUES (?, 'rating-app')`).run(WS)
  db.prepare(`INSERT INTO workspace_repos (workspace, name, github, repo_path) VALUES (?, 'rating-app', 'acme/rating-app', ?)`).run(WS, TMP)
  db.prepare(`INSERT INTO workspace_repos (workspace, name, github, repo_path) VALUES (?, 'other-repo', 'x/other-repo', ?)`).run(OTHER_WS, TMP)
  key = mint('Grok: Test')
  const app = express()
  app.use(express.json())
  app.use(cookieParser())
  app.use(agentKeyGuard)
  app.use('/api/auth', authRouter)
  app.use('/api/objectives', objectivesRouter)
  app.use('/api/workspaces', workspacesRouter)
  app.use('/api', agentMcpRouter)
  await new Promise<void>(r => { server = app.listen(0, '127.0.0.1', () => r()) })
  baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`
})

afterAll(async () => {
  await new Promise<void>(r => server.close(() => r()))
  try { getDb().close() } catch { /* ignore */ }
  fs.rmSync(TMP, { recursive: true, force: true })
})

beforeEach(() => {
  sendFollowUp.mockClear()
  stopSession.mockClear()
})

describe('#11 project text → project_id (agent key)', () => {
  it('a board project name resolves to its project_id (case-insensitive) and leaves no unstartable repo text', async () => {
    const r = await call('POST', '/api/objectives', { bearer: key, body: { title: 'tm 1', workspace: WS, project: 'widget rating' } })
    expect(r.status).toBe(201)
    expect(r.json.project_id).toBe(projectId)
    expect(row(r.json.id).project).toBeNull()
  })

  it('a registered repo (by name or owner/repo) keeps the canonical repo link and links the same-named project', async () => {
    for (const text of ['rating-app', 'acme/rating-app', 'Rating-App.git']) {
      const r = await call('POST', '/api/objectives', { bearer: key, body: { title: `repo ${text}`, workspace: WS, project: text } })
      expect(r.status, text).toBe(201)
      expect(row(r.json.id).project).toBe('rating-app')
      expect(r.json.project_id).not.toBeNull()
    }
  })

  it('unknown text is a 400 that lists the registered projects and repos — nothing filed', async () => {
    const before = (getDb().prepare('SELECT COUNT(*) AS n FROM objectives').get() as { n: number }).n
    const r = await call('POST', '/api/objectives', { bearer: key, body: { title: 'tm unknown', workspace: WS, project: 'widget-rating' } })
    expect(r.status).toBe(400)
    expect(r.json.code).toBe('unknown_project')
    expect(r.json.registered_projects?.map(p => p.name)).toContain('Widget Rating')
    expect(r.json.registered_repos).toContain('rating-app')
    expect(r.json.error).toMatch(/Widget Rating \(project_id \d+\)/)
    expect((getDb().prepare('SELECT COUNT(*) AS n FROM objectives').get() as { n: number }).n).toBe(before)
  })

  it('a project or repo of ANOTHER workspace is rejected (no cross-workspace match)', async () => {
    for (const text of ['Elsewhere', 'other-repo']) {
      const r = await call('POST', '/api/objectives', { bearer: key, body: { title: `x ${text}`, workspace: WS, project: text } })
      expect(r.status, text).toBe(400)
      expect(r.json.code).toBe('unknown_project')
    }
    const id = await call('POST', '/api/objectives', { bearer: key, body: { title: 'x pid', workspace: WS, project_id: otherWsProjectId } })
    expect(id.status).toBe(400)
    expect(id.json.error).toMatch(/belongs to workspace 'operator'/)
  })

  it('an explicit project_id wins over the text', async () => {
    const other = Number(getDb().prepare(`INSERT INTO projects (workspace, name) VALUES (?, 'Second')`).run(WS).lastInsertRowid)
    const r = await call('POST', '/api/objectives', { bearer: key, body: { title: 'tm pid', workspace: WS, project: 'rating-app', project_id: other } })
    expect(r.status).toBe(201)
    expect(r.json.project_id).toBe(other)
    expect(row(r.json.id).project).toBe('rating-app')
  })

  it('a person in the app keeps the old behaviour: text is stored as typed, project_id filled when it names a project', async () => {
    const r = await call('POST', '/api/objectives', { body: { title: 'app tm', workspace: WS, project: 'some-unregistered-folder' } })
    expect(r.status).toBe(201)
    expect(row(r.json.id).project).toBe('some-unregistered-folder')
    const named = await call('POST', '/api/objectives', { body: { title: 'app tm2', workspace: WS, project: 'Widget Rating' } })
    expect(named.json.project_id).toBe(projectId)
  })

  it('update: project_id over REST, and a changed project text resolves the same way (400 when unknown)', async () => {
    const c = await call('POST', '/api/objectives', { bearer: key, body: { title: 'upd', workspace: WS } })
    const id = c.json.id
    expect((await call('PUT', `/api/objectives/${id}`, { bearer: key, body: { project_id: projectId } })).json.project_id).toBe(projectId)
    expect((await call('PUT', `/api/objectives/${id}`, { bearer: key, body: { project_id: otherWsProjectId } })).status).toBe(400)
    const bad = await call('PUT', `/api/objectives/${id}`, { bearer: key, body: { project: 'nope-repo' } })
    expect(bad.status).toBe(400)
    expect(bad.json.code).toBe('unknown_project')
    const good = await call('PUT', `/api/objectives/${id}`, { bearer: key, body: { project: 'acme/rating-app' } })
    expect(good.status).toBe(200)
    expect(row(id).project).toBe('rating-app')
  })
})

describe('#11 MCP create/update take project_id; project description is not host-specific', () => {
  it('schemas carry an integer project_id and no /home/operator path', () => {
    for (const name of ['create_objective', 'update_objective']) {
      const tool = MCP_TOOLS.find(t => t.name === name)!
      const props = (tool.inputSchema as ToolSchema).properties
      expect(props.project_id, name).toMatchObject({ type: 'integer' })
      expect(JSON.stringify(props.project), name).not.toMatch(/home\/operator/)
    }
  })

  it('create_objective with project_id and update_objective with project_id', async () => {
    const created = await callTool('create_objective', { title: 'mcp pid', workspace: WS, project_id: projectId }, key)
    expect(created.result.isError).toBeFalsy()
    expect(created.data.project_id).toBe(projectId)
    const id = created.data.id
    const second = Number(getDb().prepare(`INSERT INTO projects (workspace, name) VALUES (?, 'Third')`).run(WS).lastInsertRowid)
    const upd = await callTool('update_objective', { id, project_id: second }, key)
    expect(upd.result.isError).toBeFalsy()
    expect(row(id).project_id).toBe(second)
  })

  it('create_objective with unknown project text is an error listing what is registered', async () => {
    const r = await callTool('create_objective', { title: 'mcp bad', workspace: WS, project: 'widget-rating' }, key)
    expect(r.result.isError).toBe(true)
    expect(r.text).toMatch(/400/)
    expect(r.text).toMatch(/Widget Rating/)
  })
})

describe('#11 model default parity: API card = app card', () => {
  it('a task with no model gets the board default (what the app form pre-selects), not the grunt model', async () => {
    const api = await call('POST', '/api/objectives', { bearer: key, body: { title: 'model api', workspace: WS, type: 'task' } })
    const mcp = await callTool('create_objective', { title: 'model mcp', workspace: WS, type: 'bug' }, key)
    // The app form sends the registry default explicitly (GET /api/models `default`).
    const app = await call('POST', '/api/objectives', { body: { title: 'model app', workspace: WS, type: 'task', model: getDefaultModelId() } })
    expect(row(api.json.id).model).toBe(row(app.json.id).model)
    expect(row(mcp.data.id).model).toBe(row(app.json.id).model)
    expect(resolveObjectiveModel({ type: 'task', surface: 'board' })).toBe(getDefaultModelId())
  })
})

describe('#13 a plain message never wakes a waiting card', () => {
  async function queuedCard(status = 'queue'): Promise<number> {
    const c = await call('POST', '/api/objectives', { bearer: key, body: { title: `wait ${Math.random()}`, workspace: WS } })
    getDb().prepare('UPDATE objectives SET status = ? WHERE id = ?').run(status, c.json.id)
    return c.json.id
  }

  it('queue/planning + message → stored, no spawn, card unchanged; the note reaches the next start', async () => {
    for (const status of ['queue', 'planning']) {
      const id = await queuedCard(status)
      const r = await callTool('send_message', { id, message: 'please wait for the PR, do not start' }, key)
      await tick()
      expect(r.result.isError).toBeFalsy()
      expect(r.data.delivery).toBe('stored_for_next_start')
      expect(r.data.woken).toBe(false)
      expect(r.data.confirmation).toMatch(/NOT started/)
      expect(sendFollowUp).not.toHaveBeenCalled()
      expect(row(id).status).toBe(status)
      expect(listPendingFollowUps(getDb(), id).map(n => n.message)).toEqual(['please wait for the PR, do not start'])
      // What the next start's prompt carries (startSession claims these; see session-start.handoff.test.ts).
      const block = queuedNotesPromptBlock(claimStartNotes(getDb(), id))
      expect(block).toContain('please wait for the PR, do not start')
    }
  })

  it('wake: true starts it now (and needs board:start)', async () => {
    const id = await queuedCard()
    const writeOnly = mint('write-only', ['board:read', 'board:write'])
    const refused = await call('POST', `/api/objectives/${id}/message`, { bearer: writeOnly, body: { message: 'go', wake: true } })
    expect(refused.status).toBe(403)
    const r = await call('POST', `/api/objectives/${id}/message`, { bearer: key, body: { message: 'go now', wake: true } })
    await tick()
    expect(r.status).toBe(200)
    expect(r.json.delivery).toBe('started')
    expect(row(id).status).toBe('working')
    expect(sendFollowUp).toHaveBeenCalledTimes(1)
  })

  it('a card in review is unchanged: a plain message still resumes it', async () => {
    const id = await queuedCard('review')
    const r = await call('POST', `/api/objectives/${id}/message`, { bearer: key, body: { message: 'fix the test' } })
    await tick()
    expect(r.json.delivery).toBe('started')
    expect(sendFollowUp).toHaveBeenCalledTimes(1)
  })
})

describe('#13 a bot key can stop and re-queue a card', () => {
  it('stop_objective requeue:true parks a working card in queue; plain stop still parks in review', async () => {
    const c = await call('POST', '/api/objectives', { bearer: key, body: { title: 'stop me', workspace: WS } })
    const id = c.json.id
    getDb().prepare("UPDATE objectives SET status = 'working', session_id = 'cc-x-1' WHERE id = ?").run(id)
    const r = await callTool('stop_objective', { id, requeue: true }, key)
    expect(r.result.isError).toBeFalsy()
    expect(r.data.status).toBe('queue')
    expect(row(id)).toMatchObject({ status: 'queue', session_id: null })
    expect(stopSession).toHaveBeenCalledWith('cc-x-1')

    getDb().prepare("UPDATE objectives SET status = 'working', session_id = 'cc-x-2' WHERE id = ?").run(id)
    const plain = await call('POST', `/api/objectives/${id}/stop`, { bearer: key })
    expect(plain.json.status).toBe('review')
  })

  it('the stop_objective description documents stop-and-requeue', () => {
    const tool = MCP_TOOLS.find(t => t.name === 'stop_objective')!
    expect(tool.description).toMatch(/requeue: true/)
    expect((tool.inputSchema as ToolSchema).properties.requeue).toMatchObject({ type: 'boolean' })
  })
})
