// obj 902829 (L-33) — the server disk must not fill up. Runs
// install/test/disk-retention-test.sh in the unit gate (no workflow change):
// backup retention (newest N finished pre-update backups, never the one in use or
// the newest finished one, failed runs never counted), the free-space check before
// a backup / update / restore, and the "what is using the disk" report.
// Skipped where bash, jq or python3 is missing.
import { describe, it, expect } from 'vitest'
import { spawnSync } from 'child_process'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { fileURLToPath } from 'url'

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..')
const SCRIPT = path.join(REPO, 'install/test/disk-retention-test.sh')
const haveTools = ['bash', 'jq', 'python3'].every((t) => spawnSync(t, ['--version']).status === 0)
// The test writes small executables into its scratch folder: skip on a noexec tmp.
const execTmp = (() => {
  try {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-exec-probe-'))
    const f = path.join(d, 'x.sh')
    fs.writeFileSync(f, '#!/bin/sh\nexit 0\n', { mode: 0o755 })
    const ok = spawnSync(f).status === 0
    fs.rmSync(d, { recursive: true, force: true })
    return ok
  } catch {
    return false
  }
})()

describe.skipIf(!haveTools || !execTmp)('install/test/disk-retention-test.sh', () => {
  it('retention, free-space pre-flight and the disk report all pass', () => {
    const r = spawnSync('bash', [SCRIPT], { encoding: 'utf8', timeout: 120_000 })
    const out = `${r.stdout}\n${r.stderr}`
    expect(out).toContain('disk-retention-test: all passed')
    expect(out).not.toMatch(/^\s*FAIL /m)
    expect(r.status).toBe(0)
  }, 150_000)
})

describe('install/client.conf.example — the retention defaults', () => {
  const conf = fs.readFileSync(path.join(REPO, 'install/client.conf.example'), 'utf8')
  it('keeps the newest 2 pre-update and 4 nightly backups and 2 set-aside folders by default, and asks for 10 GB before an update', () => {
    expect(conf).toMatch(/^BACKUP_KEEP_PRE_UPDATE="2"$/m)
    expect(conf).toMatch(/^BACKUP_KEEP_LOCAL="4"$/m)
    expect(conf).toMatch(/^BACKUP_KEEP_PRE_RESTORE="2"$/m)
    expect(conf).toMatch(/^DEPLOY_MIN_FREE_GB="10"$/m)
  })
  it('backup.sh and update.sh fall back to the same defaults when the key is absent', () => {
    expect(fs.readFileSync(path.join(REPO, 'install/backup.sh'), 'utf8')).toContain('conf BACKUP_KEEP_PRE_UPDATE 2')
    expect(fs.readFileSync(path.join(REPO, 'install/backup.sh'), 'utf8')).toContain('conf BACKUP_KEEP_LOCAL 4')
    expect(fs.readFileSync(path.join(REPO, 'install/backup.sh'), 'utf8')).toContain('conf BACKUP_KEEP_PRE_RESTORE 2')
    expect(fs.readFileSync(path.join(REPO, 'install/update.sh'), 'utf8')).toContain('conf DEPLOY_MIN_FREE_GB 10')
  })
})
