// obj 902606 — what a fresh start hands the worker beyond buildPrompt():
//  - client issue #13: notes left on a QUEUED card (stored, not delivered) are in
//    the next start's prompt, consumed once, and put back when the spawn fails;
//  - client issue #12: the base commit line (+ stale-fetch warning) is in the
//    prompt, the session log header and activity_log.
// Spawn/seat layers are mocked (same pattern as spend-guard.spawn.test.ts).
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-start-handoff-'))
const TRANSCRIPTS = path.join(TMP, 'transcripts')
const SEAT_HOME = path.join(TMP, 'seat-home')
const WORKDIR = path.join(TMP, 'workdir')
fs.mkdirSync(TRANSCRIPTS, { recursive: true })
fs.mkdirSync(WORKDIR, { recursive: true })
process.env.DB_PATH = path.join(TMP, 'test.db')
process.env.TRANSCRIPT_DIR = TRANSCRIPTS
process.env.CC_VERIFIED_SENDER_STAMPS = '0'

vi.mock('node-pty', () => ({ spawn: vi.fn(), default: { spawn: vi.fn() } }))

const spawnInTmux = vi.fn((_opts: { prompt: string; logPath: string }) => 'tmux-test')
const spawnFails = vi.hoisted(() => ({ on: false }))
vi.mock('./session-tmux.js', () => ({
  spawnInTmux: (o: { prompt: string; logPath: string }) => {
    if (spawnFails.on) throw new Error('tmux refused')
    return spawnInTmux(o)
  },
  invalidateSessionLivenessCache: () => {},
  TMUX_SCRIPT_DIR: '/tmp/cc-scripts',
}))

const SEAT = { id: 'seat-1', label: 'Seat 1', homeDir: SEAT_HOME, activeSessions: [] as string[] }
vi.mock('./account-router.js', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  recordSessionStart: () => {},
  enqueueSession: () => {},
  getAccountForSession: () => null,
  getRouterStatus: () => ({ accounts: [{ ...SEAT, available: true }], queue: [], earliestReset: null }),
  getAccountById: () => SEAT,
  seatCount: () => 1,
  pickAccount: () => SEAT,
}))
vi.mock('./seat-pool.js', async (orig) => ({ ...(await orig<Record<string, unknown>>()), seatKind: () => 'claude' }))
vi.mock('./seat-assign.js', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  recordSessionSeat: () => {},
  assignSeatForStart: () => ({ seat: { ...SEAT, customLabel: null }, engine: 'claude', model: 'm', env: {}, mount: null }),
}))
vi.mock('./session-manager.js', () => {
  class BranchLeaseConflictError extends Error {}
  class SessionLeaseConflictError extends Error {}
  let n = 0
  return {
    startSession: vi.fn(),
    ensureUser: () => {},
    ensureObjectiveMemoryDir: () => {},
    reapPredecessorSessions: () => {},
    emitSessionLeaseConflictWarning: () => {},
    generateSessionId: (o: { id: number }) => `cc-${o.id}-${3000 + n++}`,
    BranchLeaseConflictError,
    SessionLeaseConflictError,
  }
})
vi.mock('./prompt-builder.js', () => ({ buildPrompt: () => 'BASE PROMPT', resolveWorkdir: () => WORKDIR }))
const BASE = vi.hoisted(() => ({
  info: null as null | { base_ref: string; base_sha: string | null; fetched: boolean; fetched_at: string | null; branch_existed: boolean },
}))
vi.mock('./session-worktree.js', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  computeIsolation: () => ({ projectDir: WORKDIR, worktreePath: WORKDIR, sessionId: 'x' }),
  ensureWorktree: () => WORKDIR,
  ensureWorktreeHookAssets: () => undefined,
  worktreeBaseInfo: () => BASE.info,
}))
vi.mock('./worktree-gitdir.js', () => ({ resolveCommonDir: () => undefined }))
vi.mock('./session-spawn-env.js', () => ({ buildSpawnEnv: () => ({}) }))
vi.mock('./session-control.js', () => ({ isSessionActive: () => false }))
vi.mock('./objective-session-claim.js', () => ({ claimObjectiveSession: () => ({ outcome: 'claimed' }) }))
vi.mock('./branch-lease.js', () => ({ acquireBranchLease: () => ({ status: 'acquired' }) }))

const { initDb, getDb } = await import('../db/index.js')
const { startSession } = await import('./session-start.js')
const { enqueueFollowUp, listPendingFollowUps } = await import('./followup-queue.js')
const { activeSessions } = await import('./session-registry.js')

const SHA = 'a1b2c3d4e5f6a7b8c9d0a1b2c3d4e5f6a7b8c9d0'

function makeCard(): number {
  return Number(
    getDb().prepare(
      `INSERT INTO objectives (title, description, status, workspace, agent_context, project, create_pr)
       VALUES ('Handoff card', 'Do it.', 'queue', 'operationkit', 'general', 'test-repo', 1)`,
    ).run().lastInsertRowid,
  )
}
const objective = (id: number) => getDb().prepare('SELECT * FROM objectives WHERE id = ?').get(id) as never
const lastPrompt = () => spawnInTmux.mock.calls.at(-1)![0].prompt

beforeAll(() => { initDb() })
afterAll(() => { fs.rmSync(TMP, { recursive: true, force: true }) })
beforeEach(() => {
  spawnInTmux.mockClear()
  activeSessions.clear()
  spawnFails.on = false
  BASE.info = { base_ref: 'origin/main', base_sha: SHA, fetched: true, fetched_at: '2026-12-07T15:44:10.000Z', branch_existed: false }
})

describe('startSession hands stored notes and the base commit to the worker (obj 902606)', () => {
  it('a note stored while queued is in the next start prompt, once, with the base line', async () => {
    const id = makeCard()
    enqueueFollowUp(getDb(), id, `cc-${id}-1`, 'Wait for the 3:02 PR before touching auth.', { kind: 'agent', label: 'Grok', verified: false } as never)
    await startSession(objective(id))
    const prompt = lastPrompt()
    expect(prompt.startsWith('BASE PROMPT')).toBe(true)
    expect(prompt).toContain('## Messages left on this card while it waited')
    expect(prompt).toContain('Wait for the 3:02 PR before touching auth.')
    expect(prompt).toContain(`You started from origin/main at ${SHA.slice(0, 12)} (fetched 2026-12-07 15:44 UTC).`)
    expect(listPendingFollowUps(getDb(), id)).toHaveLength(0)

    // Recorded for operators: session log header + activity_log.
    const log = fs.readFileSync(spawnInTmux.mock.calls.at(-1)![0].logPath, 'utf8')
    expect(log).toContain(`Base: origin/main @ ${SHA} (fetch ok at 2026-12-07T15:44:10.000Z)`)
    const row = getDb().prepare("SELECT title, metadata FROM activity_log WHERE objective_id = ? AND metadata LIKE '%worktree_base%'").get(id) as { title: string; metadata: string }
    expect(row.title).toBe('worktree_base')
    expect(JSON.parse(row.metadata)).toMatchObject({ kind: 'worktree_base', base_sha: SHA, fetched: true })

    // A second start does not repeat the note.
    await startSession(objective(id))
    expect(lastPrompt()).not.toContain('Messages left on this card')
  })

  it('a failed fetch puts the stale-base warning in the prompt and a worktree_base_stale row', async () => {
    BASE.info = { base_ref: 'origin/main', base_sha: SHA, fetched: false, fetched_at: null, branch_existed: false }
    const id = makeCard()
    await startSession(objective(id))
    expect(lastPrompt()).toContain('fetch failed, base may be stale: run git fetch first')
    const row = getDb().prepare("SELECT title FROM activity_log WHERE objective_id = ? AND metadata LIKE '%worktree_base%'").get(id) as { title: string }
    expect(row.title).toBe('worktree_base_stale')
  })

  it('no base info (reused worktree) adds no base block', async () => {
    BASE.info = null
    const id = makeCard()
    await startSession(objective(id))
    expect(lastPrompt()).toBe('BASE PROMPT')
  })

  it('a spawn that fails puts the claimed notes back for the next try', async () => {
    const id = makeCard()
    enqueueFollowUp(getDb(), id, `cc-${id}-1`, 'note survives a failed start')
    spawnFails.on = true
    await expect(startSession(objective(id))).rejects.toThrow(/tmux refused/)
    expect(listPendingFollowUps(getDb(), id).map(n => n.message)).toEqual(['note survives a failed start'])
    spawnFails.on = false
    await startSession(objective(id))
    expect(lastPrompt()).toContain('note survives a failed start')
  })
})
