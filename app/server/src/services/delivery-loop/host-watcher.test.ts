/**
 * obj 902638 — the host deploy watcher, app side: the fixed request schema (and
 * that it matches the host's jq check), the heartbeat and result parsers (strict,
 * nothing off-shape echoed, no secret ever carried), and why the watcher can't
 * take a deploy.
 */
import { describe, it, expect } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { spawnSync } from 'child_process'
import {
  buildDevDeployWatcherRequest,
  buildWatcherRequest,
  parseWatcherHeartbeat,
  parseWatcherResult,
  readWatcherHeartbeat,
  readWatcherResult,
  watcherCodeWhy,
  watcherRequestError,
  watcherUnavailable,
  writeWatcherRequest,
  watcherRequestPath,
} from './host-watcher.js'

const T = 'c'.repeat(40)
const NOW = Date.parse('2026-12-08T12:00:00.000Z')
const WATCH = path.resolve(__dirname, '../../../../../install/loop-deploy-watch.sh')
const jqBin = ['jq', `${process.env.HOME}/bin/jq`].find(b => spawnSync(b, ['--version']).status === 0)

/** The host's own schema check, lifted out of install/loop-deploy-watch.sh. */
function hostSchemaOk(raw: string): boolean {
  const src = fs.readFileSync(WATCH, 'utf8')
  const m = /jq -e '\n([\s\S]*?)\n' >\/dev\/null 2>&1 <<<"\$RAW"/.exec(src)
  if (!m || !jqBin) throw new Error('schema check not found')
  return spawnSync(jqBin, ['-e', m[1]], { input: raw }).status === 0
}

describe('the request', () => {
  it('is exactly {v, deploy_id, target_sha, requested_at}', () => {
    const r = buildWatcherRequest(42, T.toUpperCase(), NOW)
    expect(r).toEqual({ v: 1, deploy_id: 42, target_sha: T, requested_at: '2026-12-08T12:00:00.000Z' })
    expect(watcherRequestError(r)).toBeNull()
  })

  it('dev_deploy request is exactly {v, kind:"dev_deploy", deploy_id, requested_at}', () => {
    const r = buildDevDeployWatcherRequest(42, NOW)
    expect(r).toEqual({ v: 1, kind: 'dev_deploy', deploy_id: 42, requested_at: '2026-12-08T12:00:00.000Z' })
    expect(watcherRequestError(r)).toBeNull()
  })

  const bad: Array<[string, unknown]> = [
    ['extra key', { v: 1, deploy_id: 1, target_sha: T, requested_at: '2026-12-08T12:00:00Z', checkout: '/etc' }],
    ['missing key', { v: 1, deploy_id: 1, target_sha: T }],
    ['v 2', { v: 2, deploy_id: 1, target_sha: T, requested_at: '2026-12-08T12:00:00Z' }],
    ['id as string', { v: 1, deploy_id: '1', target_sha: T, requested_at: '2026-12-08T12:00:00Z' }],
    ['id 0', { v: 1, deploy_id: 0, target_sha: T, requested_at: '2026-12-08T12:00:00Z' }],
    ['id fraction', { v: 1, deploy_id: 1.5, target_sha: T, requested_at: '2026-12-08T12:00:00Z' }],
    ['short sha', { v: 1, deploy_id: 1, target_sha: 'c'.repeat(39), requested_at: '2026-12-08T12:00:00Z' }],
    ['upper sha', { v: 1, deploy_id: 1, target_sha: T.toUpperCase(), requested_at: '2026-12-08T12:00:00Z' }],
    ['sha + option', { v: 1, deploy_id: 1, target_sha: `${T} --force`, requested_at: '2026-12-08T12:00:00Z' }],
    ['ref name', { v: 1, deploy_id: 1, target_sha: 'main', requested_at: '2026-12-08T12:00:00Z' }],
    ['local time', { v: 1, deploy_id: 1, target_sha: T, requested_at: '2026-12-08 12:00:00' }],
    ['unknown kind', { v: 1, kind: 'shell', deploy_id: 1, requested_at: '2026-12-08T12:00:00Z' }],
    ['dev_deploy + target_sha', { v: 1, kind: 'dev_deploy', deploy_id: 1, target_sha: T, requested_at: '2026-12-08T12:00:00Z' }],
    ['dev_deploy + extra key', { v: 1, kind: 'dev_deploy', deploy_id: 1, requested_at: '2026-12-08T12:00:00Z', ref: 'main' }],
    ['array', [1]],
  ]
  it.each(bad)('refuses %s (app and host agree)', (_n, v) => {
    expect(watcherRequestError(v)).not.toBeNull()
    if (jqBin) expect(hostSchemaOk(JSON.stringify(v))).toBe(false)
  })
  it.skipIf(!jqBin)('the host accepts what the app writes (loop + dev_deploy)', () => {
    expect(hostSchemaOk(JSON.stringify(buildWatcherRequest(7, T, NOW)))).toBe(true)
    expect(hostSchemaOk(JSON.stringify(buildDevDeployWatcherRequest(7, NOW)))).toBe(true)
  })
  it('is written atomically into delivery-loop/', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-watch-req-'))
    writeWatcherRequest(dir, buildWatcherRequest(7, T, NOW))
    expect(JSON.parse(fs.readFileSync(watcherRequestPath(dir), 'utf8'))).toEqual({ v: 1, deploy_id: 7, target_sha: T, requested_at: '2026-12-08T12:00:00.000Z' })
    expect(fs.readdirSync(path.join(dir, 'delivery-loop'))).toEqual(['deploy-request.json'])
    fs.rmSync(dir, { recursive: true, force: true })
  })
})

describe('the heartbeat', () => {
  const beat = (o: Record<string, unknown> = {}) => JSON.stringify({ v: 1, at: '2026-12-08T11:59:00Z', enabled: true, head: T, update_running: false, next_allowed_at: '2026-12-08T11:59:00Z', last: null, ...o })
  it('fresh within 5 minutes, stale after', () => {
    expect(parseWatcherHeartbeat(beat(), NOW)).toMatchObject({ present: true, fresh: true, enabled: true, head: T, update_running: false })
    expect(parseWatcherHeartbeat(beat({ at: '2026-12-08T11:50:00Z' }), NOW).fresh).toBe(false)
  })
  it('drops anything off-shape', () => {
    const hb = parseWatcherHeartbeat(beat({ head: 'main; rm -rf /', origin_repo: 'https://x:tok@github.com/a/b', next_allowed_at: 'soon', last: { deploy_id: 3, status: 'pwned', code: 'x', at: 'y' }, token: 'ghp_' + 'x'.repeat(36) }), NOW)
    expect(hb.head).toBeNull()
    expect(hb.origin_repo).toBeNull()
    expect(hb.next_allowed_at).toBeNull()
    expect(hb.last).toBeNull()
    expect(JSON.stringify(hb)).not.toContain('ghp_')
    expect(parseWatcherHeartbeat(beat({ origin_repo: 'acme/public' }), NOW).origin_repo).toBe('acme/public')
    expect(parseWatcherHeartbeat('not json', NOW).present).toBe(false)
    expect(parseWatcherHeartbeat(JSON.stringify({ v: 2, at: '2026-12-08T11:59:00Z' }), NOW).present).toBe(false)
  })
  it('why the watcher cannot take a deploy', () => {
    expect(watcherUnavailable(parseWatcherHeartbeat(beat(), NOW))).toBeNull()
    expect(watcherUnavailable(readWatcherHeartbeat('/nonexistent-dir', NOW))?.code).toBe('watcher_missing')
    expect(watcherUnavailable(parseWatcherHeartbeat(beat({ enabled: false }), NOW))?.code).toBe('watcher_off')
    expect(watcherUnavailable(parseWatcherHeartbeat(beat({ at: '2026-12-08T10:00:00Z' }), NOW))?.code).toBe('watcher_stale')
  })
  it('a symlinked heartbeat is not read', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-watch-hb-'))
    fs.mkdirSync(path.join(dir, 'delivery-loop'))
    fs.writeFileSync(path.join(dir, 'real.json'), beat())
    fs.symlinkSync(path.join(dir, 'real.json'), path.join(dir, 'delivery-loop', 'host.json'))
    expect(readWatcherHeartbeat(dir, NOW).present).toBe(false)
    fs.rmSync(dir, { recursive: true, force: true })
  })
})

describe('the result', () => {
  const ok = { v: 1, deploy_id: 9, status: 'rolled_back', step: 'post-checks', code: 'rolled_back', live_sha: T, backup_dir: '/opt/operationkit/backups/pre-update-20261208T120000Z', at: '2026-12-08T12:10:00Z' }
  it('parses the fixed shape', () => {
    expect(parseWatcherResult(JSON.stringify(ok))).toEqual({ deploy_id: 9, status: 'rolled_back', step: 'post-checks', code: 'rolled_back', live_sha: T, backup_dir: ok.backup_dir, at: ok.at })
  })
  it('refuses unknown statuses, bad codes and ids; blanks bad shas and paths', () => {
    expect(parseWatcherResult(JSON.stringify({ ...ok, status: 'done' }))).toBeNull()
    expect(parseWatcherResult(JSON.stringify({ ...ok, code: 'Token=abc' }))).toBeNull()
    expect(parseWatcherResult(JSON.stringify({ ...ok, deploy_id: '9' }))).toBeNull()
    expect(parseWatcherResult(JSON.stringify({ ...ok, v: 2 }))).toBeNull()
    const r = parseWatcherResult(JSON.stringify({ ...ok, live_sha: 'abc', backup_dir: '/x/../etc' }))
    expect(r).toMatchObject({ live_sha: null, backup_dir: null })
  })
  it('carries no field beyond the schema, so no message, log or secret', () => {
    const secret = 'ghp_' + 'A'.repeat(36)
    const r = parseWatcherResult(JSON.stringify({ ...ok, message: secret, log_tail: `Authorization: Bearer ${secret}` }))
    expect(JSON.stringify(r)).not.toContain(secret)
    expect(Object.keys(r!).sort()).toEqual(['at', 'backup_dir', 'code', 'deploy_id', 'live_sha', 'status', 'step'])
  })
  it('reads only its own id, never through a symlink', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-watch-res-'))
    fs.mkdirSync(path.join(dir, 'delivery-loop', 'results'), { recursive: true })
    fs.writeFileSync(path.join(dir, 'delivery-loop', 'results', '9.json'), JSON.stringify(ok))
    fs.writeFileSync(path.join(dir, 'delivery-loop', 'results', '10.json'), JSON.stringify(ok))
    expect(readWatcherResult(dir, 9)?.status).toBe('rolled_back')
    expect(readWatcherResult(dir, 10)).toBeNull()
    fs.symlinkSync(path.join(dir, 'delivery-loop', 'results', '9.json'), path.join(dir, 'delivery-loop', 'results', '11.json'))
    expect(readWatcherResult(dir, 11)).toBeNull()
    fs.rmSync(dir, { recursive: true, force: true })
  })
  it('every code has plain words', () => {
    for (const c of ['bad_request', 'rate_limited', 'loop_off', 'not_loop_deploy', 'dev_ops_off', 'not_dev_deploy', 'bad_checkout', 'lock_busy', 'update_running']) {
      expect(watcherCodeWhy(c)).not.toMatch(/answered/)
    }
  })
})
