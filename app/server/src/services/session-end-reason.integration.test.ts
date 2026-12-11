/**
 * obj 902605 — the real wiring: the poller's dead branch reads docker's record
 * of the jail and writes ONE end reason onto the card; the runner's ceiling stop
 * records time_limit; the next run's prompt (buildPrompt) carries it.
 * docker itself is the one thing faked: inspectJailSync returns a fixture.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import type { Objective } from '@operationkit/shared'
import type { JailEndState } from './session-jail.js'

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-end-reason-int-'))
process.env.DB_PATH = path.join(TMP, 'db.sqlite')
process.env.JWT_SECRET = 'test-secret-902605-int'
process.env.TRANSCRIPT_DIR = TMP
process.env.PROJECTS_DIR = TMP

const broadcastMock = vi.fn()
vi.mock('../ws/index.js', () => ({
  broadcast: (...a: unknown[]) => broadcastMock(...a),
  broadcastToObjective: vi.fn(),
}))
vi.mock('./notifier.js', () => ({ sendTelegram: vi.fn(), insertAlert: vi.fn() }))
vi.mock('./session-intel-pipeline.js', () => ({ queueExtraction: vi.fn() }))
vi.mock('./session-control.js', async (orig) => ({
  ...(await (orig() as Promise<Record<string, unknown>>)),
  killTmuxByName: () => true,
}))
let inspectFixture: JailEndState | null = null
const inspectCalls: Array<string | number> = []
vi.mock('./session-jail.js', async (orig) => ({
  ...(await (orig() as Promise<Record<string, unknown>>)),
  inspectJailSync: (id: string | number) => { inspectCalls.push(id); return inspectFixture },
}))

const { getDb, initDb } = await import('../db/index.js')
const { recordDeadSessionEndReason, enforceRunningCeiling } = await import('./poller-loop.js')
const { setObjectiveCeiling } = await import('./job-accounting.js')
const { recordSessionSpawn } = await import('./session-spawn-clock.js')
const { buildPrompt } = await import('./prompt-builder.js')
const { recordProgress } = await import('./objective-progress.js')

beforeAll(() => { initDb() })
afterAll(() => {
  try { getDb().close() } catch { /* ignore */ }
  fs.rmSync(TMP, { recursive: true, force: true })
})
beforeEach(() => { broadcastMock.mockClear(); inspectCalls.length = 0; inspectFixture = null })

const GiB = 1024 ** 3
let nextId = 9026100
function seedWorking(): { id: number; sessionId: string } {
  const id = nextId++
  const sessionId = `cc-${id}-s1`
  getDb().prepare(
    `INSERT INTO objectives (id, title, description, type, status, effort, session_id, project, workspace, create_pr, delegate_mode)
     VALUES (?, ?, 'Build the thing.', 'task', 'working', 'normal', ?, 'operationkit', 'operationkit', 0, 0)`,
  ).run(id, `card ${id}`, sessionId)
  // A transcript with real work and no result event: the shape of a killed run.
  fs.writeFileSync(path.join(TMP, `${sessionId}.jsonl`), [
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'npm test' } }] } }),
    JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'running…' }] } }),
  ].join('\n') + '\n')
  return { id, sessionId }
}
const row = (id: number) => getDb().prepare('SELECT * FROM objectives WHERE id = ?').get(id) as Objective & Record<string, any>

describe('poller dead branch → end reason on the card', () => {
  it('docker says OOMKilled → "Stopped: ran out of memory (cap 12g)", activity row, broadcast', async () => {
    const { id, sessionId } = seedWorking()
    inspectFixture = { status: 'exited', oomKilled: true, exitCode: 0, error: '', memoryBytes: 12 * GiB, sessionId, finishedAt: null }
    await recordDeadSessionEndReason(row(id), {})
    expect(inspectCalls).toEqual([id])
    expect(row(id).last_end_reason).toBe('oom')
    expect(row(id).last_end_sentence).toBe('Stopped: ran out of memory (cap 12g).')
    const act = getDb().prepare("SELECT detail FROM activity_log WHERE objective_id = ? AND title = 'session_end_reason'").all(id)
    expect(act).toEqual([{ detail: 'Stopped: ran out of memory (cap 12g).' }])
    expect(broadcastMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'objective_updated' }))

    // A re-tick of the same dead session does not inspect docker again.
    await recordDeadSessionEndReason(row(id), {})
    expect(inspectCalls).toEqual([id])
  })

  it('a usage-limit death with no docker record is usage_limit', async () => {
    const { id } = seedWorking()
    await recordDeadSessionEndReason(row(id), { limitHit: true })
    expect(row(id).last_end_reason).toBe('usage_limit')
  })

  it('a container left by ANOTHER session is ignored (no false OOM) → crash', async () => {
    const { id } = seedWorking()
    inspectFixture = { status: 'exited', oomKilled: true, exitCode: 137, error: '', memoryBytes: 12 * GiB, sessionId: 'cc-someone-else', finishedAt: null }
    await recordDeadSessionEndReason(row(id), {})
    expect(row(id).last_end_reason).toBe('crash')
  })
})

describe('runner ceiling stop → time_limit', () => {
  it('a wall-clock ceiling stop records time_limit on the card', async () => {
    const { id, sessionId } = seedWorking()
    setObjectiveCeiling(getDb(), id, { wallclockMs: 1_000 })
    recordSessionSpawn(getDb(), sessionId, Date.now() - 60_000)
    expect(await enforceRunningCeiling(row(id))).toBe(true)
    expect(row(id).last_end_reason).toBe('time_limit')
    expect(row(id).last_end_sentence).toMatch(/^Stopped: hit its time limit\. Wall-clock ceiling reached/)
  })
})

describe('the next run is told why (buildPrompt)', () => {
  it('a Rework prompt carries the previous end reason and last progress notes', async () => {
    const { id, sessionId } = seedWorking()
    recordProgress(getDb(), id, { step: 3, total_steps: 5, label: 'building the client bundle' })
    inspectFixture = { status: 'exited', oomKilled: true, exitCode: 0, error: '', memoryBytes: 8 * GiB, sessionId, finishedAt: null }
    await recordDeadSessionEndReason(row(id), {})
    const prompt = buildPrompt(row(id))
    expect(prompt).toContain('## Why the last run stopped')
    expect(prompt).toContain('Stopped: ran out of memory (cap 8g).')
    expect(prompt).toContain('step 3/5: building the client bundle')
  })

  it('a card whose last run finished normally gets no such block', () => {
    const { id } = seedWorking()
    expect(buildPrompt(row(id))).not.toContain('Why the last run stopped')
  })
})
