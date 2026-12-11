/**
 * install/host-schedules.sh → host-schedules.json → readHostSchedules (obj 902559).
 * Runs the real refresher on fixture cron.d files and a fake systemctl, then
 * reads the result back the way the app does. Also: secrets never reach the file.
 */
import { describe, it, expect, afterAll, vi } from 'vitest'
import { execFileSync } from 'child_process'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { fileURLToPath } from 'url'
import { BACKGROUND_SERVICES } from './background-services.js'

vi.mock('node-pty', () => ({ spawn: () => { throw new Error('node-pty is not available in host-schedules tests') } }))
const { nextRunInZone, readHostSchedules } = await import('./host-schedules.js')

const SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../../install/host-schedules.sh')
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-host-sched-'))
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }))

function fixture(): { cron: string; systemctl: string; out: string } {
  const cron = path.join(dir, 'cron.d')
  fs.mkdirSync(cron, { recursive: true })
  fs.writeFileSync(path.join(cron, 'operationkit-backup'), [
    '# Operation Kit nightly backup',
    'SHELL=/bin/bash',
    'SECRET_TOKEN=sk-live-should-never-be-copied',
    '30 3 * * * root flock -n /run/operationkit-backup.lock bash /opt/operationkit-src/install/backup.sh run --label nightly >> /opt/operationkit/logs/backup.log 2>&1',
  ].join('\n') + '\n')
  fs.writeFileSync(path.join(cron, 'operationkit-secrets-audit-retention'),
    '15 4 1 * * root docker exec command-center tsx server/src/scripts/secrets-audit-retention.ts --apply >> /opt/operationkit/logs/secrets-audit-retention.log 2>&1\n')
  fs.writeFileSync(path.join(cron, 'e2scrub_all'), '30 3 * * 0 root test -e /run/systemd/system || /usr/sbin/e2scrub_all\n')
  fs.writeFileSync(path.join(cron, 'ok-token-job'), '@daily root API_KEY=abc123 /opt/operationkit/x.sh --token aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n')
  const systemctl = path.join(dir, 'systemctl')
  fs.writeFileSync(systemctl, `#!/usr/bin/env bash
case "$1" in
  list-unit-files) printf 'b2-backup.timer disabled enabled\\napt-daily.timer enabled enabled\\n' ;;
  show) printf 'Description=Nightly restic backup to B2\\nUnitFileState=disabled\\nActiveState=inactive\\nNextElapseUSecRealtime=\\nLastTriggerUSec=\\nTimersCalendar={ OnCalendar=*-*-* 03:30:00 America/New_York ; next_elapse=n/a }\\nUnit=b2-backup.service\\n' ;;
esac
`, { mode: 0o755 })
  return { cron, systemctl, out: path.join(dir, 'host-schedules.json') }
}

describe('install/host-schedules.sh', () => {
  it('writes product cron jobs and timers only, with secrets hidden, and the app reads it back', () => {
    const f = fixture()
    execFileSync('bash', [SCRIPT, '--out', f.out], {
      env: { ...process.env, OK_CRON_DIR: f.cron, OK_SYSTEMCTL: f.systemctl, OK_HOST_TZ: 'UTC', OK_NOW: '2026-12-07T11:20:00Z' },
    })
    const raw = fs.readFileSync(f.out, 'utf8')
    expect(raw).not.toMatch(/sk-live|abc123|aaaaaaaaaaaaaaaaaaaaaaaa|SHELL/)
    expect((fs.statSync(f.out).mode & 0o777).toString(8)).toBe('644')
    const host = readHostSchedules(f.out, Date.parse('2026-12-07T11:30:00Z'))
    expect(host.available).toBe(true)
    expect(host.cron.map(c => c.file).sort()).toEqual(['ok-token-job', 'operationkit-backup', 'operationkit-secrets-audit-retention'])
    const backup = host.cron.find(c => c.file === 'operationkit-backup')!
    expect(backup).toMatchObject({ schedule: '30 3 * * *', user: 'root', log: '/opt/operationkit/logs/backup.log', tz: 'UTC' })
    expect(backup.command).toContain('/opt/operationkit-src/install/backup.sh run --label nightly')
    expect(host.cron.find(c => c.file === 'ok-token-job')).toMatchObject({ schedule: '@daily', command: 'API_KEY=[hidden] /opt/operationkit/x.sh --token [hidden]' })
    expect(host.timers).toEqual([expect.objectContaining({ unit: 'b2-backup.timer', enabled: 'disabled', active: 'inactive', on_calendar: '*-*-* 03:30:00 America/New_York' })])
  })

  it('a stale or missing file is said in words', () => {
    expect(readHostSchedules(path.join(dir, 'missing.json')).note).toMatch(/Not available on this install/)
    const stale = path.join(dir, 'stale.json')
    fs.writeFileSync(stale, JSON.stringify({ generated_at: '2026-12-07T08:00:00Z', cron: [], timers: [] }))
    expect(readHostSchedules(stale, Date.parse('2026-12-07T11:30:00Z')).note).toMatch(/210 minutes ago/)
    fs.writeFileSync(stale, '{not json')
    expect(readHostSchedules(stale).available).toBe(false)
  })

  it('nextRunInZone reads the cron on that zone\'s wall clock', () => {
    const from = new Date('2026-12-07T11:30:00Z')
    expect(nextRunInZone('30 3 * * *', 'UTC', from)?.toISOString()).toBe('2026-12-08T03:30:00.000Z')
    expect(nextRunInZone('30 3 * * *', 'America/New_York', from)?.toISOString()).toBe('2026-12-08T08:30:00.000Z')
    expect(nextRunInZone('30 3 * * *', 'Not/AZone', from)).toBeNull()
  })
})

describe('background service registry', () => {
  it('unique ids, every gated entry names the setting or env it reads', () => {
    expect(new Set(BACKGROUND_SERVICES.map(s => s.id)).size).toBe(BACKGROUND_SERVICES.length)
    for (const s of BACKGROUND_SERVICES) {
      expect(s.purpose.length).toBeGreaterThan(10)
      expect(s.interval_ms).toBeGreaterThan(0)
      if (s.on) expect(s.setting || s.env).toBeTruthy()
    }
    const r = BACKGROUND_SERVICES.find(s => s.id === 'routine-scheduler')!
    expect(r.on!({ setting: null, env: undefined })).toBe(true)
    expect(r.on!({ setting: '0', env: undefined })).toBe(false)
    expect(BACKGROUND_SERVICES.find(s => s.id === 'kitchen-loop')!.on!({ setting: null, env: undefined })).toBe(false)
  })
})
