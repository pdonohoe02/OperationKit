/**
 * Answering a decision with an agent key (obj 902336).
 *
 * A decision is the person's signature. The browser path (`POST
 * /api/decisions/:id/decide` with the httpOnly cookie) is unchanged and is
 * still the only way a PERSON answers. This module is a SEPARATE, narrower
 * branch for an assistant (a Grok Bot, the Command Center MCP connector) that
 * the person has explicitly trusted to relay their answer. Every check below
 * must pass; `dry_run` runs them all and writes nothing.
 *
 *   1. a NAMED agent key — never the legacy per-user key, never a card's
 *      session token (a worker must never answer its own decision);
 *   2. the key holds `board:decide` (not in any default set, never granted by
 *      a migration — a person ticks it per key in Settings → Agent keys);
 *   3. the key's workspace list (when it has one) covers the decision;
 *   4. the key's PERSON could answer it in the browser: the card owner or an
 *      install admin; for a decision on a loop as a whole, the person who asked
 *      for the loop or an admin of its workspace (same rule as personError);
 *   5. the decision is open and not stale (same checks as the browser path);
 *   6. the choice is one of the decision's options, `deny`, or an own answer
 *      with text;
 *   7. `note_for_audit` (1-500 chars) quotes what the person said that
 *      authorises this answer.
 *   `reopen: true` is refused for a key: no key ever reopens a done card.
 *
 * The answer is recorded as `<username> via key <label>` — never as the plain
 * username — so the log, the memory ingest and the rule resolver can never
 * read it as the person typing in the browser.
 */
import type Database from 'better-sqlite3'
import { OWN_ANSWER_CHOICE, type DecisionView, type Objective } from '@operationkit/shared'
import type { AgentKeyPrincipal } from '../lib/agent-keys.js'
import { userOwnsObjective } from './objectives-helpers.js'
import { mayPersonCloseLoop } from './loops/lifecycle.js'
import { resolveChoice } from './decisions.js'
import { staleReasonForDecision } from './decision-queue.js'

export const DECIDE_SCOPE = 'board:decide' as const
export const NOTE_FOR_AUDIT_MAX = 500
/** obj 902596: optional audit pointer to where the person said it (never grants anything). */
export const SOURCE_REF_MAX = 300
/** obj 902596: the declared relaying bot's name (audit only). */
export const DECLARED_BOT_MAX = 64

export interface KeyAnswerLoop {
  id: number
  workspace: string
  state: string
  owner_bot: string
  title: string
  requested_by_user_id: number | null
}

export interface KeyAnswerInput {
  /** How the request authenticated (`AuthRequest.authVia`). */
  authVia: string | undefined
  /** True when the request also carried a card's X-CC-Session-Token. */
  hasSessionToken: boolean
  key: AgentKeyPrincipal | undefined
  user: { id: number; username: string; role: string } | undefined
  decision: DecisionView
  objective: Objective | undefined
  loop: KeyAnswerLoop | null
  body: Record<string, unknown>
}

export interface KeyAnswerRefusal {
  ok: false
  status: number
  code: string
  error: string
  extra?: Record<string, unknown>
}

export interface KeyAnswerPlan {
  ok: true
  dryRun: boolean
  choice: string
  note: string | null
  noteForAudit: string
  by: string
  key: AgentKeyPrincipal
  user: { id: number; username: string; role: string }
  workspace: string
  /** obj 902596: where the person said it, e.g. "Grok chat, 2:59pm ET". Audit metadata only. */
  sourceRef: string | null
  /** obj 902596: the bot that relayed it (body `owner_bot` / `bot`), else null = the key label. Audit only. */
  declaredBot: string | null
  /**
   * obj 902596: true when the key's person is an install admin (the owner). Only
   * then does the worker's follow-up carry the server's OWNER-DECISION stamp; a
   * card owner who is not an admin keeps the plain AGENT relay stamp.
   */
  ownerAnswer: boolean
}

const refuse = (status: number, code: string, error: string, extra?: Record<string, unknown>): KeyAnswerRefusal => ({ ok: false, status, code, error, ...(extra ? { extra } : {}) })

/** `<username> via key <label>`: who answered, as recorded on the decision. */
export function keyAnswerBy(username: string, label: string): string {
  return `${username} via key ${label}`.slice(0, 200)
}

/** The decision's workspace: its card's, else its loop's, else the stored one. */
function decisionWorkspace(d: DecisionView, objective: Objective | undefined, loop: KeyAnswerLoop | null): string {
  return objective?.workspace || loop?.workspace || d.workspace || ''
}

/** Rule 4: could the key's person answer this in the browser? (personError, minus the cookie). */
export function personCouldAnswer(db: Database.Database, user: { id: number; role: string }, objective: Objective | undefined, loop: KeyAnswerLoop | null): boolean {
  if (!objective && loop) return mayPersonCloseLoop(db, loop, user.id)
  if (user.role === 'admin') return true
  if (!objective) return false
  return userOwnsObjective(user.id, objective)
}

/**
 * Run every check. Returns the plan to apply, or the refusal to answer with.
 * Writes nothing (the stale sweep the browser path runs is the caller's job,
 * and only when this is not a dry run).
 */
export function planKeyAnswer(db: Database.Database, p: KeyAnswerInput): KeyAnswerPlan | KeyAnswerRefusal {
  const b = p.body
  // 1. a named agent key only
  if (p.hasSessionToken || p.authVia === 'session_token') {
    return refuse(403, 'session_token', 'A card session cannot answer a decision. Decisions belong to the person.')
  }
  if (p.authVia === 'legacy_api_key') {
    return refuse(403, 'legacy_key', 'The legacy full-access key cannot answer decisions. The person mints a named agent key with board:decide in Settings → You → Agent keys.')
  }
  if (!p.key || p.authVia !== 'agent_api_key' || !p.user) {
    return refuse(403, 'not_an_agent_key', 'Only a named agent key with board:decide can answer a decision outside the web app.')
  }
  // 2. the scope (the guard checks it first; this is the belt and braces)
  if (!p.key.scopes.includes(DECIDE_SCOPE)) {
    return refuse(403, 'missing_scope', `Agent key '${p.key.label}' is missing scope '${DECIDE_SCOPE}'`, { missing_scope: DECIDE_SCOPE, scopes: p.key.scopes })
  }
  const dryRun = b.dry_run === true
  // A key never reopens a card, whatever else is true.
  if (b.reopen === true) {
    return refuse(403, 'reopen_not_allowed', 'An agent key cannot reopen a card. "Reopen and apply" is the person\'s click in the web app.')
  }
  // 7. the quoted instruction (checked early: it is the cheapest to fix)
  const rawNote = typeof b.note_for_audit === 'string' ? b.note_for_audit.trim() : ''
  if (!rawNote) {
    return refuse(400, 'note_for_audit_required', 'note_for_audit is required: quote what the person said that authorises this answer (1-500 characters).')
  }
  if (rawNote.length > NOTE_FOR_AUDIT_MAX) {
    return refuse(400, 'note_for_audit_too_long', `note_for_audit is ${rawNote.length} characters; keep it to ${NOTE_FOR_AUDIT_MAX}.`)
  }
  // obj 902596: optional audit fields. They never grant anything.
  let sourceRef: string | null = null
  if (b.source_ref !== undefined && b.source_ref !== null) {
    if (typeof b.source_ref !== 'string') return refuse(400, 'source_ref_invalid', 'source_ref must be a string (where the person said it, up to 300 characters).')
    const t = b.source_ref.replace(/[\r\n]+/g, ' ').trim()
    if (t.length > SOURCE_REF_MAX) return refuse(400, 'source_ref_too_long', `source_ref is ${t.length} characters; keep it to ${SOURCE_REF_MAX}.`)
    sourceRef = t || null
  }
  const rawBot = b.owner_bot ?? b.bot
  let declaredBot: string | null = null
  if (rawBot !== undefined && rawBot !== null) {
    if (typeof rawBot !== 'string') return refuse(400, 'owner_bot_invalid', 'owner_bot must be your bot name (a string).')
    const t = rawBot.replace(/[\r\n]+/g, ' ').trim()
    if (t.length > DECLARED_BOT_MAX) return refuse(400, 'owner_bot_too_long', `owner_bot is ${t.length} characters; keep it to ${DECLARED_BOT_MAX}.`)
    declaredBot = t || null
  }
  // 3. the key's workspace list
  const workspace = decisionWorkspace(p.decision, p.objective, p.loop)
  if (p.key.workspaces && !p.key.workspaces.includes(workspace)) {
    return refuse(403, 'key_workspace', `Agent key '${p.key.label}' is not allowed in workspace '${workspace}'`, { workspace, allowed_workspaces: p.key.workspaces })
  }
  // 4. the person behind the key could answer it in the browser
  if (!personCouldAnswer(db, p.user, p.objective, p.loop)) {
    return refuse(403, 'person_cannot_answer', p.loop && !p.objective
      ? 'Only the person who asked for this loop or an admin of its workspace can answer a decision on it, and this key acts for someone else.'
      : 'Only the card owner or an admin can answer this decision, and this key acts for someone who is neither.')
  }
  // 5. open and not stale — the same answers the browser path gives
  if (p.decision.state === 'withdrawn') {
    return refuse(409, 'decision_withdrawn', 'This decision was withdrawn (a newer decision replaced it, or the card no longer needs it). Answer the latest one instead.')
  }
  if (p.decision.state !== 'open') {
    return refuse(409, 'decision_already_answered', `This decision was already answered${p.decision.decided_by ? ` by ${p.decision.decided_by}` : ''}. Nothing was changed.`)
  }
  const stale = staleReasonForDecision(db, p.decision)
  if (stale) {
    return refuse(409, 'decision_stale', `This decision is ${stale}, so nothing was sent and nothing changed.`, { reason: stale })
  }
  // 6. a valid choice
  const choice = resolveChoice(p.decision, b.choice)
  if (!choice) {
    const valid = p.decision.incomplete ? ['approve', 'deny', OWN_ANSWER_CHOICE] : [...p.decision.briefing.options.map(o => o.key), 'deny', OWN_ANSWER_CHOICE]
    return refuse(400, 'invalid_choice', `Pick one of: ${valid.join(', ')}`, { valid_choices: valid })
  }
  const note = typeof b.answer === 'string' && b.answer.trim()
    ? b.answer
    : typeof b.note === 'string' ? b.note : null
  if (choice === OWN_ANSWER_CHOICE && !note?.trim()) {
    return refuse(400, 'answer_required', 'An own answer needs the person\'s words in answer.')
  }
  return {
    ok: true,
    dryRun,
    choice,
    note,
    noteForAudit: rawNote,
    by: keyAnswerBy(p.user.username, p.key.label),
    key: p.key,
    user: p.user,
    workspace,
    sourceRef,
    declaredBot,
    ownerAnswer: p.user.role === 'admin',
  }
}

/** The one timeline line every key answer leaves (card activity / loop timeline). */
export function keyAnswerTimelineLine(label: string, noteForAudit: string, extra?: { bot?: string | null; sourceRef?: string | null }): string {
  const bot = extra?.bot && extra.bot !== label ? ` for ${extra.bot}` : ''
  const where = extra?.sourceRef ? ` (${extra.sourceRef})` : ''
  return `Answered by an assistant key, ${label}${bot}. Authorised by: "${noteForAudit}"${where}`
}
