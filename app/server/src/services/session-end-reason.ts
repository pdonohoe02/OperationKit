/**
 * Why a card's session stopped early — ONE specific reason (obj 902605).
 *
 * Before this a card whose session died without a `result` event landed in
 * review saying only "ended unexpectedly (crash/OOM/budget)", and a Rework run
 * started knowing nothing about why the last one stopped. Now the poller's
 * `dead` branch (and the runner's own ceiling stop) gathers the evidence it
 * already has:
 *
 *   - docker's record of the jail (`State.OOMKilled`, `ExitCode`, `Error`,
 *     `HostConfig.Memory`), read BEFORE anything removes the container;
 *   - the job ceiling verdict (cost or wall-clock);
 *   - the account-limit / turn-cap signals `handleSessionDeath` parsed;
 *   - the wrapper's startup-failure event and the transcript's tool/file counts;
 *
 * and {@link classifyEndReason} picks ONE reason from them. It is pure; the
 * order below is the precedence and is tested reason by reason.
 *
 * {@link recordSessionEndReason} stores it per session (`session_end_reasons`),
 * mirrors the newest onto `objectives.last_end_*` (card, get_objective,
 * get_progress), and writes one `activity_log` row. Idempotent per session: the
 * poller re-selects a card every tick. Never throws.
 */
import type { Database } from 'better-sqlite3'
import type { JailEndState } from './session-jail.js'
import { formatDockerSize } from './session-jail.js'
import { describeStartupFailure, type StartupFailure } from './session-startup-failure.js'

export type SessionEndReason =
  | 'oom'
  | 'time_limit'
  | 'budget'
  | 'usage_limit'
  | 'crash'
  | 'startup_failure'
  | 'no_output'

export interface EndReasonSignals {
  /** docker's record of the jail; null/absent in tmux mode or when unreadable. */
  jail?: JailEndState | null
  /** The runner stopped the job at its configured ceiling. */
  ceiling?: { kind: 'cost' | 'wallclock'; reason: string } | null
  /** handleSessionDeath: the account hit a usage / spend limit. */
  limitHit?: boolean
  spendCapHit?: boolean
  /** handleSessionDeath: the per-spawn turn cap (--max-turns) fired. */
  turnsExhausted?: boolean
  /** The wrapper reported a pre-agent failure. */
  startupFailure?: StartupFailure | null
  /** Transcript counts. `transcriptRead` false = the transcript could not be parsed. */
  transcriptRead?: boolean
  toolCalls?: number
  filesChanged?: number
  completedWithAnswer?: boolean
}

export interface EndReasonResult {
  reason: SessionEndReason
  /** The plain line the card shows. */
  sentence: string
  /** Evidence (no transcript text). */
  detail: Record<string, unknown>
}

/** docker exit 137 = SIGKILL: the usual OOM-killer signature when the flag itself was missed. */
const SIGKILL_EXIT = 137

function capText(jail: JailEndState | null | undefined): string {
  return jail?.memoryBytes ? `cap ${formatDockerSize(jail.memoryBytes)}` : 'no memory cap was set'
}

/**
 * Pick ONE reason. Precedence (first match wins):
 *  1. the runner's ceiling stop (it is the runner's own decision);
 *  2. out of memory: docker says OOMKilled;
 *  3. account usage / spend limit;
 *  4. the turn cap (a per-run budget);
 *  5. startup failure (the agent never ran);
 *  6. no output (the transcript was read and shows nothing done);
 *  7. crash: anything else that ended without a result.
 */
export function classifyEndReason(s: EndReasonSignals): EndReasonResult {
  const jail = s.jail ?? null
  const jailDetail = jail
    ? { oom_killed: jail.oomKilled, exit_code: jail.exitCode, docker_error: jail.error || null, memory_bytes: jail.memoryBytes }
    : {}

  if (s.ceiling) {
    const time = s.ceiling.kind === 'wallclock'
    return {
      reason: time ? 'time_limit' : 'budget',
      sentence: time
        ? `Stopped: hit its time limit. ${s.ceiling.reason}`
        : `Stopped: hit its cost budget. ${s.ceiling.reason}`,
      detail: { ceiling: s.ceiling.reason, ...jailDetail },
    }
  }

  if (jail?.oomKilled) {
    return {
      reason: 'oom',
      sentence: `Stopped: ran out of memory (${capText(jail)}).`,
      detail: jailDetail,
    }
  }

  if (s.limitHit || s.spendCapHit) {
    return {
      reason: 'usage_limit',
      sentence: s.spendCapHit
        ? 'Stopped: the AI account hit its spend cap.'
        : 'Stopped: the AI account hit its usage limit.',
      detail: { limit_hit: !!s.limitHit, spend_cap_hit: !!s.spendCapHit, ...jailDetail },
    }
  }

  if (s.turnsExhausted) {
    return {
      reason: 'budget',
      sentence: 'Stopped: used up its turn budget for one run (the per-run turn cap).',
      detail: { turns_exhausted: true, ...jailDetail },
    }
  }

  if (s.startupFailure) {
    return {
      reason: 'startup_failure',
      sentence: `Stopped: the session failed to start. ${describeStartupFailure(s.startupFailure)}`.slice(0, 600),
      detail: { startup_failure: s.startupFailure.reason, ...jailDetail },
    }
  }

  const nothingDone =
    s.transcriptRead === true &&
    (s.toolCalls ?? 0) === 0 &&
    (s.filesChanged ?? 0) === 0 &&
    !s.completedWithAnswer
  if (nothingDone) {
    return {
      reason: 'no_output',
      sentence: 'Stopped: the session ended without producing any output (no tool call, no file change, no answer).',
      detail: { tool_calls: 0, files_changed: 0, ...jailDetail },
    }
  }

  let how = 'the session process ended before finishing its turn'
  if (jail && jail.exitCode === SIGKILL_EXIT) how = 'the session was killed (exit 137, SIGKILL)'
  else if (jail && jail.exitCode != null && jail.exitCode !== 0) how = `the session crashed (exit code ${jail.exitCode})`
  if (jail?.error) how += `; docker: ${jail.error.slice(0, 200)}`
  return {
    reason: 'crash',
    sentence: `Stopped: ${how}.`,
    detail: { tool_calls: s.toolCalls ?? null, files_changed: s.filesChanged ?? null, ...jailDetail },
  }
}

export interface StoredEndReason {
  session_id: string
  objective_id: number
  reason: SessionEndReason
  sentence: string
  detail: Record<string, unknown> | null
  created_at: string
}

function parseRow(r: Record<string, unknown> | undefined): StoredEndReason | null {
  if (!r) return null
  let detail: Record<string, unknown> | null = null
  try { detail = r.detail ? JSON.parse(String(r.detail)) : null } catch { detail = null }
  return {
    session_id: String(r.session_id),
    objective_id: Number(r.objective_id),
    reason: r.reason as SessionEndReason,
    sentence: String(r.sentence),
    detail,
    created_at: String(r.created_at),
  }
}

function sqliteUtcMs(ts: string): number {
  return Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(ts) ? ts : `${ts.replace(' ', 'T')}Z`)
}

/**
 * True when this session's stored reason belongs to its CURRENT spawn. A session
 * resumed under the same id (account-limit rotation, auto-resume) gets a new
 * spawn start (`session_spawns`), so a later death of it is a new stop, not a
 * re-tick of the old one. No spawn clock = the stored reason is current.
 */
export function hasCurrentEndReason(db: Database, sessionId: string): boolean {
  const row = getSessionEndReason(db, sessionId)
  if (!row) return false
  let spawnStart: number | null = null
  try {
    const r = db.prepare('SELECT started_at FROM session_spawns WHERE session_id = ?').get(sessionId) as { started_at: number } | undefined
    spawnStart = r && Number.isFinite(r.started_at) ? r.started_at : null
  } catch { spawnStart = null }
  if (spawnStart == null) return true
  const at = sqliteUtcMs(row.created_at)
  return !Number.isFinite(at) || at >= spawnStart
}

/**
 * Store the reason for this session. Returns true when it was new. Never throws.
 * Within one spawn the first reason wins (the poller re-ticks a dead card every
 * few seconds); a later spawn of the same session id replaces it.
 */
export function recordSessionEndReason(
  db: Database,
  objective: { id: number; project?: string | null; workspace?: string | null },
  sessionId: string,
  result: EndReasonResult,
): boolean {
  if (!sessionId) return false
  try {
    if (hasCurrentEndReason(db, sessionId)) return false
    db.prepare(
      `INSERT INTO session_end_reasons (session_id, objective_id, reason, sentence, detail)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(session_id) DO UPDATE SET
         reason = excluded.reason, sentence = excluded.sentence, detail = excluded.detail, created_at = datetime('now')`,
    ).run(sessionId, objective.id, result.reason, result.sentence, JSON.stringify(result.detail))
  } catch (err) {
    console.warn(`[session-end-reason] could not store the end reason for obj ${objective.id}:`, (err as Error).message)
    return false
  }
  try {
    db.prepare(
      `UPDATE objectives
          SET last_end_reason = ?, last_end_sentence = ?, last_end_session_id = ?, last_end_at = datetime('now')
        WHERE id = ?`,
    ).run(result.reason, result.sentence, sessionId, objective.id)
  } catch { /* old DB without the columns: the per-session row still stands */ }
  try {
    let { project, workspace } = objective
    if (project === undefined || workspace === undefined) {
      const r = db.prepare('SELECT project, workspace FROM objectives WHERE id = ?').get(objective.id) as { project: string | null; workspace: string | null } | undefined
      project = project ?? r?.project
      workspace = workspace ?? r?.workspace
    }
    db.prepare(
      `INSERT INTO activity_log (project, workspace, objective_id, session_id, event_type, title, detail, metadata)
       VALUES (?, ?, ?, ?, 'error', 'session_end_reason', ?, ?)`,
    ).run(
      project || 'unknown',
      workspace ?? null,
      objective.id,
      sessionId,
      result.sentence,
      JSON.stringify({ kind: 'session_end_reason', end_reason: result.reason, ...result.detail }),
    )
  } catch { /* activity_log absent in a minimal DB */ }
  console.warn(`[session-end-reason] obj ${objective.id} session ${sessionId}: ${result.reason} — ${result.sentence}`)
  return true
}

/** A session that finished cleanly: the card no longer shows the last early stop. */
export function clearLastEndReason(db: Database, objectiveId: number): void {
  try {
    db.prepare(
      `UPDATE objectives SET last_end_reason = NULL, last_end_sentence = NULL, last_end_session_id = NULL, last_end_at = NULL
        WHERE id = ? AND last_end_reason IS NOT NULL`,
    ).run(objectiveId)
  } catch { /* columns absent */ }
}

export function getSessionEndReason(db: Database, sessionId: string): StoredEndReason | null {
  try {
    return parseRow(db.prepare('SELECT * FROM session_end_reasons WHERE session_id = ?').get(sessionId) as Record<string, unknown> | undefined)
  } catch {
    return null
  }
}

/** Every early stop this card has had, oldest first. */
export function listSessionEndReasons(db: Database, objectiveId: number): StoredEndReason[] {
  try {
    return (db
      .prepare('SELECT * FROM session_end_reasons WHERE objective_id = ? ORDER BY created_at, rowid')
      .all(objectiveId) as Record<string, unknown>[])
      .map(r => parseRow(r)!)
  } catch {
    return []
  }
}

/** What get_objective / get_progress return: the card's last early stop, or null. */
export function endReasonView(objective: Record<string, unknown>): { reason: string; sentence: string; session_id: string | null; at: string | null } | null {
  if (!objective.last_end_reason) return null
  return {
    reason: String(objective.last_end_reason),
    sentence: String(objective.last_end_sentence ?? ''),
    session_id: objective.last_end_session_id ? String(objective.last_end_session_id) : null,
    at: objective.last_end_at ? String(objective.last_end_at) : null,
  }
}

/**
 * The "## Why the last run stopped" block for the next run's prompt (Rework,
 * follow-up, auto-retry). Server data only: the stored sentence plus the card's
 * last few progress snapshots (the worker's own step labels and notes). Empty
 * string when the last run did not stop early, so every other prompt is
 * byte-identical.
 */
export function buildPreviousRunBlock(
  db: Database,
  objective: { id: number; last_end_reason?: string | null; last_end_sentence?: string | null; last_end_session_id?: string | null },
  progressLimit = 3,
): string {
  if (!objective.last_end_reason || !objective.last_end_sentence) return ''
  const lines = [
    '## Why the last run stopped',
    '',
    `The previous run of this card${objective.last_end_session_id ? ` (session ${objective.last_end_session_id})` : ''} did not finish. ${objective.last_end_sentence}`,
    `End reason: \`${objective.last_end_reason}\`.`,
  ]
  const hint: Record<string, string> = {
    oom: 'Avoid repeating the step that used the memory: run big builds or test suites in smaller pieces (one package or file at a time, fewer workers) and do not load huge files whole.',
    time_limit: 'Pick up where it stopped and keep the remaining work small; commit as you go.',
    budget: 'Pick up where it stopped and keep the remaining work small; commit as you go.',
    usage_limit: 'The account limit was not your fault; continue the work from where it stopped.',
    crash: 'Check what state it left (git status, git log) before redoing anything.',
    startup_failure: 'The session never ran; start the work from the beginning.',
    no_output: 'Nothing was done last time; start the work from the beginning.',
  }
  if (hint[objective.last_end_reason]) lines.push(hint[objective.last_end_reason])
  try {
    const rows = db
      .prepare('SELECT step, total_steps, label, note, created_at FROM objective_progress WHERE objective_id = ? ORDER BY id DESC LIMIT ?')
      .all(objective.id, progressLimit) as { step: number | null; total_steps: number | null; label: string | null; note: string | null; created_at: string }[]
    if (rows.length) {
      lines.push('', 'Its last progress notes (newest first):')
      for (const r of rows) {
        const step = r.step != null ? `step ${r.step}${r.total_steps ? `/${r.total_steps}` : ''}: ` : ''
        const text = `${step}${r.label ?? ''}${r.note ? ` — ${r.note}` : ''}`.replace(/\s+/g, ' ').trim().slice(0, 300)
        lines.push(`- ${r.created_at} ${text}`)
      }
    }
  } catch { /* no progress table */ }
  lines.push('', 'The earlier run\'s full log stays readable on the card (session viewer → Run picker) and over the agent API by session id.')
  return lines.join('\n') + '\n'
}
