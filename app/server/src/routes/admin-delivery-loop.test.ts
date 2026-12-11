/**
 * obj 902598 — the delivery loop's admin switch.
 *  - off by default, with the default workspace, exclusions and FK allowlist;
 *  - an admin turns it on/off; every key that moves is a `setting_changes` row
 *    AND a `delivery_loop_audit` row; an unchanged PUT writes nothing;
 *  - a member and an agent key are refused (the admin facade);
 *  - bad input is a 400; the built-in exclusions (645, 961, public 176) stay
 *    even when the text no longer lists them;
 *  - it never touches another switch (auto-merge, auto-deploy, chat deploy).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import http from 'http'
import express from 'express'
import cookieParser from 'cookie-parser'
import jwt from 'jsonwebtoken'

process.env.JWT_SECRET = 'test-secret-admin-delivery-loop'
const TMP_DB = path.join(os.tmpdir(), `cc-admin-delivery-loop-${process.pid}-${Date.now()}.db`)
process.env.DB_PATH = TMP_DB

const { initDb, getDb } = await import('../db/index.js')
const { default: adminRouter } = await import('./admin.js')
const { createAgentKey } = await import('../lib/agent-keys.js')
const { readDeliveryLoopSettings } = await import('../services/delivery-loop/settings.js')
const { reservedPrMatch } = await import('../services/grant-merge.js')

let server: http.Server
let baseUrl = ''
let agentKey = ''
const tokenFor = (id: number, role: string) => jwt.sign({ id, username: `user${id}`, role }, process.env.JWT_SECRET as string, { expiresIn: '1h' })

async function call(method: string, body?: unknown, as: { cookieAs?: [number, string]; bearer?: string } = { cookieAs: [1, 'admin'] }) {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (as.bearer) headers.Authorization = `Bearer ${as.bearer}`
  if (as.cookieAs) headers.Cookie = `token=${tokenFor(as.cookieAs[0], as.cookieAs[1])}`
  const res = await fetch(`${baseUrl}/api/admin/delivery-loop`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) })
  const text = await res.text()
  let json: Record<string, unknown> | null = null
  try { json = text ? JSON.parse(text) : null } catch { /* not json */ }
  return { status: res.status, json }
}

const OTHER_SWITCHES = ['auto_merge_enabled', 'auto_deploy_enabled', 'dev_auto_deploy_enabled', 'chat_deploy_enabled']
const snapshot = () => Object.fromEntries(OTHER_SWITCHES.map(k => [k, (getDb().prepare('SELECT value FROM settings WHERE key = ?').get(k) as { value: string } | undefined)?.value ?? null]))
const count = (t: string) => (getDb().prepare(`SELECT COUNT(*) n FROM ${t}`).get() as { n: number }).n

beforeAll(async () => {
  initDb()
  const db = getDb()
  db.prepare("INSERT INTO users (id, username, password_hash, role) VALUES (1, 'user1', 'x', 'admin')").run()
  db.prepare("INSERT INTO users (id, username, password_hash, role) VALUES (2, 'user2', 'x', 'member')").run()
  const k = createAgentKey({ id: 1, role: 'admin' }, { label: 'outside bot' }) as { ok: boolean; key: { token: string }; error?: string }
  if (!k.ok) throw new Error(k.error)
  agentKey = k.key.token
  const app = express()
  app.use(express.json())
  app.use(cookieParser())
  app.use('/api/admin', adminRouter)
  await new Promise<void>(resolve => { server = app.listen(0, () => resolve()) })
  baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`
})
afterAll(() => {
  server?.close()
  try { fs.unlinkSync(TMP_DB) } catch { /* gone */ }
})

describe('/api/admin/delivery-loop', () => {
  it('ships off, with the defaults', async () => {
    const r = await call('GET')
    expect(r.status).toBe(200)
    expect(r.json).toMatchObject({ enabled: false, workspaces: ['operationkit'], fk_known: 'secret_versions:57', repo: 'your-org/operationkit' })
    // obj 902620: where to connect GitHub and what a merge needs; no tick before the first sweep.
    expect(r.json).toMatchObject({ github_connect: { path: '/settings/integrations', needs: expect.stringContaining('Pull requests: write') } })
    expect((r.json as { last_tick: unknown }).last_tick).toBeNull()
    expect(String(r.json!.excluded_prs)).toContain('operationkit#645')
    // Compared to the seed itself (lower-cased), not a literal: the OSS publish
    // rewrites repo names, and the public seed keeps its own owner/name.
    const { DELIVERY_LOOP_DEFAULT_EXCLUDED } = await import('../db/schema/delivery-loop.js')
    const seed = DELIVERY_LOOP_DEFAULT_EXCLUDED.split(',').map(x => x.trim().toLowerCase())
    expect(seed).toHaveLength(4)
    expect(seed.map(x => x.split('#')[1])).toEqual(['645', '961', '176', '179'])
    expect(r.json!.built_in_exclusions).toEqual(expect.arrayContaining(seed))
  })

  it('a member and an agent key are refused; nothing changes', async () => {
    expect((await call('PUT', { enabled: true }, { cookieAs: [2, 'member'] })).status).toBe(403)
    expect([401, 403]).toContain((await call('PUT', { enabled: true }, { bearer: agentKey })).status)
    expect(readDeliveryLoopSettings(getDb()).enabled).toBe(false)
    expect(count('delivery_loop_audit')).toBe(0)
  })

  it('bad input is a 400; an empty body is a 400', async () => {
    expect((await call('PUT', { enabled: 'yes' })).status).toBe(400)
    expect((await call('PUT', { workspaces: ['ok', '../x'] })).status).toBe(400)
    expect((await call('PUT', { excluded_prs: 5 })).status).toBe(400)
    expect((await call('PUT', {})).status).toBe(400)
    expect(readDeliveryLoopSettings(getDb()).enabled).toBe(false)
  })

  it('an admin turns it on and off; each move is audited twice (setting_changes + loop audit); no other switch moves', async () => {
    const before = snapshot()
    const on = await call('PUT', { enabled: true })
    expect(on.status).toBe(200)
    expect(on.json).toMatchObject({ enabled: true, changed: ['delivery_loop_enabled'] })
    expect(getDb().prepare("SELECT old_value, new_value, actor, actor_user_id, via FROM setting_changes WHERE key = 'delivery_loop_enabled'").all())
      .toEqual([{ old_value: '0', new_value: '1', actor: 'user1', actor_user_id: 1, via: 'admin-delivery-loop' }])
    expect(getDb().prepare("SELECT action, code, user_id FROM delivery_loop_audit WHERE key = 'setting:delivery_loop_enabled'").all())
      .toEqual([{ action: 'setting', code: 'delivery_loop_enabled', user_id: 1 }])
    // Unchanged = no new rows.
    const same = await call('PUT', { enabled: true })
    expect(same.json!.changed).toEqual([])
    expect(count('delivery_loop_audit')).toBe(1)
    expect((await call('PUT', { enabled: false })).json).toMatchObject({ enabled: false })
    expect(count('delivery_loop_audit')).toBe(2)
    expect(snapshot()).toEqual(before)
  })

  it('workspaces are normalised; the built-in exclusions stay when the text drops them', async () => {
    const r = await call('PUT', { workspaces: ['OperationKit', 'ops', 'ops'], excluded_prs: 'your-org/operationkit#1000' })
    expect(r.json).toMatchObject({ workspaces: ['operationkit', 'ops'] })
    const s = readDeliveryLoopSettings(getDb())
    const pr = (repo: string, n: number) => ({ pr_url: `https://github.com/${repo}/pull/${n}`, pr_number: n })
    for (const n of [645, 961, 1000]) expect(reservedPrMatch(pr('your-org/operationkit', n), s.excluded), String(n)).toBeTruthy()
    expect(reservedPrMatch(pr('Axia-Growth/OperationKit', 176), s.excluded)).toBeTruthy()
    expect(reservedPrMatch(pr('your-org/operationkit', 1001), s.excluded)).toBeNull()
  })
})
