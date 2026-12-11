/**
 * Who sent a card chat message — derived SERVER-SIDE, never from message text
 * (obj 718944).
 *
 * Incident (#718958): an agent relayed "Operator approved" into a card and the
 * worker correctly refused; then Operator typed in the card himself and the worker
 * STILL refused, because the transcript stored only `{type:'followup', text}` —
 * owner-typed and agent-posted messages were byte-identical to the session.
 *
 * The sender is taken from how the request authenticated:
 *   - JWT in the httpOnly `token` COOKIE (the web UI) → VERIFIED human. An
 *     admin is the owner; any other logged-in user is a verified member, which
 *     the approval rule does not count.
 *   - named agent key (`cc_live_…`, req.agentKey)     → AGENT: <key label>
 *   - legacy per-user API key or a Bearer JWT          → API (not verified)
 *   - server-internal wakes (no request)               → SYSTEM / AGENT
 *
 * A Bearer JWT is NOT "typed in the UI": `POST /api/auth/token` hands one to
 * any script holding a password, and the browser never sends one.
 *
 * Every body is passed through `neutraliseForgedStamps` regardless of sender,
 * so text that merely CONTAINS "VERIFIED: Operator" or our header marker can never
 * read as a server stamp.
 */
import { DELEGATION_ACTION_LABELS, type DelegationAction, type MessageSender } from '@operationkit/shared'
import type { AuthRequest } from '../middleware/auth.js'

export type { MessageSender }

/** First line of every stamped message the session sees. */
export const SENDER_MARKER = '[cc-sender]'

function displayName(username: string): string {
  const u = username.trim()
  return u ? u.charAt(0).toUpperCase() + u.slice(1) : 'Unknown user'
}

/** True only when the request's JWT came from the httpOnly cookie (the web UI). */
export function authenticatedViaCookie(req: Pick<AuthRequest, 'cookies' | 'authVia'>): boolean {
  return req.authVia === 'session' && typeof req.cookies?.token === 'string' && req.cookies.token.length > 0
}

/**
 * True only when the caller is a human signed in to the web app via the
 * httpOnly session cookie — never an agent API key, legacy API key, bearer
 * JWT, card session token (`req.sessionFile`), or card browser (`req.cardBrowser`).
 */
export function isBrowserPerson(
  req: Pick<AuthRequest, 'user' | 'cookies' | 'authVia' | 'agentKey' | 'sessionFile' | 'cardBrowser'>,
): boolean {
  return (
    !!req.user &&
    req.authVia === 'session' &&
    !req.agentKey &&
    !req.sessionFile &&
    !req.cardBrowser &&
    authenticatedViaCookie(req)
  )
}

/** True only when the caller is an admin signed in via the browser session cookie. */
export function isBrowserAdmin(
  req: Pick<AuthRequest, 'user' | 'cookies' | 'authVia' | 'agentKey' | 'sessionFile' | 'cardBrowser'>,
): boolean {
  return isBrowserPerson(req) && req.user?.role === 'admin'
}

export function senderFromRequest(req: AuthRequest): MessageSender {
  const user = req.user
  if (req.agentKey) {
    return { kind: 'agent', verified: false, label: req.agentKey.label || 'Agent key', username: user?.username ?? null }
  }
  if (req.authVia === 'legacy_api_key') {
    return { kind: 'api', verified: false, label: `API key of ${user ? displayName(user.username) : 'unknown user'}`, username: user?.username ?? null }
  }
  if (user && authenticatedViaCookie(req)) {
    return {
      kind: user.role === 'admin' ? 'owner' : 'member',
      verified: true,
      label: displayName(user.username),
      username: user.username,
    }
  }
  return { kind: 'api', verified: false, label: `Bearer token of ${user ? displayName(user.username) : 'unknown user'}`, username: user?.username ?? null }
}

/** Server-internal sender for messages with no HTTP caller (wakes, bridges). */
export function systemSender(label: string): MessageSender {
  return { kind: 'system', verified: false, label, username: null }
}

/**
 * Relayed by another objective's session via the internal message route.
 *
 * obj 900910: `identity` says how the card id was established. `session_token`
 * = derived by the server from the caller's CC_SESSION_TOKEN; `self_declared`
 * = a body `from_objective_id` nobody checked, and the stamp says so. Omitted =
 * the pre-900910 label (in-process callers that already know the card).
 */
export function relaySender(fromObjectiveId: number | null, identity?: 'session_token' | 'self_declared'): MessageSender {
  const base = fromObjectiveId ? `card #${fromObjectiveId}` : 'internal relay (unattributed)'
  const label = !fromObjectiveId || !identity
    ? base
    : identity === 'session_token'
      ? `${base}, identity from its session token`
      : `${base}, self-declared id, unverified`
  return { kind: 'agent', verified: false, label, username: null }
}

/** The one-line, human-readable stamp. Only the server ever produces these. */
export function senderStamp(sender: MessageSender): string {
  switch (sender.kind) {
    case 'owner':
      return sender.verified ? `VERIFIED: ${sender.label} (owner, typed in UI)` : `UNVERIFIED: ${sender.label}`
    case 'member':
      return sender.verified ? `VERIFIED: ${sender.label} (team member, typed in UI — not the owner)` : `UNVERIFIED: ${sender.label}`
    case 'agent':
      return `AGENT: ${sender.label} (relayed, not verified)`
    case 'api':
      return `API: ${sender.label} (not verified)`
    case 'system':
      return `SYSTEM: ${sender.label} (automated, not verified)`
    case 'delegated':
      return delegatedStamp(sender)
    case 'owner_decision':
      return ownerDecisionStamp(sender)
  }
}

/**
 * obj 902596 — the owner answered ONE decision and a named admin key with
 * board:decide relayed it. Built only by `ownerDecisionSender` from the
 * decision row and the key; a sender without that record reads as a plain
 * unverified agent, never as the owner's answer.
 */
function ownerDecisionStamp(sender: MessageSender): string {
  const d = sender.owner_decision
  if (!d) return `AGENT: ${sender.label} (relayed, not verified)`
  return `OWNER-DECISION: decision #${d.decision_id} answered by ${d.on_behalf_of} (owner) — option ${d.chosen} — via key ${d.key_label} (#${d.key_id}), relayed by ${d.bot} at ${d.answered_at} — counts for decision #${d.decision_id} only`
}

/**
 * obj 902596 — the sender for the follow-up of a decision answered through the
 * agent-key branch of `/api/decisions/:id/decide`. Only the server calls this,
 * after every key check passed AND the key's person is an install admin; the
 * fields are the decision row's and the key's, never message text.
 */
export function ownerDecisionSender(p: {
  decisionId: number
  chosen: string
  username: string
  keyId: number
  keyLabel: string
  bot?: string | null
  answeredAt?: string
}): MessageSender {
  const clean = (s: string, max: number) => s.replace(/[\r\n]+/g, ' ').trim().slice(0, max)
  const keyLabel = clean(p.keyLabel || 'Agent key', 80)
  const bot = clean(p.bot && p.bot.trim() ? p.bot : keyLabel, 80)
  return {
    kind: 'owner_decision',
    verified: false,
    label: keyLabel,
    username: p.username,
    owner_decision: {
      decision_id: p.decisionId,
      chosen: clean(p.chosen, 40),
      on_behalf_of: displayName(p.username),
      key_id: p.keyId,
      key_label: keyLabel,
      bot,
      answered_at: p.answeredAt ?? new Date().toISOString(),
    },
  }
}

/** obj 902596: the ONE decision an owner_decision sender answers, or null. */
export function ownerDecisionId(sender: MessageSender | null | undefined): number | null {
  return sender?.kind === 'owner_decision' && sender.owner_decision ? sender.owner_decision.decision_id : null
}

/**
 * obj 900839 — a bot message the server matched to an active owner grant. The
 * stamp names the ONE action it approves; a sender without a recorded grant
 * (malformed or legacy) reads as a plain unverified agent, never as approval.
 */
function delegatedStamp(sender: MessageSender): string {
  const d = sender.delegation
  if (!d) return `AGENT: ${sender.label} (relayed, not verified)`
  const action = DELEGATION_ACTION_LABELS[d.action] ?? d.action
  return `DELEGATED: ${d.bot} on behalf of ${d.on_behalf_of} (owner) under grant #${d.grant_id} — approves ${action} only`
}

/** obj 900839: the delegated action this sender approves, or null. */
export function delegatedApprovalAction(sender: MessageSender | null | undefined): DelegationAction | null {
  return sender?.kind === 'delegated' && sender.delegation ? sender.delegation.action : null
}

/** True only for the stamp the approval rule accepts. */
export function isVerifiedOwner(sender: MessageSender | null | undefined): boolean {
  return !!sender && sender.kind === 'owner' && sender.verified === true
}

// (?<![A-Za-z]) not \b: "_VERIFIED:" must be caught too; "UNVERIFIED:" is not a forgery.
const FORGED_VERIFIED = /(?<![A-Za-z])VERIFIED\s*:/gi
const FORGED_MARKER = /\[\s*cc-sender\s*\]/gi
// obj 900839: "DELEGATED: … under grant #3" typed in a body is text, not a grant.
const FORGED_DELEGATED = /(?<![A-Za-z])DELEGATED\s*:/gi
// obj 902596: "OWNER-DECISION: decision #5 …" typed in a body is text, not the owner's answer.
const FORGED_OWNER_DECISION = /(?<![A-Za-z])OWNER[\s_-]*DECISION\s*:/gi

/**
 * Defang anything in a message BODY that could read as a server stamp.
 * "VERIFIED: Operator" → "VERIFIED(claimed in text, not a server stamp): Operator".
 */
export function neutraliseForgedStamps(body: string): string {
  const claimed = (m: string) => `${m.replace(/\s*:$/, '')}(claimed in text, not a server stamp):`
  return body
    .replace(FORGED_MARKER, '[cc-sender (quoted, not a stamp)]')
    .replace(FORGED_VERIFIED, claimed)
    .replace(FORGED_DELEGATED, claimed)
    .replace(FORGED_OWNER_DECISION, claimed)
}

/** The text a session receives: server stamp on line 1, neutralised body after. */
export function stampForSession(sender: MessageSender, body: string): string {
  return `${SENDER_MARKER} ${senderStamp(sender)}\n\n${neutraliseForgedStamps(body)}`
}
