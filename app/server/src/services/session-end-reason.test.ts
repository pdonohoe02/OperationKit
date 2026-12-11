// obj 902605 — one specific end reason per early-stopped session.
// Pure classifier over fake docker-inspect / transcript fixtures, then the store,
// the clear, and the next run's prompt block over a real migrated DB.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import type { JailEndState } from './session-jail.js'

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-end-reason-'))
process.env.DB_PATH = path.join(TMP, 'db.sqlite')
process.env.JWT_SECRET = 'test-secret-902605'

const { getDb, initDb } = await import('../db/index.js')
const {
  classifyEndReason, recordSessionEndReason, clearLastEndReason, getSessionEndReason,
  listSessionEndReasons, buildPreviousRunBlock, endReasonView,
} = await import('./session-end-reason.js')
const { recordProgress } = await import('./objective-progress.js')

beforeAll(() => { initDb() })
afterAll(() => {
  try { getDb().close() } catch { /* ignore */ }
  fs.rmSync(TMP, { recursive: true, force: true })
})

const GiB = 1024 ** 3
/** A fake `docker inspect` State for an exited jail. */
function jail(over: Partial<JailEndState> = {}): JailEndState {
  return { status: 'exited', oomKilled: false, exitCode: 0, error: '', memoryBytes: 12 * GiB, sessionId: 'cc-1-s1', finishedAt: null, ...over }
}
/** A transcript with real work in it. */
const worked = { transcriptRead: true, toolCalls: 14, filesChanged: 3 }

describe('classifyEndReason — one reason per fixture', () => {
  it('oom: docker says OOMKilled → "ran out of memory (cap 12g)"', () => {
    const r = classifyEndReason({ jail: jail({ oomKilled: true, exitCode: 137 }), ...worked })
    expect(r.reason).toBe('oom')
    expect(r.sentence).toBe('Stopped: ran out of memory (cap 12g).')
    expect(r.detail).toMatchObject({ oom_killed: true, exit_code: 137, memory_bytes: 12 * GiB })
  })

  it('oom with no cap says so', () => {
    expect(classifyEndReason({ jail: jail({ oomKilled: true, memoryBytes: null }), ...worked }).sentence)
      .toBe('Stopped: ran out of memory (no memory cap was set).')
  })

  it('time_limit: the runner stopped it at its wall-clock ceiling', () => {
    const r = classifyEndReason({ ceiling: { kind: 'wallclock', reason: 'Wall-clock ceiling reached: 3600s used against a 3600s ceiling.' }, ...worked })
    expect(r.reason).toBe('time_limit')
    expect(r.sentence).toMatch(/^Stopped: hit its time limit\. Wall-clock ceiling reached/)
  })

  it('budget: the cost ceiling, and the per-run turn cap', () => {
    expect(classifyEndReason({ ceiling: { kind: 'cost', reason: 'Cost ceiling reached: $5.0000 spent against a $5 ceiling.' } }).reason).toBe('budget')
    const turns = classifyEndReason({ turnsExhausted: true, ...worked })
    expect(turns.reason).toBe('budget')
    expect(turns.sentence).toMatch(/turn budget/)
  })

  it('usage_limit: the account hit its usage or spend limit', () => {
    expect(classifyEndReason({ limitHit: true, ...worked })).toMatchObject({ reason: 'usage_limit', sentence: 'Stopped: the AI account hit its usage limit.' })
    expect(classifyEndReason({ spendCapHit: true }).sentence).toBe('Stopped: the AI account hit its spend cap.')
  })

  it('startup_failure: the wrapper never got the agent running', () => {
    const r = classifyEndReason({
      startupFailure: { reason: 'workdir_unreachable', exitCode: 78, stderrTail: 'cd: /workspace: Permission denied', workdir: '/workspace' },
      transcriptRead: true, toolCalls: 0, filesChanged: 0,
    })
    expect(r.reason).toBe('startup_failure')
    expect(r.sentence).toMatch(/^Stopped: the session failed to start\./)
  })

  it('no_output: the transcript was read and shows nothing done', () => {
    const r = classifyEndReason({ jail: jail(), transcriptRead: true, toolCalls: 0, filesChanged: 0 })
    expect(r.reason).toBe('no_output')
  })

  it('crash: real work then an exit with no result; exit code and docker error are named', () => {
    expect(classifyEndReason({ jail: jail({ exitCode: 1, error: 'runc: something broke' }), ...worked }).sentence)
      .toBe('Stopped: the session crashed (exit code 1); docker: runc: something broke.')
    expect(classifyEndReason({ jail: jail({ exitCode: 137 }), ...worked }).sentence)
      .toBe('Stopped: the session was killed (exit 137, SIGKILL).')
    // tmux mode (no docker record) and an unreadable transcript are a crash, never "no output".
    expect(classifyEndReason({ transcriptRead: false }).reason).toBe('crash')
    expect(classifyEndReason({ ...worked }).sentence).toBe('Stopped: the session process ended before finishing its turn.')
  })

  it('precedence: ceiling > oom > usage limit > turn cap > startup failure > no output > crash', () => {
    const sf = { reason: 'x', exitCode: 1, stderrTail: '' }
    expect(classifyEndReason({ ceiling: { kind: 'wallclock', reason: 'r' }, jail: jail({ oomKilled: true }), limitHit: true }).reason).toBe('time_limit')
    expect(classifyEndReason({ jail: jail({ oomKilled: true }), limitHit: true, startupFailure: sf }).reason).toBe('oom')
    expect(classifyEndReason({ limitHit: true, turnsExhausted: true, startupFailure: sf }).reason).toBe('usage_limit')
    expect(classifyEndReason({ turnsExhausted: true, startupFailure: sf }).reason).toBe('budget')
    expect(classifyEndReason({ startupFailure: sf, transcriptRead: true, toolCalls: 0 }).reason).toBe('startup_failure')
  })
})

let nextId = 9026050
function seed(fields: Record<string, unknown> = {}): number {
  const id = nextId++
  getDb().prepare(
    `INSERT INTO objectives (id, title, type, status, effort, session_id, project, workspace)
     VALUES (?, ?, 'task', ?, 'normal', ?, 'operationkit', 'operationkit')`,
  ).run(id, `card ${id}`, fields.status ?? 'review', fields.session_id ?? `cc-${id}-s1`)
  return id
}
const row = (id: number) => getDb().prepare('SELECT * FROM objectives WHERE id = ?').get(id) as Record<string, any>

describe('recordSessionEndReason / clear / list', () => {
  it('stores per session, mirrors onto the card, writes ONE activity row, and is idempotent', () => {
    const db = getDb()
    const id = seed()
    const oom = classifyEndReason({ jail: jail({ oomKilled: true }), ...worked })
    expect(recordSessionEndReason(db, { id, project: 'operationkit', workspace: 'operationkit' }, `cc-${id}-s1`, oom)).toBe(true)
    expect(recordSessionEndReason(db, { id }, `cc-${id}-s1`, classifyEndReason({ ...worked }))).toBe(false) // first wins
    const card = row(id)
    expect(card.last_end_reason).toBe('oom')
    expect(card.last_end_sentence).toBe('Stopped: ran out of memory (cap 12g).')
    expect(card.last_end_session_id).toBe(`cc-${id}-s1`)
    expect(getSessionEndReason(db, `cc-${id}-s1`)?.reason).toBe('oom')
    const acts = db.prepare("SELECT * FROM activity_log WHERE objective_id = ? AND title = 'session_end_reason'").all(id) as any[]
    expect(acts).toHaveLength(1)
    expect(acts[0].detail).toBe('Stopped: ran out of memory (cap 12g).')
    expect(JSON.parse(acts[0].metadata)).toMatchObject({ kind: 'session_end_reason', end_reason: 'oom' })
    expect(endReasonView(card)).toMatchObject({ reason: 'oom', sentence: 'Stopped: ran out of memory (cap 12g).', session_id: `cc-${id}-s1` })
  })

  it('keeps every run\'s reason; a clean finish clears only the card line', () => {
    const db = getDb()
    const id = seed()
    recordSessionEndReason(db, { id }, `cc-${id}-s1`, classifyEndReason({ jail: jail({ oomKilled: true }) }))
    recordSessionEndReason(db, { id }, `cc-${id}-s2`, classifyEndReason({ limitHit: true }))
    expect(row(id).last_end_reason).toBe('usage_limit')
    expect(listSessionEndReasons(db, id).map(r => r.reason)).toEqual(['oom', 'usage_limit'])
    clearLastEndReason(db, id)
    expect(row(id).last_end_reason).toBeNull()
    expect(endReasonView(row(id))).toBeNull()
    expect(listSessionEndReasons(db, id)).toHaveLength(2) // history stays
  })
})

describe('a session resumed under the same id that dies again', () => {
  it('re-ticks of one death are no-ops; a later spawn of the same session records its own new reason', async () => {
    const db = getDb()
    const { recordSessionSpawn } = await import('./session-spawn-clock.js')
    const id = seed()
    const sid = `cc-${id}-s1`
    recordSessionSpawn(db, sid, Date.now() - 60_000)
    expect(recordSessionEndReason(db, { id }, sid, classifyEndReason({ limitHit: true }))).toBe(true)
    expect(recordSessionEndReason(db, { id }, sid, classifyEndReason({ jail: jail({ oomKilled: true }) }))).toBe(false)
    expect(row(id).last_end_reason).toBe('usage_limit')
    // Auto-resume on another account: same session id, new spawn start.
    recordSessionSpawn(db, sid, Date.now() + 5_000)
    expect(recordSessionEndReason(db, { id }, sid, classifyEndReason({ jail: jail({ oomKilled: true }) }))).toBe(true)
    expect(row(id).last_end_reason).toBe('oom')
    expect(getSessionEndReason(db, sid)?.reason).toBe('oom')
    expect(db.prepare("SELECT COUNT(*) AS c FROM activity_log WHERE objective_id = ? AND title = 'session_end_reason'").get(id)).toEqual({ c: 2 })
  })
})

describe('buildPreviousRunBlock — what the next run is told', () => {
  it('names the end reason and the last few progress notes', () => {
    const db = getDb()
    const id = seed()
    recordProgress(db, id, { step: 1, total_steps: 3, label: 'installing deps' })
    recordProgress(db, id, { step: 2, total_steps: 3, label: 'running the full test suite', note: '4,000 tests' })
    recordSessionEndReason(db, { id }, `cc-${id}-s1`, classifyEndReason({ jail: jail({ oomKilled: true }) }))
    const block = buildPreviousRunBlock(db, row(id) as any)
    expect(block).toContain('## Why the last run stopped')
    expect(block).toContain('Stopped: ran out of memory (cap 12g).')
    expect(block).toContain('End reason: `oom`.')
    expect(block).toContain('step 2/3: running the full test suite — 4,000 tests')
    expect(block.indexOf('step 2/3')).toBeLessThan(block.indexOf('step 1/3')) // newest first
  })

  it('is empty when the last run finished normally', () => {
    const id = seed()
    expect(buildPreviousRunBlock(getDb(), row(id) as any)).toBe('')
  })
})
