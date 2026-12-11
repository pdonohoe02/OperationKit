import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import express from 'express'
import fs from 'fs'
import os from 'os'
import path from 'path'
import type { AddressInfo } from 'net'

process.env.JWT_SECRET = 'test-secret-obj-uploads-xxxx'
const TMP_DB = path.join(os.tmpdir(), `cc-obj-uploads-${process.pid}-${Date.now()}.db`)
const TMP_UPLOADS = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-obj-uploads-dir-'))
process.env.DB_PATH = TMP_DB
process.env.CC_UPLOAD_DIR = TMP_UPLOADS

const { initDb, getDb } = await import('../db/index.js')
const { registerObjectiveUploadRoutes } = await import('./objectives-uploads.js')

let baseUrl = ''
let server: ReturnType<express.Express['listen']>
let activeUser: { id: number; username: string; role: 'admin' | 'member'; workspaces: string[] } = {
  id: 1,
  username: 'owner',
  role: 'member',
  workspaces: ['example'],
}

beforeAll(async () => {
  if (fs.existsSync(TMP_DB)) fs.unlinkSync(TMP_DB)
  initDb()
  const db = getDb()
  db.prepare(`INSERT INTO users (id, username, password_hash, role) VALUES (1, 'owner', 'x', 'member'), (2, 'other', 'x', 'member')`).run()
  db.prepare(`INSERT INTO objectives (id, title, workspace, status, assigned_user_id) VALUES (501, 'Test card', 'example', 'working', 1)`).run()

  const dir = path.join(TMP_UPLOADS, '501')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'notes.txt'), 'Uploaded file body', 'utf8')

  const router = express.Router()
  router.use((req, _res, next) => {
    ;(req as unknown as { user: typeof activeUser }).user = activeUser
    next()
  })
  registerObjectiveUploadRoutes(router)

  const app = express()
  app.use('/api/objectives', router)
  await new Promise<void>(resolve => {
    server = app.listen(0, () => {
      const addr = server.address() as AddressInfo
      baseUrl = `http://127.0.0.1:${addr.port}`
      resolve()
    })
  })
})

afterAll(async () => {
  if (server) {
    ;(server as unknown as { closeAllConnections?: () => void }).closeAllConnections?.()
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
  try { getDb().close() } catch { /* already closed */ }
  for (const s of ['', '-wal', '-shm']) { const f = `${TMP_DB}${s}`; if (fs.existsSync(f)) fs.unlinkSync(f) }
  fs.rmSync(TMP_UPLOADS, { recursive: true, force: true })
})

describe('GET /api/objectives/:id/uploads/:name (obj 902815)', () => {
  it('serves an uploaded file to the card owner with safe headers', async () => {
    activeUser = { id: 1, username: 'owner', role: 'member', workspaces: ['example'] }
    const res = await fetch(`${baseUrl}/api/objectives/501/uploads/notes.txt`)
    expect(res.status).toBe(200)
    expect(await res.text()).toBe('Uploaded file body')
    expect(res.headers.get('x-content-type-options')).toBe('nosniff')
    expect(res.headers.get('content-security-policy')).toContain("default-src 'none'")
    expect(res.headers.get('content-disposition')).toContain('attachment')
  })

  it('rejects non-owners with 403 and path traversal with 400', async () => {
    activeUser = { id: 2, username: 'other', role: 'member', workspaces: ['example'] }
    const forbidden = await fetch(`${baseUrl}/api/objectives/501/uploads/notes.txt`)
    expect(forbidden.status).toBe(403)

    activeUser = { id: 1, username: 'owner', role: 'member', workspaces: ['example'] }
    const traversal = await fetch(`${baseUrl}/api/objectives/501/uploads/..%2Fsecret.txt`)
    expect(traversal.status).toBe(400)
  })
})
