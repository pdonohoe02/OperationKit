// obj 902605 — jail memory + process caps, and docker's record of how a jail ended.
import { describe, it, expect } from 'vitest'
import {
  buildJailRunArgv,
  createSessionJailSync,
  defaultJailMemory,
  resolveJailMemory,
  resolveJailPidsLimit,
  parseDockerSize,
  formatDockerSize,
  parseJailInspect,
  inspectJailSync,
  buildJailInspectArgv,
  DEFAULT_JAIL_PIDS_LIMIT,
} from './session-jail.js'

const GiB = 1024 ** 3
const base = {
  objectiveId: 902605,
  sessionId: 'cc-902605-1765000000000',
  worktreePath: '/tmp/cc-worktree-902605',
  homePath: '/tmp/cc-jail-homes/cc-902605-1765000000000',
  image: 'ok-jail:local',
}

function flag(argv: string[], name: string): string | undefined {
  const i = argv.indexOf(name)
  return i >= 0 ? argv[i + 1] : undefined
}

describe('jail memory cap (obj 902605)', () => {
  it('buildJailRunArgv puts --memory, --memory-swap (same value: no extra swap) and --pids-limit before the image', () => {
    const argv = buildJailRunArgv({ ...base, memory: '12g', pidsLimit: 2048 })
    expect(flag(argv, '--memory')).toBe('12g')
    expect(flag(argv, '--memory-swap')).toBe('12g')
    expect(flag(argv, '--pids-limit')).toBe('2048')
    expect(argv.indexOf('--memory')).toBeLessThan(argv.indexOf(base.image))
  })

  it('no cap when memory / pidsLimit are null (the operator chose "unlimited")', () => {
    const argv = buildJailRunArgv({ ...base, memory: null, pidsLimit: null })
    expect(argv).not.toContain('--memory')
    expect(argv).not.toContain('--memory-swap')
    expect(argv).not.toContain('--pids-limit')
  })

  it('buildJailRunArgv rejects a malformed or tiny cap instead of starting an uncapped jail', () => {
    for (const bad of ['12gb', '-1g', '0', '1.5g', 'lots', '12 g', '100m']) {
      expect(() => buildJailRunArgv({ ...base, memory: bad }), bad).toThrow(/SESSION_JAIL_MEMORY/)
    }
    expect(() => buildJailRunArgv({ ...base, pidsLimit: 10 })).toThrow(/SESSION_JAIL_PIDS_LIMIT/)
    expect(() => buildJailRunArgv({ ...base, pidsLimit: 1.5 })).toThrow(/SESSION_JAIL_PIDS_LIMIT/)
  })

  it('the default is about half of host RAM, rounded down to whole g, never under 4g', () => {
    expect(defaultJailMemory(64 * GiB)).toBe('32g')
    expect(defaultJailMemory(16 * GiB)).toBe('8g')
    expect(defaultJailMemory(15.6 * GiB)).toBe('7g')
    expect(defaultJailMemory(4 * GiB)).toBe('4g')
    expect(defaultJailMemory(1 * GiB)).toBe('4g')
  })

  it('resolveJailMemory: unset → default from (mocked) host RAM; a valid override wins; unlimited → null; junk throws', () => {
    expect(resolveJailMemory({}, 48 * GiB)).toBe('24g')
    expect(resolveJailMemory({ SESSION_JAIL_MEMORY: '  12G ' }, 48 * GiB)).toBe('12g')
    expect(resolveJailMemory({ SESSION_JAIL_MEMORY: '6144m' }, 48 * GiB)).toBe('6144m')
    expect(resolveJailMemory({ SESSION_JAIL_MEMORY: 'unlimited' }, 48 * GiB)).toBeNull()
    expect(() => resolveJailMemory({ SESSION_JAIL_MEMORY: '12gb' }, 48 * GiB)).toThrow(/SESSION_JAIL_MEMORY/)
    expect(() => resolveJailMemory({ SESSION_JAIL_MEMORY: '256m' }, 48 * GiB)).toThrow(/at least 512m/)
  })

  it('resolveJailPidsLimit: default 4096, override, unlimited, junk throws', () => {
    expect(resolveJailPidsLimit({})).toBe(DEFAULT_JAIL_PIDS_LIMIT)
    expect(DEFAULT_JAIL_PIDS_LIMIT).toBe(4096)
    expect(resolveJailPidsLimit({ SESSION_JAIL_PIDS_LIMIT: '8192' })).toBe(8192)
    expect(resolveJailPidsLimit({ SESSION_JAIL_PIDS_LIMIT: 'unlimited' })).toBeNull()
    expect(() => resolveJailPidsLimit({ SESSION_JAIL_PIDS_LIMIT: 'many' })).toThrow(/SESSION_JAIL_PIDS_LIMIT/)
    expect(() => resolveJailPidsLimit({ SESSION_JAIL_PIDS_LIMIT: '8' })).toThrow(/SESSION_JAIL_PIDS_LIMIT/)
  })

  it('createSessionJailSync applies the env caps to the real docker argv', () => {
    const prevM = process.env.SESSION_JAIL_MEMORY
    const prevP = process.env.SESSION_JAIL_PIDS_LIMIT
    process.env.SESSION_JAIL_MEMORY = '9g'
    process.env.SESSION_JAIL_PIDS_LIMIT = '1024'
    try {
      let seen: string[] = []
      createSessionJailSync(base, (argv) => { seen = argv; return 'abcdef1234567890\n' })
      expect(flag(seen, '--memory')).toBe('9g')
      expect(flag(seen, '--memory-swap')).toBe('9g')
      expect(flag(seen, '--pids-limit')).toBe('1024')
    } finally {
      if (prevM === undefined) delete process.env.SESSION_JAIL_MEMORY; else process.env.SESSION_JAIL_MEMORY = prevM
      if (prevP === undefined) delete process.env.SESSION_JAIL_PIDS_LIMIT; else process.env.SESSION_JAIL_PIDS_LIMIT = prevP
    }
  })

  it('createSessionJailSync with no env still caps memory (default from host RAM)', () => {
    const prevM = process.env.SESSION_JAIL_MEMORY
    delete process.env.SESSION_JAIL_MEMORY
    try {
      let seen: string[] = []
      createSessionJailSync(base, (argv) => { seen = argv; return 'abcdef1234567890\n' })
      expect(flag(seen, '--memory')).toMatch(/^[0-9]+g$/)
      expect(parseDockerSize(flag(seen, '--memory')!)).toBeGreaterThanOrEqual(4 * GiB)
    } finally {
      if (prevM !== undefined) process.env.SESSION_JAIL_MEMORY = prevM
    }
  })

  it('size helpers', () => {
    expect(parseDockerSize('12g')).toBe(12 * GiB)
    expect(parseDockerSize('512m')).toBe(512 * 1024 ** 2)
    expect(formatDockerSize(12 * GiB)).toBe('12g')
    expect(formatDockerSize(1536 * 1024 ** 2)).toBe('1536m')
  })
})

describe('docker inspect of a finished jail (obj 902605)', () => {
  const oomJson = JSON.stringify([{
    State: { Status: 'exited', OOMKilled: true, ExitCode: 137, Error: '', FinishedAt: '2026-12-07T10:00:00Z' },
    HostConfig: { Memory: 12 * GiB },
    Config: { Labels: { 'ok.session': base.sessionId, 'ok.objective': '902605' } },
  }])

  it('parses OOMKilled, exit code, error, cap and the session label', () => {
    expect(parseJailInspect(oomJson)).toEqual({
      status: 'exited', oomKilled: true, exitCode: 137, error: '', memoryBytes: 12 * GiB,
      sessionId: base.sessionId, finishedAt: '2026-12-07T10:00:00Z',
    })
    expect(parseJailInspect('not json')).toBeNull()
    expect(parseJailInspect('[]')).toBeNull()
  })

  it('inspectJailSync asks docker for ok-jail-<id>, and never throws', () => {
    const env = { SESSION_ISOLATION: 'docker' }
    let seen: string[] = []
    expect(inspectJailSync(902605, env, (argv) => { seen = argv; return oomJson })?.oomKilled).toBe(true)
    expect(seen).toEqual(buildJailInspectArgv(902605))
    expect(seen).toEqual(['inspect', '--type', 'container', 'ok-jail-902605'])
    expect(inspectJailSync(902605, env, () => { throw new Error('No such container') })).toBeNull()
    expect(inspectJailSync(902605, {}, () => oomJson)).toBeNull() // tmux mode: no docker call at all
  })
})
