/**
 * One "Connect Google" / "Add Google permission" prompt per card (obj 902591).
 *
 * Before this, a worker that hit a missing Google connection or scope told the
 * person in prose, and the next turn did it again, and again: Casey sent ~100
 * messages before anything happened. Now the broker records ONE request per
 * card when a Google tool is refused for a reason only the owner can fix, and
 * the card page shows ONE banner with ONE button. The worker is told the button
 * is there and to stop.
 *
 * Kinds:
 *   connect         — no usable connection (not connected, client unknown,
 *                     unreadable token). Button: Connect Google.
 *   add_permission  — connected, but the grant lacks a scope a tool needs.
 *                     Button: Add Google permission (the same consent flow,
 *                     prompt=consent + include_granted_scopes).
 *   access          — the owner's own "Who can use it" rule, the delegated-card
 *                     rule, or a bot pack keeps Google off this card. No consent
 *                     fixes that; the banner points at Settings → Connectors.
 *
 * The row is a pointer, never a decision: every read re-checks the owner's
 * live connection and clears a request the grant now satisfies. No token is
 * stored, read or returned here. The table is created on first use (no boot
 * DDL), keyed by card, so a repeated refusal updates one row.
 */
import type Database from 'better-sqlite3'
import { getDb } from '../db/index.js'
import { getForUser as getGoogleSummary } from './user-google-connections.js'
import {
  GOOGLE_ABSENT_TEXT,
  isGoogleAbsentReason,
  scopeLabel,
  type GoogleAbsentReason,
} from '../lib/google-tool-catalog.js'

export type GoogleAccessKind = 'connect' | 'add_permission' | 'access'

export interface GoogleAccessRequest {
  objective_id: number
  owner_user_id: number | null
  kind: GoogleAccessKind
  reason: string
  missing_scopes: string[]
  tool: string | null
  created_at: string
  updated_at: string
}

/** What the card page renders. Null = nothing to show. */
export interface CardGoogleAccessView {
  kind: GoogleAccessKind
  reason: string
  /** One plain sentence: what is missing and what fixes it. */
  text: string
  /** Short names of the missing permissions ("Forms", "Drive"), for add_permission. */
  missing: string[]
  tool: string | null
  /** The viewer is the card owner, so the button acts for them. */
  viewer_is_owner: boolean
  owner_name: string | null
  /** The Google account the owner is connected as (none for connect). */
  account: string | null
}

const ensured = new WeakSet<Database.Database>()

function db(): Database.Database {
  const d = getDb()
  if (!ensured.has(d)) {
    d.exec(`CREATE TABLE IF NOT EXISTS card_google_access_requests (
      objective_id INTEGER PRIMARY KEY,
      owner_user_id INTEGER,
      kind TEXT NOT NULL,
      reason TEXT NOT NULL,
      missing_scopes TEXT NOT NULL DEFAULT '',
      tool TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    )`)
    ensured.add(d)
  }
  return d
}

/** Which kind of prompt an absent reason needs. */
export function kindForAbsentReason(reason: GoogleAbsentReason): GoogleAccessKind {
  return reason === 'access_rule' || reason === 'bot_scope' || reason === 'delegated_card' ? 'access' : 'connect'
}

/**
 * Record (or refresh) the card's one request. Never throws: a failure here must
 * not turn a clear tool refusal into an error.
 */
export function recordGoogleAccessRequest(input: {
  objectiveId: number
  ownerUserId: number | null
  kind: GoogleAccessKind
  reason: string
  missingScopes?: string[]
  tool?: string | null
}): void {
  try {
    // One row per card. Repeated "add permission" refusals widen the missing
    // list (deduped); any other kind replaces the request.
    const prev = getGoogleAccessRequest(input.objectiveId)
    const missing = new Set(input.missingScopes ?? [])
    if (prev && prev.kind === 'add_permission' && input.kind === 'add_permission') for (const m of prev.missing_scopes) missing.add(m)
    db()
      .prepare(
        `INSERT INTO card_google_access_requests (objective_id, owner_user_id, kind, reason, missing_scopes, tool)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(objective_id) DO UPDATE SET
           owner_user_id = excluded.owner_user_id, kind = excluded.kind, reason = excluded.reason,
           missing_scopes = excluded.missing_scopes, tool = excluded.tool, updated_at = datetime('now')`,
      )
      .run(
        input.objectiveId,
        input.ownerUserId,
        input.kind,
        input.reason.slice(0, 64),
        [...missing].join(' '),
        input.tool ? input.tool.slice(0, 64) : null,
      )
  } catch (err) {
    console.warn('[google-access] could not record a request:', (err as Error).message)
  }
}

export function getGoogleAccessRequest(objectiveId: number): GoogleAccessRequest | null {
  try {
    const row = db().prepare('SELECT * FROM card_google_access_requests WHERE objective_id = ?').get(objectiveId) as
      | (Omit<GoogleAccessRequest, 'missing_scopes'> & { missing_scopes: string })
      | undefined
    if (!row) return null
    return { ...row, missing_scopes: [...new Set(row.missing_scopes.split(/\s+/).filter(Boolean))] }
  } catch {
    return null
  }
}

export function clearGoogleAccessRequest(objectiveId: number): void {
  try {
    db().prepare('DELETE FROM card_google_access_requests WHERE objective_id = ?').run(objectiveId)
  } catch {
    /* nothing to clear */
  }
}

/**
 * True when the owner's live connection already fixes the request: a connect
 * request once a healthy connection exists, an add_permission request once
 * every missing scope is granted. `access` requests stay until the card's
 * session asks again (the rule lives in Settings, not in the grant).
 */
export function requestSatisfied(req: GoogleAccessRequest): boolean {
  if (req.kind === 'access' || req.owner_user_id == null) return false
  let summary
  try {
    summary = getGoogleSummary(req.owner_user_id)
  } catch {
    return false
  }
  if (!summary?.google_email || summary.last_error) return false
  if (req.kind === 'connect') return true
  const have = new Set((summary.scopes || '').split(/\s+/).filter(Boolean))
  return req.missing_scopes.every(s => have.has(s))
}

function textFor(req: GoogleAccessRequest, ownerName: string | null, account: string | null): string {
  const who = ownerName || 'The card owner'
  if (req.kind === 'add_permission') {
    const labels = [...new Set(req.missing_scopes.map(scopeLabel))]
    return `${who}'s Google account${account ? ` (${account})` : ''} has not given ${labels.join(' and ') || 'a needed'} permission yet. Click "Add Google permission" and approve it once at Google.`
  }
  if (isGoogleAbsentReason(req.reason)) {
    const t = GOOGLE_ABSENT_TEXT[req.reason]
    return `Google is not available to this card: ${t}`
  }
  return 'Google is not available to this card. Connect Google in Settings → Connectors → Google Workspace.'
}

/**
 * The banner for a card, or null. Clears a request the owner's live grant now
 * satisfies, so the banner goes away by itself after a reconnect.
 */
export function cardGoogleAccessView(objectiveId: number, viewerUserId: number | null): CardGoogleAccessView | null {
  const req = getGoogleAccessRequest(objectiveId)
  if (!req) return null
  if (requestSatisfied(req)) {
    clearGoogleAccessRequest(objectiveId)
    return null
  }
  let ownerName: string | null = null
  try {
    const u = getDb().prepare('SELECT username FROM users WHERE id = ?').get(req.owner_user_id) as { username?: string } | undefined
    ownerName = u?.username ?? null
  } catch {
    ownerName = null
  }
  let account: string | null = null
  try {
    account = req.owner_user_id != null ? getGoogleSummary(req.owner_user_id)?.google_email ?? null : null
  } catch {
    account = null
  }
  return {
    kind: req.kind,
    reason: req.reason,
    text: textFor(req, ownerName, account),
    missing: [...new Set(req.missing_scopes.map(scopeLabel))],
    tool: req.tool,
    viewer_is_owner: viewerUserId != null && viewerUserId === req.owner_user_id,
    owner_name: ownerName,
    account,
  }
}
