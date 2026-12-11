// obj 902752 — a follow-up whose engine has no healthy seat (every account
// busy/exhausted, e.g. an exclusive `cli_login` seat like Antigravity or Codex
// already in use) used to enqueue and return `sessionId` SILENTLY, exactly
// like a real spawn. Callers (internal-hermes.ts's /message route,
// poller-worker.ts's unanswered/queued-followup redelivery) then wrote
// status='working' as if a process had started. This is the regression
// coverage for the fix: sendFollowUp now throws FollowUpQueuedError instead
// of returning, and sendFollowUpHeld wraps it with the same respawn hold
// objectives-output.ts's deferred spawn already takes.
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-seat-busy-'))
const TRANSCRIPTS = path.join(TMP, 'transcripts')
const SEAT_HOME = path.join(TMP, 'seat-home')
const WORKDIR = path.join(TMP, 'workdir')
fs.mkdirSync(TRANSCRIPTS, { recursive: true })
fs.mkdirSync(WORKDIR, { recursive: true })
process.env.DB_PATH = path.join(TMP, 'test.db')
process.env.TRANSCRIPT_DIR = TRANSCRIPTS

const spawnInTmux = vi.fn((_opts: Record<string, unknown>) => 'tmux-test')
vi.mock('./session-tmux.js', () => ({ spawnInTmux: (o: Record<string, unknown>) => spawnInTmux(o), invalidateSessionLivenessCache: () => {} }))
// activity-log.ts pulls in ../ws/index.js (→ node-pty) just for `broadcast`;
// stub it so this unit test exercises sendFollowUp without a real terminal
// bridge (node-pty has no prebuilt binary / build toolchain in every sandbox).
vi.mock('../ws/index.js', () => ({ broadcast: () => {} }))

const enqueueSession = vi.fn()
const SEAT = { id: 'seat-1', label: 'Seat 1', homeDir: SEAT_HOME, activeSessions: [] as string[] }
/** Mutated per-test: null = no seat available (enqueue path), SEAT = a healthy seat. */
let seatAvailable: typeof SEAT | null = null
vi.mock('./account-router.js', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  recordSessionStart: () => {},
  enqueueSession: (id: number) => enqueueSession(id),
  getAccountForSession: () => null,
  getRouterStatus: () => ({ accounts: [{ ...SEAT, available: true }], queue: [], earliestReset: null }),
  // No seat available for the follow-up's engine by default — the exact
  // condition that used to enqueue-and-return-silently.
  chooseFollowUpAccount: () => (seatAvailable ? { account: seatAvailable, rerouted: false } : { account: null, rerouted: false }),
  getAccountById: () => seatAvailable,
  seatCount: () => 1,
}))
vi.mock('./seat-pool.js', async (orig) => ({ ...(await orig<Record<string, unknown>>()), seatKind: () => 'claude' }))
vi.mock('./seat-assign.js', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  recordSessionSeat: () => {},
  seatSignIn: () => ({ env: {}, mount: null }),
}))
vi.mock('./session-manager.js', () => {
  class BranchLeaseConflictError extends Error {}
  class SessionLeaseConflictError extends Error {}
  return {
    startSession: vi.fn(),
    ensureUser: () => {},
    ensureObjectiveMemoryDir: () => {},
    reapPredecessorSessions: () => {},
    emitSessionLeaseConflictWarning: () => {},
    BranchLeaseConflictError,
    SessionLeaseConflictError,
  }
})
vi.mock('./prompt-builder.js', () => ({
  buildPrompt: () => 'BASE PROMPT',
  buildObjectiveHistory: () => 'FULL FLATTENED HISTORY',
  assembleFlattenedFollowUpPrompt: (base: string, _hist: string, msg: string) => `${base}\n${msg}`,
  resolveWorkdir: () => WORKDIR,
}))
vi.mock('./session-worktree.js', () => ({
  computeIsolation: () => null,
  ensureWorktree: () => null,
  ensureWorktreeHookAssets: () => undefined,
}))
vi.mock('./session-spawn-env.js', () => ({ buildSpawnEnv: () => ({}) }))
vi.mock('./session-control.js', () => ({ isSessionActive: () => false }))
vi.mock('./objective-session-claim.js', () => ({ claimObjectiveSession: () => ({ outcome: 'claimed' }) }))

const { initDb, getDb } = await import('../db/index.js')
const { sendFollowUp, sendFollowUpHeld, FollowUpQueuedError } = await import('./session-followup.js')
const { activeSessions } = await import('./session-registry.js')
const { overloadRetryPending } = await import('./session-death.js')

function makeCard(): { id: number; sessionId: string } {
  const db = getDb()
  const id = Number(
    db
      .prepare(
        `INSERT INTO objectives (title, description, completion_goal, status, workspace, agent_context)
         VALUES ('Seat busy card', 'd', 'g', 'working', 'example', 'general')`,
      )
      .run().lastInsertRowid,
  )
  const sessionId = `cc-${id}-2000`
  db.prepare('UPDATE objectives SET session_id = ? WHERE id = ?').run(sessionId, id)
  return { id, sessionId }
}

function objective(id: number) {
  return getDb().prepare('SELECT * FROM objectives WHERE id = ?').get(id) as never
}

beforeAll(() => { initDb() })
afterAll(() => { fs.rmSync(TMP, { recursive: true, force: true }) })
beforeEach(() => {
  spawnInTmux.mockClear()
  enqueueSession.mockClear()
  activeSessions.clear()
  overloadRetryPending.clear()
  seatAvailable = null
})

describe('sendFollowUp when no seat is available', () => {
  it('throws FollowUpQueuedError instead of silently returning sessionId', () => {
    const { id, sessionId } = makeCard()
    expect(() => sendFollowUp(sessionId, 'keep going', objective(id))).toThrow(FollowUpQueuedError)
    expect(spawnInTmux).not.toHaveBeenCalled()
  })

  it('still enqueues the objective on the account router so the drain eventually retries it', () => {
    const { id, sessionId } = makeCard()
    expect(() => sendFollowUp(sessionId, 'keep going', objective(id))).toThrow(FollowUpQueuedError)
    expect(enqueueSession).toHaveBeenCalledWith(id)
  })

  it('the thrown error carries the resolved sessionId', () => {
    const { id, sessionId } = makeCard()
    try {
      sendFollowUp(sessionId, 'keep going', objective(id))
      expect.fail('expected FollowUpQueuedError')
    } catch (err) {
      expect(err).toBeInstanceOf(FollowUpQueuedError)
      expect((err as InstanceType<typeof FollowUpQueuedError>).sessionId).toBe(sessionId)
    }
  })
})

describe('sendFollowUpHeld — respawn hold around sendFollowUp (obj 900547 race)', () => {
  it('releases the hold immediately on a FollowUpQueuedError (nothing is spawning)', () => {
    const { id, sessionId } = makeCard()
    expect(() => sendFollowUpHeld(sessionId, 'keep going', objective(id))).toThrow(FollowUpQueuedError)
    // No lingering hold after a failed (queued) attempt.
    expect(overloadRetryPending.has(sessionId)).toBe(false)
  })

  it('propagates the same FollowUpQueuedError as the bare call', () => {
    const { id, sessionId } = makeCard()
    let bare: unknown
    let held: unknown
    try { sendFollowUp(sessionId, 'a', objective(id)) } catch (e) { bare = e }
    try { sendFollowUpHeld(sessionId, 'b', objective(id)) } catch (e) { held = e }
    expect(bare).toBeInstanceOf(FollowUpQueuedError)
    expect(held).toBeInstanceOf(FollowUpQueuedError)
  })

  it('on a real spawn, holds the poller through the grace window (released, not yet dropped)', () => {
    seatAvailable = SEAT
    const { id, sessionId } = makeCard()
    const sessionId2 = sendFollowUpHeld(sessionId, 'keep going', objective(id))
    expect(sessionId2).toBe(sessionId)
    expect(spawnInTmux).toHaveBeenCalledTimes(1)
    // release(graceMs) schedules the drop for later (unref'd setTimeout) rather
    // than dropping it immediately — so the poller is still held right after a
    // successful respawn, exactly the gap objectives-output.ts's comment on
    // holdPollerForRespawn describes (liveness snapshots lag the real spawn).
    expect(overloadRetryPending.has(sessionId)).toBe(true)
  })
})
