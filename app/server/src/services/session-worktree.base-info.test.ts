// obj 902606 (client issue #12) — card #37 started at 3:44 p.m. from a main as of
// 2:58 p.m. and missed a PR merged at 3:02. The fetch before branching now runs,
// but a failed fetch was silent. ensureWorktree records the base ref + commit it
// branched from and whether the fetch worked; the prompt line warns on a failure.
// Real git repo with an origin; the fetch itself is mocked (succeed / fail).
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

vi.mock('node-pty', () => ({ default: {}, spawn: () => { throw new Error('no pty in tests') } }))

import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { Objective } from '@operationkit/shared'

let PROJECT_DIR = ''
const fetchResult = vi.hoisted(() => ({ ok: true, calls: 0 }))

vi.mock('./prompt-builder.js', () => ({ resolveWorkdir: () => PROJECT_DIR }))
vi.mock('./repo-git-auth.js', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  bestEffortFetch: () => { fetchResult.calls++; return fetchResult.ok },
  resolveGitFetchToken: () => null,
}))

import { ensureWorktree, worktreeBaseInfo, worktreeBasePromptLine } from './session-worktree.js'

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com',
  GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com',
  GIT_CONFIG_NOSYSTEM: '1',
}
function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], { env: GIT_ENV, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim()
}

const CARD_ID = 9_902_606_1
const WT = `/tmp/cc-worktree-${CARD_ID}`
const BRANCH = 'cc/obj-9902606-base-info'
let root: string

const card = (): Objective => ({ id: CARD_ID, project: 'test-repo', workspace: 'operationkit', parent_id: null } as unknown as Objective)

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wt-base-info-')))
  const upstream = path.join(root, 'upstream')
  fs.mkdirSync(upstream)
  git(upstream, 'init', '-q', '-b', 'main')
  fs.writeFileSync(path.join(upstream, 'README.md'), 'hi\n')
  git(upstream, 'add', '.')
  git(upstream, 'commit', '-qm', 'init')
  PROJECT_DIR = path.join(root, 'project')
  execFileSync('git', ['clone', '-q', upstream, PROJECT_DIR], { env: GIT_ENV, stdio: 'pipe' })
  fs.rmSync(WT, { recursive: true, force: true })
  fetchResult.ok = true
  fetchResult.calls = 0
})

afterEach(() => {
  try { execFileSync('git', ['-C', PROJECT_DIR, 'worktree', 'remove', '--force', WT], { stdio: 'pipe' }) } catch {}
  fs.rmSync(WT, { recursive: true, force: true })
  fs.rmSync(root, { recursive: true, force: true })
})

describe('ensureWorktree records its base commit and fetch status (obj 902606)', () => {
  it('fetch ok: base is origin/main at its exact sha, fetched with a time', () => {
    expect(ensureWorktree(card(), BRANCH)).toBe(WT)
    const info = worktreeBaseInfo(CARD_ID)!
    expect(fetchResult.calls).toBe(1)
    expect(info).toMatchObject({ base_ref: 'origin/main', fetched: true, branch_existed: false })
    expect(info.base_sha).toBe(git(PROJECT_DIR, 'rev-parse', 'origin/main'))
    expect(info.fetched_at).toMatch(/^\d{4}-\d\d-\d\dT/)
    // The worktree really starts at that commit.
    expect(git(WT, 'rev-parse', 'HEAD')).toBe(info.base_sha)
    const line = worktreeBasePromptLine(info)
    expect(line).toContain(`You started from origin/main at ${info.base_sha!.slice(0, 12)} (fetched `)
    expect(line).not.toMatch(/fetch failed/)
  })

  it('fetch failed: recorded as not fetched and the line warns to run git fetch first', () => {
    fetchResult.ok = false
    expect(ensureWorktree(card(), BRANCH)).toBe(WT)
    const info = worktreeBaseInfo(CARD_ID)!
    expect(info).toMatchObject({ base_ref: 'origin/main', fetched: false, fetched_at: null })
    expect(info.base_sha).toBe(git(PROJECT_DIR, 'rev-parse', 'origin/main'))
    const line = worktreeBasePromptLine(info)
    expect(line).toContain(`You started from origin/main at ${info.base_sha!.slice(0, 12)}.`)
    expect(line).toContain('fetch failed, base may be stale: run git fetch first')
  })

  it('an existing branch is reported as reattached, not as cut from main', () => {
    git(PROJECT_DIR, 'branch', BRANCH, 'origin/main')
    expect(ensureWorktree(card(), BRANCH)).toBe(WT)
    const info = worktreeBaseInfo(CARD_ID)!
    expect(info).toMatchObject({ base_ref: BRANCH, branch_existed: true, fetched: true })
    expect(worktreeBasePromptLine(info)).toMatch(/^Your branch already existed and was reattached as-is/)
  })

  it('a reused worktree (resume) records nothing: no stale line from an earlier start', () => {
    expect(ensureWorktree(card(), BRANCH)).toBe(WT)
    expect(worktreeBaseInfo(CARD_ID)).not.toBeNull()
    expect(ensureWorktree(card(), BRANCH)).toBe(WT)
    expect(worktreeBaseInfo(CARD_ID)).toBeNull()
  })
})
