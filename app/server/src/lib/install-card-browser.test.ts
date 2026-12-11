// obj 902618 — the card browser on a FRESH default install, in the unit gate
// (no workflow change). Two halves:
//   1. the real install/docker-compose.yml, parsed: a plain `docker compose up
//      -d` (what install.sh step 6 runs, no profile) starts the card browser,
//      with a restart policy, a health check, a memory/CPU cap and NO volume
//      (saved logins live in the app's data folder), and the app is wired to it
//      for reviewers and bots;
//   2. install/test/card-browser-install-test.sh, run in bash: the installer,
//      update.sh and verify.sh wiring, the PASS/FAIL smoke report and the
//      client.conf validation (skipped where bash or jq is missing).
import { describe, it, expect } from 'vitest'
import { spawnSync } from 'child_process'
import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'
import { parse } from 'yaml'

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..')
const compose = parse(fs.readFileSync(path.join(REPO, 'install/docker-compose.yml'), 'utf8')) as {
  services: Record<string, Record<string, any>>
  volumes: Record<string, { name?: string }>
}
const haveTools = ['bash', 'jq'].every((t) => spawnSync(t, ['--version']).status === 0)

describe('install/docker-compose.yml — the card browser on a default install', () => {
  const cb = compose.services['card-browser']

  it('is started by a plain `docker compose up -d` (no profile), like the app', () => {
    expect(cb).toBeDefined()
    expect(cb.profiles).toBeUndefined()
    expect(compose.services.cloudflared.profiles).toEqual(['tunnel']) // the one opt-in service, for contrast
  })

  it('comes back after a reboot and reports its health', () => {
    expect(cb.restart).toBe('unless-stopped')
    expect(cb.healthcheck?.test?.[0]).toBe('CMD')
    expect(cb.healthcheck.test.join(' ')).toMatch(/8931.*8932.*3099.*3097/)
  })

  it('has a resource cap with sane defaults', () => {
    expect(cb.mem_limit).toBe('${OK_BROWSER_MEMORY:-4g}')
    expect(cb.memswap_limit).toBe('${OK_BROWSER_MEMORY:-4g}')
    expect(cb.cpus).toBe('${OK_BROWSER_CPUS:-2}')
    expect(cb.pids_limit).toBe(1024)
  })

  it('mounts nothing (obj 901742): saved logins come from the app, not a volume', () => {
    expect(cb.volumes).toBeUndefined()
    expect(compose.volumes?.['card-browser-profile']).toBeUndefined()
    expect(cb.read_only).toBe(true)
  })

  it('chat bots\' browser gets the public web by default (BROWSER_BOTS_PUBLIC_WEB)', () => {
    expect(cb.environment.CARD_BROWSER_CHAT_PUBLIC_WEB).toBe('${OK_BROWSER_BOTS_PUBLIC_WEB:-on}')
  })

  it('stays locked down: no secrets in its env, non-default networks only', () => {
    const names = Object.keys(cb.environment)
    expect(names.filter((n) => /SECRET|TOKEN|PASSW|_KEY$|COOKIE|SESSION|AUTH/i.test(n))).toEqual([])
    expect(cb.networks).toEqual(['browser', 'browser-egress'])
  })

  it('the app is wired to it for reviewers / design arenas AND chat bots', () => {
    const app = compose.services['command-center'].environment
    expect(app.CARD_BROWSER_SERVICE_URL).toBe('http://card-browser:8931/mcp')
    expect(app.CARD_BROWSER_CHAT_SERVICE_URL).toBe('http://card-browser:8932/mcp')
  })
})

describe.skipIf(!haveTools)('install/test/card-browser-install-test.sh', () => {
  it('passes: install.sh / update.sh / verify.sh wiring, PASS/FAIL smoke report, client.conf checks', () => {
    const r = spawnSync('bash', [path.join(REPO, 'install/test/card-browser-install-test.sh')], { encoding: 'utf8' })
    if (r.status !== 0) console.error(r.stdout, r.stderr)
    expect(r.stdout).toContain('card-browser install test: all PASS')
    expect(r.status).toBe(0)
  })
})
