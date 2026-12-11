/**
 * obj 902608 (client issue #17): issuing a break-glass admin password
 * (install/admin-password.sh) re-ran the whole install bootstrap, which archived
 * a real client workspace that had a repo and secrets but no cards yet.
 *
 *  - `password_only` sets the admin's setup password and nothing else.
 *  - The full bootstrap archives only code-seeded samples with no data, logs
 *    every workspace it keeps with the reason, and lists archived workspaces
 *    that hold data (read-only repair report).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import bcrypt from 'bcrypt'

const TMP_DB = path.join(os.tmpdir(), `cc-bootstrap-pw-only-${process.pid}-${Date.now()}.db`)
process.env.DB_PATH = TMP_DB
// The shipped sample list is empty; give this run two neutral sample slugs.
const SAMPLES_FILE = path.join(os.tmpdir(), `cc-bootstrap-samples-${process.pid}-${Date.now()}.json`)
fs.writeFileSync(SAMPLES_FILE, JSON.stringify({ sample_workspaces: ['sample-one', 'sample-two'] }))
process.env.CC_SAMPLE_WORKSPACES_FILE = SAMPLES_FILE

const { initDb, getDb } = await import('../db/index.js')
const { runBootstrap, validateBootstrapInput } = await import('./install-bootstrap.js')
const { CODE_SEEDED_SAMPLE_WORKSPACE_SLUGS } = await import('../services/install-sample-workspaces.js')

const CLIENT = 'example-capital'
const REAL = 'partner-firm'
const [SAMPLE, SAMPLE_WITH_REPO] = CODE_SEEDED_SAMPLE_WORKSPACE_SLUGS
if (SAMPLE !== 'sample-one' || SAMPLE_WITH_REPO !== 'sample-two') throw new Error('sample list override not applied')
const base = { client_slug: CLIENT, client_name: 'Example Capital', admin_username: 'admin' }

type Snap = { ws: unknown[]; agents: unknown[]; members: unknown[] }
const snap = (): Snap => {
  const db = getDb()
  return {
    ws: db.prepare('SELECT slug, archived FROM workspaces ORDER BY slug').all(),
    agents: db.prepare('SELECT slug, archived FROM agents ORDER BY slug').all(),
    members: db.prepare('SELECT user_id, workspace, role FROM user_workspaces ORDER BY user_id, workspace').all(),
  }
}
const archived = (slug: string) =>
  (getDb().prepare('SELECT archived FROM workspaces WHERE slug = ?').get(slug) as { archived: number }).archived

beforeAll(async () => {
  if (fs.existsSync(TMP_DB)) fs.unlinkSync(TMP_DB)
  initDb()
  await runBootstrap(validateBootstrapInput({ ...base, setup_password: 'first-setup-password-01', agents: ['general', 'coo'] }), () => {})
})
afterAll(() => {
  try { getDb().close() } catch {}
  for (const s of ['', '-wal', '-shm']) fs.rmSync(TMP_DB + s, { force: true })
  fs.rmSync(SAMPLES_FILE, { force: true })
  delete process.env.CC_SAMPLE_WORKSPACES_FILE
})

describe('password_only (install/admin-password.sh)', () => {
  it('validates the flag', () => {
    expect(validateBootstrapInput({ ...base, setup_password: 'x'.repeat(20), password_only: true }).password_only).toBe(true)
    expect(validateBootstrapInput({ ...base, setup_password: 'x'.repeat(20), password_only: 'yes' }).password_only).toBe(false)
  })

  it('issues the password and leaves workspaces, agents and memberships untouched', async () => {
    const db = getDb()
    // A real client workspace with a repo but no cards (issue #17), a pristine
    // sample, and every agent visible again.
    db.prepare("INSERT INTO workspaces (slug, name) VALUES (?, 'Partner Firm'), (?, 'Sample')").run(REAL, SAMPLE)
    db.prepare("INSERT INTO workspace_repos (workspace, name, repo_path) VALUES (?, 'app', '/tmp/app')").run(REAL)
    db.prepare('UPDATE agents SET archived = 0').run()
    const before = snap()
    const lines: string[] = []
    const pw = 'break-glass-password-77'
    await runBootstrap(validateBootstrapInput({ ...base, setup_password: pw, password_only: true }), s => lines.push(s))

    expect(snap()).toEqual(before)
    expect(archived(REAL)).toBe(0)
    expect(archived(SAMPLE)).toBe(0) // not even a pristine sample is archived in this mode
    const u = db.prepare('SELECT password_hash, must_change_password, password_setup_expires_at FROM users WHERE username = ?')
      .get('admin') as { password_hash: string; must_change_password: number; password_setup_expires_at: string }
    expect(await bcrypt.compare(pw, u.password_hash)).toBe(true)
    expect(u.must_change_password).toBe(1)
    expect(Date.parse(u.password_setup_expires_at)).toBeGreaterThan(Date.now())
    expect(lines.join('\n')).toContain('password only: no workspace, agent or membership was changed')
    expect(lines.join('\n')).not.toContain(pw)
    expect(lines.join('\n')).not.toMatch(/archived \d+ empty sample/)
  })

  it('refuses (and changes nothing) when the admin does not exist', async () => {
    const before = snap()
    await expect(runBootstrap(validateBootstrapInput({ ...base, admin_username: 'nobody', setup_password: 'x'.repeat(20), password_only: true }), () => {}))
      .rejects.toThrow(/does not exist/)
    expect(snap()).toEqual(before)
    expect(getDb().prepare('SELECT 1 FROM users WHERE username = ?').get('nobody')).toBeUndefined()
  })

  it('with one login and a linkable email, no forced change; the email is linked', async () => {
    await runBootstrap(validateBootstrapInput({
      ...base, setup_password: 'break-glass-password-88', password_only: true,
      admin_email: 'Owner@Example.com', access_one_login: true,
    }), () => {})
    const u = getDb().prepare('SELECT email, must_change_password FROM users WHERE username = ?').get('admin') as { email: string; must_change_password: number }
    expect(u).toEqual({ email: 'owner@example.com', must_change_password: 0 })
  })
})

describe('full bootstrap re-run', () => {
  it('archives only code-seeded samples with no data, keeps the rest, and reports archived workspaces with data', async () => {
    const db = getDb()
    db.prepare("INSERT INTO workspaces (slug, name) VALUES (?, 'Sample 2')").run(SAMPLE_WITH_REPO)
    db.prepare("INSERT INTO workspace_repos (workspace, name, repo_path) VALUES (?, 'r', '/tmp/r')").run(SAMPLE_WITH_REPO)
    db.prepare("INSERT INTO workspaces (slug, name, archived) VALUES ('hidden-firm', 'Hidden', 1)").run()
    db.prepare("INSERT INTO projects (workspace, name) VALUES ('hidden-firm', 'Launch')").run()
    const lines: string[] = []
    await runBootstrap(validateBootstrapInput({ ...base, setup_password: 'another-setup-password-9' }), s => lines.push(s))
    const out = lines.join('\n')

    expect(archived(SAMPLE)).toBe(1)
    expect(archived(REAL)).toBe(0)
    expect(archived(SAMPLE_WITH_REPO)).toBe(0)
    expect(archived('hidden-firm')).toBe(1) // reported, never auto-restored
    expect(out).toContain(`archived 1 empty sample workspace(s): ${SAMPLE}`)
    expect(out).toContain(`workspace ${REAL} (not a code-seeded sample, has a repo): left visible`)
    expect(out).toContain(`workspace ${SAMPLE_WITH_REPO} (has a repo): left visible`)
    expect(out).toMatch(/WARNING: 1 archived workspace\(s\) hold real data .*hidden-firm \(1 project\(s\)\)/)
    expect(out).toContain('Settings → Workspaces → Archived workspaces → Restore')
  })
})
