/**
 * Integration tests for Antigravity (Gemini 4 Neon / agy) terminal outcomes,
 * durable noop_respawn accounting, and poller -> ai_review routing (obj 902540).
 *
 * Driven against a real migrated SQLite database and real on-disk agy JSONL
 * transcripts in the style of reviewer-no-output.integration.test.ts and
 * execution-readiness-b.integration.test.ts.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import type { Objective } from '@operationkit/shared'

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-agy-outcome-'))
process.env.DB_PATH = path.join(TMP, 'db.sqlite')
process.env.TRANSCRIPT_DIR = TMP
process.env.PROJECTS_DIR = TMP

const broadcastMock = vi.fn()
const reviewerSpawns: Array<{ id: number; iteration: number }> = []
const workerStarts: number[] = []
const queuedExtractions: Array<{ objectiveId: number; sessionId: string; jsonlPath: string }> = []

vi.mock('child_process', async (orig) => {
  const actual = await orig<typeof import('child_process')>()
  return {
    ...actual,
    execSync: vi.fn(() => { throw new Error('tmux/git unavailable in test') }),
    execFile: vi.fn((_cmd: string, _args: string[], _opts: unknown, cb?: (err: Error | null, stdout: string) => void) => {
      const done = typeof _opts === 'function' ? (_opts as (err: Error | null, stdout: string) => void) : cb
      done?.(new Error('gh unavailable in test'), '')
    }),
  }
})
vi.mock('../ws/index.js', () => ({
  broadcast: (...a: unknown[]) => broadcastMock(...a),
  broadcastToObjective: vi.fn(),
}))
vi.mock('./notifier.js', () => ({ sendTelegram: vi.fn(), insertAlert: vi.fn() }))
vi.mock('./session-intel-summary.js', () => ({ generateSummary: vi.fn(async () => null) }))
vi.mock('./session-manager.js', async (orig) => {
  const actual = await orig<typeof import('./session-manager.js')>()
  return {
    ...actual,
    handleSessionDeath: vi.fn((sid: string) => {
      const db = getDb()
      const obj = db.prepare('SELECT * FROM objectives WHERE session_id = ?').get(sid) as Objective | undefined
      if (obj) {
        queuedExtractions.push({ objectiveId: obj.id, sessionId: sid, jsonlPath: path.join(TMP, `${sid}.jsonl`) })
      }
      return {
        limitHit: false, spendCapHit: false, overloaded: false, turnsExhausted: false,
        authFailed: false, authReason: null, toolCalls: 2, accountId: null,
      }
    }),
    startSession: vi.fn(async (o: { id: number }) => { workerStarts.push(o.id); return `cc-${o.id}-respawn` }),
    spawnReviewerSession: vi.fn(async (o: Objective) => {
      reviewerSpawns.push({ id: o.id, iteration: o.ai_review_iteration || 0 })
      return `cc-review-${o.id}-1`
    }),
    sendFollowUp: vi.fn(async () => undefined),
    sendFollowUpHeld: vi.fn(() => 'resumed'),
    sweepOrphanWorkerTmux: vi.fn(),
  }
})

const { getDb, initDb } = await import('../db/index.js')
const { handleDeadSessionOutcome, pollActiveSessions, noopRespawnCounts } = await import('./poller-loop.js')
const { bumpAttempt, getAttempts } = await import('./job-accounting.js')
const { extractDeterministic } = await import('./session-intel-parse.js')
const { extractionAggregateDelta } = await import('./session-intel-pipeline.js')

const J = (o: unknown) => JSON.stringify(o)

const AGY_CONV = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
const AGY_INIT = {
  event: 'init',
  conversation_id: AGY_CONV,
  init: { model: 'gemini-4-neon-high', cwd: '/workspace', tools: ['run_command', 'read_file', 'write_file', 'edit_file'] },
}
const AGY_WORK_STEPS = [
  {
    event: 'step_update',
    step_update: {
      conversation_id: AGY_CONV,
      step_index: 2,
      state: 'ACTIVE',
      step_type: 'tool',
      tool_name: 'run_command',
      tool_info: { name: 'run_command', parameters: { CommandLine: 'npm test' } },
    },
  },
  {
    event: 'step_update',
    step_update: {
      conversation_id: AGY_CONV,
      step_index: 2,
      state: 'DONE',
      step_type: 'tool',
      tool_name: 'run_command',
      tool_info: { name: 'run_command', parameters: { CommandLine: 'npm test' } },
    },
  },
  {
    event: 'step_update',
    step_update: {
      conversation_id: AGY_CONV,
      step_index: 3,
      state: 'DONE',
      step_type: 'tool',
      tool_name: 'edit_file',
      tool_info: { name: 'edit_file', parameters: { Path: '/workspace/app/server/src/fix.ts' } },
    },
  },
]
const AGY_SUCCESS_RESULT = {
  event: 'result',
  result: {
    conversation_id: AGY_CONV,
    status: 'SUCCESS',
    response: 'Fix implemented and PR #1099 opened.',
    error: '',
    duration_seconds: 62.4,
    num_turns: 3,
    usage: {
      input_tokens: 180000,
      output_tokens: 24000,
      thinking_tokens: 6000,
      cache_read_tokens: 40000,
      total_tokens: 204000,
    },
  },
}

beforeAll(() => { initDb() })
afterAll(() => {
  try { getDb().close() } catch { /* ignore */ }
  fs.rmSync(TMP, { recursive: true, force: true })
})
beforeEach(() => {
  broadcastMock.mockClear()
  reviewerSpawns.length = 0
  workerStarts.length = 0
  queuedExtractions.length = 0
  noopRespawnCounts.clear()
  getDb().prepare('DELETE FROM objective_job_attempts').run()
  getDb().prepare('DELETE FROM activity_log').run()
  getDb().prepare('DELETE FROM session_intel').run()
  getDb().prepare('DELETE FROM objectives').run()
})

let nextId = 9025400
function seedNeonCard(over: Partial<{
  status: string; type: string; create_pr: number; pr_number: number | null; pr_url: string | null
}> = {}): { id: number; session_id: string } {
  const db = getDb()
  const id = nextId++
  const sessionId = `cc-${id}-neon`
  db.prepare(
    `INSERT INTO objectives (id, title, type, status, effort, model, session_id, project, workspace, create_pr, pr_number, pr_url, delegate_mode)
     VALUES (?, ?, ?, ?, 'high', 'gemini-4-neon-high', ?, 'operationkit', 'operationkit', ?, ?, ?, 0)`,
  ).run(
    id,
    `Neon audit #${id}`,
    over.type ?? 'task',
    over.status ?? 'working',
    sessionId,
    over.create_pr ?? 1,
    over.pr_number ?? null,
    over.pr_url ?? null,
  )
  return { id, session_id: sessionId }
}

function writeTranscript(sessionId: string, events: unknown[], logText = '[wrapper] Starting\n'): string {
  const p = path.join(TMP, `${sessionId}.jsonl`)
  fs.writeFileSync(p, events.map(J).join('\n') + (events.length ? '\n' : ''))
  fs.writeFileSync(path.join(TMP, `${sessionId}.log`), logText)
  return p
}

function cardOf(id: number) {
  return getDb().prepare('SELECT * FROM objectives WHERE id = ?').get(id) as Objective
}

describe('handleDeadSessionOutcome — Antigravity (agy) produced-output vs no-output', () => {
  it('real-work agy transcript (tool steps, even killed before result) -> produced-output, resets noop_respawn, never blocks', async () => {
    const db = getDb()
    const { id, session_id } = seedNeonCard()
    // Pre-seed a prior noop_respawn attempt to prove a real-work session resets it.
    bumpAttempt(db, id, 'noop_respawn')
    expect(getAttempts(db, id, 'noop_respawn')).toBe(1)

    writeTranscript(session_id, [AGY_INIT, ...AGY_WORK_STEPS])
    const blocked = await handleDeadSessionOutcome(cardOf(id))

    expect(blocked).toBe(false)
    expect(getAttempts(db, id, 'noop_respawn')).toBe(0)
    expect(cardOf(id).ai_review_verdict).toBeNull()
  })

  it('answer-only agy transcript (SUCCESS with non-empty response, 0 tools) -> produced-output, resets noop_respawn', async () => {
    const db = getDb()
    const { id, session_id } = seedNeonCard()
    bumpAttempt(db, id, 'noop_respawn')

    writeTranscript(session_id, [AGY_INIT, AGY_SUCCESS_RESULT])
    const blocked = await handleDeadSessionOutcome(cardOf(id))

    expect(blocked).toBe(false)
    expect(getAttempts(db, id, 'noop_respawn')).toBe(0)
    expect(cardOf(id).ai_review_verdict).toBeNull()
  })

  it('init-only agy transcript (no tool steps, no SUCCESS result) -> no-output, bumps durable budget and blocks at 2/2', async () => {
    const db = getDb()
    const { id, session_id } = seedNeonCard()
    writeTranscript(session_id, [AGY_INIT])

    expect(await handleDeadSessionOutcome(cardOf(id))).toBe(true) // attempt 1/2 -> one retry, same session (obj 902840)
    expect(getAttempts(db, id, 'noop_respawn')).toBe(1)

    expect(await handleDeadSessionOutcome(cardOf(id))).toBe(true) // attempt 2/2 -> blocked
    expect(getAttempts(db, id, 'noop_respawn')).toBe(2)
    const card = cardOf(id)
    expect(card.status).toBe('review')
    expect(card.ai_review_verdict).toBe('blocked')
    expect(card.ai_review_findings).toContain('produced no output')
  })

  it('ERROR-only agy transcript (no tool steps, no SUCCESS result) -> still classifies no-output', async () => {
    const db = getDb()
    const { id, session_id } = seedNeonCard()
    writeTranscript(session_id, [
      AGY_INIT,
      { event: 'result', result: { conversation_id: '', status: 'ERROR', response: '', error: 'internal error', usage: {} } },
    ])

    expect(await handleDeadSessionOutcome(cardOf(id))).toBe(true) // retried (obj 902840)
    expect(await handleDeadSessionOutcome(cardOf(id))).toBe(true)
    expect(getAttempts(db, id, 'noop_respawn')).toBe(2)
    expect(cardOf(id).ai_review_verdict).toBe('blocked')
  })
})

describe('end-to-end poller transition for a finished gemini-4-neon-high card', () => {
  it('routes to ai_review with ai_review_iteration >= 1, resets noop_respawn, and records total_tokens > 0', async () => {
    const db = getDb()
    const { id, session_id } = seedNeonCard({
      create_pr: 1,
      pr_number: 1099,
      pr_url: 'https://github.com/example-org/example-repo/pull/1099',
    })
    bumpAttempt(db, id, 'noop_respawn')
    const jsonlPath = writeTranscript(session_id, [
      { type: 'prompt', text: 'Run audit', timestamp: '2026-12-06T16:00:00Z' },
      AGY_INIT,
      ...AGY_WORK_STEPS,
      AGY_SUCCESS_RESULT,
    ])

    await pollActiveSessions()

    const card = cardOf(id)
    expect(card.status).toBe('ai_review')
    expect(card.ai_review_iteration).toBeGreaterThanOrEqual(1)
    expect(card.ai_review_verdict).toBeNull()
    expect(reviewerSpawns).toEqual([{ id, iteration: 1 }])
    expect(workerStarts).toEqual([]) // never mistaken for a no-op respawn
    expect(getAttempts(db, id, 'noop_respawn')).toBe(0) // durable budget reset, not burned

    // Verify the deterministic extraction that handleSessionDeath queues yields real tokens
    expect(queuedExtractions).toEqual([{ objectiveId: id, sessionId: session_id, jsonlPath }])
    const intel = await extractDeterministic(jsonlPath)
    expect(intel.toolCalls).toBe(2)
    expect(intel.totalTokens).toBe(250000)
    expect(intel.totalCost).toBe(0)
    expect(intel.modelUsage).toEqual({ 'gemini-4-neon-high': { tokens: 250000, cost_usd: 0 } })

    const delta = extractionAggregateDelta(intel, undefined)
    db.prepare('UPDATE objectives SET total_tokens = total_tokens + ?, total_cost_usd = total_cost_usd + ? WHERE id = ?')
      .run(delta.tokens, delta.cost, id)
    expect(cardOf(id).total_tokens).toBe(250000)
  })
})
