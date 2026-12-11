import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

// obj 902580 — a card whose repo folder is missing must answer with the bad
// path(s) and the Settings link (409 repo_path_missing), never a bare 500, and
// its status must not change.
const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-status-repo-path-'))
process.env.DB_PATH = path.join(DIR, 'test.db')
process.env.JWT_SECRET = 'test-secret-status-repo-path'

vi.mock('node-pty', () => ({ spawn: vi.fn(), default: { spawn: vi.fn() } }))

const startSession = vi.fn()
vi.mock('./session-manager.js', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  startSession: (...a: unknown[]) => startSession(...a),
}))

const { initDb, getDb } = await import('../db/index.js')
const { runStatusChange } = await import('./objectives-status-service.js')
const { resolveWorkdir } = await import('./prompt-builder-workdir.js')

beforeAll(() => { initDb() })
afterAll(() => {
  try { getDb().close() } catch {}
  fs.rmSync(DIR, { recursive: true, force: true })
})

describe('PATCH status → working when the repo folder is missing', () => {
  it('409 with the tried paths and the Settings link; status unchanged', async () => {
    const db = getDb()
    const id = Number(db.prepare(
      `INSERT INTO objectives (title, description, status, workspace, agent_context, project)
       VALUES ('site fix', 'd', 'queue', 'your-org', 'cto', 'example-website')`,
    ).run().lastInsertRowid)
    const card = db.prepare('SELECT * FROM objectives WHERE id = ?').get(id) as Parameters<typeof resolveWorkdir>[0]
    startSession.mockImplementation(async () => resolveWorkdir(card, {
      workspaces: null,
      dbRepoEntries: () => [{ workspace: 'your-org', repo_path: '/home/operator/projects/example-website-main' }],
      existsSync: () => false,
      publicBaseUrl: () => 'https://ok.example.com',
    }))
    const req = { user: { id: 1, username: 'admin', role: 'admin' }, headers: {}, body: {}, params: {} }
    const out = await runStatusChange(req as never, id, 'working', { actor: 'user', pathway: 'test', humanTerminal: true })
    expect(out.code).toBe(409)
    const body = out.body as Record<string, unknown>
    expect(body.code).toBe('repo_path_missing')
    expect(String(body.error)).toContain('/home/operator/projects/example-website-main (repo setting, workspace your-org) — missing on this server')
    expect(String(body.error)).toContain('https://ok.example.com/settings/workspaces?workspace=your-org#repos')
    expect(body.settings_path).toBe('/settings/workspaces?workspace=your-org#repos')
    expect(body.tried_paths).toEqual([
      { source: 'workspace_repos', workspace: 'your-org', path: '/home/operator/projects/example-website-main', problem: 'missing' },
    ])
    expect((db.prepare('SELECT status FROM objectives WHERE id = ?').get(id) as { status: string }).status).toBe('queue')
  })
})
