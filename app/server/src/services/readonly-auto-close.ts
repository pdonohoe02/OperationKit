/**
 * Auto-close clean read-only loop cards (obj 902832, L-27 C3 option A).
 *
 * A top-level card (no parent, not a routine run) used to wait in `review` for
 * a person whatever it did, so read-only audits, diagnostics and independent
 * reviews with no pull request piled up. Now such a card moves to `done` by
 * itself when ALL of this is true, each read from server data:
 *
 *   - the switch is on (`settings.loops_auto_close_readonly_cards`, default ON;
 *     `'0'` turns it off) and loops are on;
 *   - it is linked to a loop that is open or waiting for review;
 *   - it has no pull request: not filed to open one, no PR number or URL, no
 *     `objective_prs` row;
 *   - no failed or blocked review, no blocker, no pending secret, no open
 *     decision, not a delegator, and the job did not end by asking;
 *   - EVERY session the card ran is provably read-only
 *     (`lib/readonly-transcript.ts`: no outside write, send, spend or secret
 *     use). A transcript that is missing or cannot be read = cannot tell;
 *   - its result is on hand to post on the loop: a session summary or an
 *     ARTIFACT.md.
 *
 * Anything else, including "cannot tell", keeps the old behaviour: the card
 * goes to `review`. The summary and the artifact link are posted on the loop
 * timeline (`card_result`), so the loop holds the result the card produced.
 *
 * This file decides and records; the caller writes the status.
 */
import type Database from 'better-sqlite3'
import type { Objective } from '@operationkit/shared'
import { readSettingTrimmed } from '../lib/settings.js'
import { mustRouteToHumanReview } from '../lib/human-tracked.js'
import { classifyTranscriptReadOnly } from '../lib/readonly-transcript.js'
import { publicCardUrl } from '../lib/public-url.js'
import { loopsEnabled } from './loops/core.js'
import { appendLoopEvent } from './loops/events.js'
import { logObjectiveAudit } from './objective-audit.js'

type Db = Database.Database

export const READONLY_AUTO_CLOSE_SETTING = 'loops_auto_close_readonly_cards'
/** A card with more sessions than this is not read through: cannot tell. */
export const MAX_SESSIONS_CHECKED = 20
const SUMMARY_MAX = 1800

/** ON unless the row says '0' (no row = on). Needs loops on: the result is posted on a loop. */
export function readOnlyAutoCloseEnabled(db: Db): boolean {
  if (!loopsEnabled(db)) return false
  return readSettingTrimmed(db, READONLY_AUTO_CLOSE_SETTING) !== '0'
}

export interface ReadOnlyAutoCloseDeps {
  /** The transcript lines of one session, or null when it cannot be read. */
  readTranscript: (sessionId: string) => string[] | null
  /** Does the card have an ARTIFACT.md with content? */
  hasArtifact: (objectiveId: number) => boolean
}

export type ReadOnlyAutoCloseDecision =
  | { close: true; loopId: number; summary: string | null; hasArtifact: boolean; sessions: number }
  | { close: false; reason: string }

type CardRow = Pick<Objective, 'id' | 'parent_id' | 'routine_id' | 'type' | 'title' | 'workspace' | 'session_id'> & {
  create_pr?: unknown
  pr_number?: number | null
  pr_url?: string | null
  ai_review_verdict?: string | null
  has_blockers?: unknown
  needs_secret?: unknown
  delegate_mode?: unknown
  is_strategy?: unknown
  job_disposition?: string | null
  last_session_summary?: string | null
  deleted_at?: string | null
  project?: string | null
}

const no = (reason: string): ReadOnlyAutoCloseDecision => ({ close: false, reason })

function truthy(v: unknown): boolean {
  return v === true || (typeof v === 'number' && v > 0) || v === '1'
}

function hasPendingSecret(v: unknown): boolean {
  if (v == null || v === '') return false
  if (Array.isArray(v)) return v.length > 0
  if (typeof v !== 'string') return true
  try {
    const parsed = JSON.parse(v) as unknown
    return Array.isArray(parsed) ? parsed.length > 0 : parsed != null
  } catch {
    return true
  }
}

/** Every session id the card ran, oldest first (session_starts + the current pointer). */
export function cardSessionIds(db: Db, card: Pick<CardRow, 'id' | 'session_id'>): string[] {
  const ids: string[] = []
  try {
    for (const r of db.prepare(
      "SELECT DISTINCT session_id FROM session_starts WHERE objective_id = ? AND session_id IS NOT NULL AND session_id != '' ORDER BY id",
    ).all(card.id) as Array<{ session_id: string }>) ids.push(r.session_id)
  } catch {
    /* no session_starts table: only the current session is known */
  }
  if (card.session_id && !ids.includes(card.session_id)) ids.push(card.session_id)
  return ids
}

/** Is every one of these sessions provably read-only? "Cannot tell" is a no, with the reason. */
export function sessionsReadOnly(sessions: string[], deps: Pick<ReadOnlyAutoCloseDeps, 'readTranscript'>): { readOnly: true } | { readOnly: false; reason: string } {
  if (sessions.length === 0) return { readOnly: false, reason: 'no session on record' }
  if (sessions.length > MAX_SESSIONS_CHECKED) return { readOnly: false, reason: 'too many sessions to check' }
  for (const sid of sessions) {
    let lines: string[] | null = null
    try { lines = deps.readTranscript(sid) } catch { lines = null }
    if (!lines) return { readOnly: false, reason: 'cannot tell: a session transcript could not be read' }
    const verdict = classifyTranscriptReadOnly(lines)
    if (!verdict.readOnly) return { readOnly: false, reason: `cannot prove read-only: ${verdict.reasons[0] ?? 'unknown'}` }
  }
  return { readOnly: true }
}

/**
 * Did this card ship nothing outside itself? No pull request on record and every
 * session it ran provably read-only. Used by "Completed (FYI)" (a loop is FYI only
 * when none of its cards shipped a change). A card with no session at all (never
 * started) shipped nothing; a session that cannot be read is "cannot tell" = false.
 */
export function cardShippedNothing(db: Db, cardId: number, deps: Pick<ReadOnlyAutoCloseDeps, 'readTranscript'>): boolean {
  const card = db.prepare('SELECT id, session_id, create_pr, pr_number, pr_url FROM objectives WHERE id = ?').get(cardId) as
    | { id: number; session_id: string | null; create_pr: number | null; pr_number: number | null; pr_url: string | null }
    | undefined
  if (!card) return false
  if (card.pr_number != null || (typeof card.pr_url === 'string' && card.pr_url.trim() !== '')) return false
  if (db.prepare('SELECT 1 FROM objective_prs WHERE objective_id = ? LIMIT 1').get(cardId)) return false
  const sessions = cardSessionIds(db, card)
  if (sessions.length === 0) return true
  return sessionsReadOnly(sessions, deps).readOnly
}

/**
 * May this card close itself? `finalText` is the worker's own closing message
 * from the session that just ended (the summary pipeline may not have run yet).
 */
export function decideReadOnlyAutoClose(
  db: Db,
  card: CardRow,
  deps: ReadOnlyAutoCloseDeps,
  opts: { finalText?: string | null } = {},
): ReadOnlyAutoCloseDecision {
  if (!readOnlyAutoCloseEnabled(db)) return no('switched off')
  if (card.deleted_at) return no('card deleted')
  if (!mustRouteToHumanReview(card)) return no('not a top-level card')
  if (truthy(card.delegate_mode) || truthy(card.is_strategy)) return no('delegator or strategy card')
  if (truthy(card.create_pr) || card.pr_number != null || (typeof card.pr_url === 'string' && card.pr_url.trim() !== '')) {
    return no('has a pull request')
  }
  if (db.prepare('SELECT 1 FROM objective_prs WHERE objective_id = ? LIMIT 1').get(card.id)) return no('has a pull request')
  if (card.ai_review_verdict === 'fail' || card.ai_review_verdict === 'blocked') return no(`review ${card.ai_review_verdict}`)
  if (truthy(card.has_blockers)) return no('has a blocker')
  if (hasPendingSecret(card.needs_secret)) return no('waiting for a secret')
  if (card.job_disposition === 'needs_review') return no('ended by asking')
  if (db.prepare("SELECT 1 FROM decisions WHERE objective_id = ? AND state = 'open' LIMIT 1").get(card.id)) return no('open decision')

  const link = db.prepare(
    `SELECT l.id AS id FROM loop_cards lc JOIN loops l ON l.id = lc.loop_id
      WHERE lc.objective_id = ? AND l.state IN ('open', 'review')`,
  ).get(card.id) as { id: number } | undefined
  if (!link) return no('not linked to an open loop')

  const sessions = cardSessionIds(db, card)
  const proof = sessionsReadOnly(sessions, deps)
  if (!proof.readOnly) return no(proof.reason)

  const summary = (card.last_session_summary?.trim() || opts.finalText?.trim() || '').slice(0, SUMMARY_MAX) || null
  let hasArtifact = false
  try { hasArtifact = deps.hasArtifact(card.id) } catch { hasArtifact = false }
  if (!summary && !hasArtifact) return no('no result to post on the loop')
  return { close: true, loopId: link.id, summary, hasArtifact, sessions: sessions.length }
}

/**
 * Record an auto-close the caller just wrote: the result on the loop timeline,
 * an audit row and a card line. Best-effort after the status write: a failure
 * here never undoes the close (the loop sweep still mirrors the status change).
 */
export function recordReadOnlyAutoClose(
  db: Db,
  card: CardRow,
  d: Extract<ReadOnlyAutoCloseDecision, { close: true }>,
  ctx: { fromStatus: string; pathway: string; audit?: boolean },
): void {
  const cardUrl = publicCardUrl(card.id, process.env, db)
  try {
    appendLoopEvent(db, {
      loopId: d.loopId,
      actor: { type: 'system', job: 'readonly-auto-close' },
      kind: 'card_result',
      body: d.summary ?? 'Finished. The result is in the card’s ARTIFACT.md.',
      objectiveId: card.id,
      meta: {
        auto_closed: true,
        read_only: true,
        card_url: cardUrl,
        artifact: d.hasArtifact ? 'ARTIFACT.md' : null,
        artifact_url: d.hasArtifact ? `${cardUrl}?artifact=ARTIFACT.md` : null,
      },
    })
  } catch (err) {
    console.warn(`[readonly-auto-close] could not post card #${card.id} on L-${d.loopId}:`, (err as Error)?.message ?? err)
  }
  if (ctx.audit !== false) logObjectiveAudit(db, {
    objectiveId: card.id,
    eventType: 'status_change',
    fromStatus: ctx.fromStatus,
    toStatus: 'done',
    actor: 'machine',
    pathway: ctx.pathway,
    sessionId: card.session_id ?? null,
    titleSnapshot: card.title,
    workspace: card.workspace,
    reason: `read-only card with no pull request, result posted on L-${d.loopId}`,
  })
  try {
    db.prepare(
      `INSERT INTO activity_log (project, workspace, objective_id, session_id, event_type, title, detail, metadata)
       VALUES (?, ?, ?, ?, 'milestone', 'Closed by itself: read-only, no pull request', ?, ?)`,
    ).run(
      card.project || 'unknown',
      card.workspace,
      card.id,
      card.session_id ?? null,
      `This card changed nothing outside itself and has no pull request, so it did not wait for a sign-off. Its result is on loop L-${d.loopId}.`,
      JSON.stringify({ kind: 'readonly_auto_closed', loop_id: d.loopId, sessions: d.sessions }),
    )
  } catch {
    /* the close and its audit row are written; the card line is best-effort */
  }
}
