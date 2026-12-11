/**
 * obj 902617 — `request_secret` in a bot chat: the bot asks, the person types
 * the value into a masked form in the chat, and the value goes from the browser
 * straight into the encrypted secrets store. The bot only ever learns
 * "saved as NAME" and how to use it.
 *
 *   - `request_secret {name, label, description, kind: token|login, fields?}`
 *     (chat tool, every bot, every turn with a person and a workspace) files ONE row in
 *     `agent_chat_secret_requests` for this person + bot + lane and returns
 *     its id; the tool line in the chat renders the form (`meta.secret_request_id`).
 *   - `saveChatSecretRequest` (route, the person's own signed-in browser) writes
 *     each field with `setSecret` at the chat's workspace scope and marks the
 *     row saved with a masked tail. Re-saving a saved row = Replace.
 *   - `removeChatSecretRequest` deletes what the row saved (Delete).
 *   - `redactChatPaste` is the server backstop for a key pasted into the chat
 *     as a message: the value is cut out BEFORE the message is stored or seen
 *     by the model, and a form is offered to save it properly instead.
 *
 * SECURITY CONTRACT: nothing here returns, logs or stores a value outside the
 * store. The row has no value column; the tail is `••••` + the last 4 chars of
 * a 16+ char token, never more.
 */
import type Database from 'better-sqlite3'
import {
  maskedTail,
  normalizeSecretEntry,
  secretEntryStoreName,
  secretEntryStoreNames,
  SECRET_ENTRY_VALUE_MAX,
  SECRET_ENTRY_NAME_RE,
  type ChatSecretRequestStatus,
  type ChatSecretRequestView,
  type SecretEntryField,
  type SecretEntryKind,
  type SecretRequestScope,
} from '@operationkit/shared'
import { getDb } from '../../db/index.js'
import { readFlag } from '../../lib/settings.js'
import { detectPastedSecrets } from '../chat-secret-capture.js'
import { PATTERN_RULES } from '../secret-redaction.js'
import { deleteSecret, getSecret, scopeLabel, setSecret, type SecretScope } from '../secrets-store.js'
import { laneThreadId, type ChatLane } from './threads.js'
import { ToolUseError, type ToolContext, type ToolOutcome, type ToolSpec } from './tool-types.js'

export const REQUEST_SECRET_FNS: ReadonlySet<string> = new Set(['request_secret'])
/** Kill switch: '0' = the tool is not offered and paste redaction still runs. */
export const CHAT_SECRET_REQUESTS_FLAG = 'chat_secret_requests_enabled'
/** Open forms one lane may hold at once (a bot looping on request_secret cannot flood the chat). */
export const MAX_PENDING_PER_LANE = 5

export interface ChatSecretRequestRow {
  id: number
  user_id: number
  agent_slug: string
  thread_id: number | null
  workspace: string
  name: string
  label: string
  description: string
  kind: SecretEntryKind
  fields_json: string
  origin: 'bot' | 'pasted'
  status: ChatSecretRequestStatus
  tail: string | null
  saved_scope: string | null
  saved_names: string | null
  created_at: string
  resolved_at: string | null
}

export function chatSecretRequestsEnabled(db: Database.Database = getDb()): boolean {
  return readFlag(db, CHAT_SECRET_REQUESTS_FLAG, true)
}

function fieldsOf(row: ChatSecretRequestRow): SecretEntryField[] {
  try {
    const v = JSON.parse(row.fields_json)
    return Array.isArray(v) ? (v as SecretEntryField[]) : []
  } catch {
    return []
  }
}

/** The store bucket a chat request writes to. Never `global` unless the person picked it (admin only, checked by the route). */
export function chatStoreScope(scope: SecretRequestScope, workspace: string, userId: number): SecretScope {
  if (scope === 'global') return { scopeType: 'global' }
  if (scope === 'workspace_user') return { scopeType: 'workspace_user', workspace, userId }
  return { scopeType: 'workspace', workspace }
}

export function getChatSecretRequest(id: number, db: Database.Database = getDb()): ChatSecretRequestRow | undefined {
  return db.prepare('SELECT * FROM agent_chat_secret_requests WHERE id = ?').get(id) as ChatSecretRequestRow | undefined
}

export function toChatSecretRequestView(row: ChatSecretRequestRow): ChatSecretRequestView {
  const fields = fieldsOf(row)
  const storeNames = secretEntryStoreNames({ name: row.name, kind: row.kind, fields })
  const scope = chatStoreScope('workspace', row.workspace, row.user_id)
  return {
    id: row.id,
    agent_slug: row.agent_slug,
    workspace: row.workspace,
    name: row.name,
    label: row.label,
    description: row.description,
    kind: row.kind,
    fields,
    status: row.status,
    store_names: storeNames,
    existing: row.workspace ? storeNames.filter(n => !!getSecret(scope, n)) : [],
    tail: row.tail,
    saved_scope: row.saved_scope,
    origin: row.origin,
    created_at: row.created_at,
    resolved_at: row.resolved_at,
  }
}

export interface CreateInput {
  userId: number
  slug: string
  lane: ChatLane
  workspace: string
  raw: Record<string, unknown>
  origin?: 'bot' | 'pasted'
}

export function createChatSecretRequest(input: CreateInput, db: Database.Database = getDb()): ChatSecretRequestRow | { error: string } {
  if (!input.workspace) return { error: 'This chat has no workspace, so there is nowhere to save a secret.' }
  const entry = normalizeSecretEntry(input.raw)
  if ('error' in entry) return entry
  const threadId = laneThreadId(input.lane)
  const open = db
    .prepare(`SELECT COUNT(*) AS n FROM agent_chat_secret_requests WHERE user_id = ? AND agent_slug = ? AND thread_id IS ? AND status = 'pending'`)
    .get(input.userId, input.slug, threadId) as { n: number }
  if (open.n >= MAX_PENDING_PER_LANE) return { error: `This chat already has ${open.n} open secret forms. Wait for the person to fill or cancel one.` }
  // The same name still waiting in this lane: hand back that form, do not stack a second.
  const same = db
    .prepare(`SELECT * FROM agent_chat_secret_requests WHERE user_id = ? AND agent_slug = ? AND thread_id IS ? AND status = 'pending' AND name = ? AND kind = ? ORDER BY id DESC LIMIT 1`)
    .get(input.userId, input.slug, threadId, entry.name, entry.kind) as ChatSecretRequestRow | undefined
  if (same) return same
  const info = db
    .prepare(
      `INSERT INTO agent_chat_secret_requests (user_id, agent_slug, thread_id, workspace, name, label, description, kind, fields_json, origin)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(input.userId, input.slug, threadId, input.workspace, entry.name, entry.label, entry.description, entry.kind, JSON.stringify(entry.fields), input.origin ?? 'bot')
  return getChatSecretRequest(Number(info.lastInsertRowid), db)!
}

export type SaveResult =
  | { ok: true; row: ChatSecretRequestRow; saved: string[]; replaced: string[]; scope: string }
  | { ok: false; status: number; error: string }

/**
 * Write the person's values into the store. `values` is keyed by field key
 * ('' for a token). Every string is dropped after `setSecret`; the result
 * carries names only.
 */
export function saveChatSecretRequest(
  row: ChatSecretRequestRow,
  input: { values: Record<string, unknown>; scope: SecretRequestScope; actorUserId: number; name?: string },
  db: Database.Database = getDb(),
): SaveResult {
  if (row.status === 'cancelled' || row.status === 'removed') return { ok: false, status: 409, error: 'This form was closed. Ask the agent for a new one.' }
  // A form the SERVER offered after a paste may be renamed by the person; a bot's ask keeps the bot's name.
  let name = row.name
  if (input.name !== undefined && input.name !== row.name) {
    if (row.origin !== 'pasted') return { ok: false, status: 400, error: 'The name of this secret is set by the agent that asked for it.' }
    if (typeof input.name !== 'string' || !SECRET_ENTRY_NAME_RE.test(input.name)) return { ok: false, status: 400, error: 'name must be UPPER_SNAKE_CASE (e.g. APIFY_API_TOKEN)' }
    name = input.name
  }
  const fields = fieldsOf(row)
  const writes: Array<{ storeName: string; value: string }> = []
  for (const f of fields) {
    const raw = input.values[f.key]
    const value = typeof raw === 'string' ? raw.trim() : ''
    if (!value) {
      if (f.optional) continue
      return { ok: false, status: 400, error: `${f.label} is required` }
    }
    if (value.length > SECRET_ENTRY_VALUE_MAX) return { ok: false, status: 413, error: `${f.label} is too large to be a credential` }
    writes.push({ storeName: secretEntryStoreName(name, row.kind, f.key), value })
  }
  if (writes.length === 0) return { ok: false, status: 400, error: 'Nothing to save' }
  const scope = chatStoreScope(input.scope, row.workspace, input.actorUserId)
  const replaced = writes.filter(w => !!getSecret(scope, w.storeName)).map(w => w.storeName)
  const via = `chat with ${row.agent_slug} (secret form #${row.id})`
  try {
    db.transaction(() => {
      for (const w of writes) setSecret({ scope, key: w.storeName, value: w.value, actorUserId: input.actorUserId, via, source: 'chat' })
    })()
  } catch (err) {
    console.error('[chat-secret-requests] store write failed', err instanceof Error ? err.name : 'unknown')
    return { ok: false, status: 500, error: 'Could not save the secret' }
  }
  const tail = row.kind === 'token' ? maskedTail(writes[0].value) : null
  const saved = writes.map(w => w.storeName)
  const label = scopeLabel(scope)
  db.prepare(
    `UPDATE agent_chat_secret_requests SET status = 'saved', name = ?, tail = ?, saved_scope = ?, saved_names = ?, resolved_at = datetime('now') WHERE id = ?`,
  ).run(name, tail, label, JSON.stringify(saved), row.id)
  return { ok: true, row: getChatSecretRequest(row.id, db)!, saved, replaced, scope: label }
}

export function cancelChatSecretRequest(row: ChatSecretRequestRow, db: Database.Database = getDb()): ChatSecretRequestRow {
  if (row.status === 'pending') {
    db.prepare(`UPDATE agent_chat_secret_requests SET status = 'cancelled', resolved_at = datetime('now') WHERE id = ?`).run(row.id)
  }
  return getChatSecretRequest(row.id, db)!
}

/** Parse the `saved_scope` label back into a store scope (only the labels this module writes). */
export function scopeFromLabel(label: string | null, userId: number): SecretScope | null {
  if (!label) return null
  if (label === 'global') return { scopeType: 'global' }
  const ws = /^workspace:(.+)$/.exec(label)
  if (ws) return { scopeType: 'workspace', workspace: ws[1] }
  const wu = /^workspace_user:(.+)\/(\d+)$/.exec(label)
  if (wu && Number(wu[2]) === userId) return { scopeType: 'workspace_user', workspace: wu[1], userId }
  return null
}

/** Delete what this form saved. The person's own browser only (route). */
export function removeChatSecretRequest(
  row: ChatSecretRequestRow,
  actorUserId: number,
  db: Database.Database = getDb(),
): { ok: true; removed: string[]; row: ChatSecretRequestRow } | { ok: false; status: number; error: string } {
  if (row.status !== 'saved') return { ok: false, status: 409, error: 'Nothing was saved from this form' }
  const scope = scopeFromLabel(row.saved_scope, row.user_id)
  if (!scope) return { ok: false, status: 409, error: 'Delete this secret in Settings → Secrets' }
  let names: string[] = []
  try {
    const v = JSON.parse(row.saved_names ?? '[]')
    names = Array.isArray(v) ? v.filter((n): n is string => typeof n === 'string') : []
  } catch { /* none */ }
  const removed = names.filter(n => deleteSecret(scope, n, actorUserId, 'chat'))
  db.prepare(`UPDATE agent_chat_secret_requests SET status = 'removed', tail = NULL, resolved_at = datetime('now') WHERE id = ?`).run(row.id)
  return { ok: true, removed, row: getChatSecretRequest(row.id, db)! }
}

/** The line the bot reads after a save (names only; never the tail). */
export function savedLineFor(saved: string[], scope: string): string {
  const refs = saved.map(n => `$${n}`).join(', ')
  return (
    `Saved ${saved.join(', ')} to the secrets store (${scope}). The value is not in this chat. ` +
    `Use it by name: ${refs} in a card session's environment, or {{secret:${saved[0]}}} through the secrets tool when this bot has access to it. Never ask for it again.`
  )
}

// ── the chat tool ──

const SPEC: ToolSpec = {
  type: 'function',
  function: {
    name: 'request_secret',
    description:
      'Ask the person for an API token, key, password or login through a SECURE masked form in this chat. ' +
      'Use it every time you need a credential: never ask the person to paste one as a message, and never repeat a value back. ' +
      'The value goes from their browser straight into the encrypted secrets store for this workspace; you only get back "saved as NAME". ' +
      'kind "token" shows one masked field saved as NAME. kind "login" shows a small form (site URL, username or email, password, optional TOTP seed and notes, or your own fields); each field is saved as NAME_<FIELD> (e.g. NAME_USERNAME, NAME_PASSWORD). ' +
      'If NAME already holds a value the form offers Replace. After you call it, tell the person the form is below and wait: you will see a "Saved NAME" line once they save it.',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'UPPER_SNAKE store name, e.g. APIFY_API_TOKEN or ACME_PORTAL_LOGIN.' },
        label: { type: 'string', description: 'Short heading on the form, e.g. "Apify API token".' },
        description: { type: 'string', description: 'One or two sentences: what it is for and where the person finds it.' },
        kind: { type: 'string', enum: ['token', 'login'], description: 'token = one masked field (default). login = a small login form.' },
        fields: {
          type: 'array',
          description: 'login only, optional: the fields to ask for. Default: URL, username/email, password, TOTP seed, notes.',
          items: {
            type: 'object',
            properties: {
              key: { type: 'string', description: 'UPPER_SNAKE suffix, e.g. USERNAME.' },
              label: { type: 'string' },
              sensitive: { type: 'boolean', description: 'Masked with a show/hide eye.' },
              optional: { type: 'boolean' },
            },
            required: ['label'],
            additionalProperties: false,
          },
        },
      },
      required: ['name', 'description'],
      additionalProperties: false,
    },
  },
}

/**
 * Offered in every turn that acts for a person in a workspace: a chat turn, a
 * follow-up, a card wake and a bot-to-bot wake get the same tools (obj 902483).
 * The form always lands in THAT person's chat lane with this bot, where only
 * they can fill it.
 */
export function requestSecretToolSpecs(ctx: ToolContext): ToolSpec[] {
  if (!ctx.workspace) return []
  if (!chatSecretRequestsEnabled()) return []
  return [{ ...SPEC, function: { ...SPEC.function } }]
}

export async function runRequestSecretTool(ctx: ToolContext, fnName: string, args: Record<string, unknown>): Promise<ToolOutcome> {
  if (!REQUEST_SECRET_FNS.has(fnName)) throw new ToolUseError(`Unknown tool "${fnName}".`)
  if (!chatSecretRequestsEnabled()) throw new ToolUseError('Secret forms are switched off on this install.')
  // The value never comes through a tool call: a model that tries to pass one is refused.
  if ('value' in args || 'values' in args) throw new ToolUseError('request_secret never takes a value. The person types it into the form.')
  const row = createChatSecretRequest({ userId: ctx.userId, slug: ctx.agent.slug, lane: ctx.lane ?? { kind: 'main' }, workspace: ctx.workspace, raw: args })
  if ('error' in row) throw new ToolUseError(row.error)
  const view = toChatSecretRequestView(row)
  return {
    result: {
      requested: true,
      request_id: row.id,
      name: row.name,
      kind: row.kind,
      store_names: view.store_names,
      already_saved: view.existing,
      workspace: row.workspace,
      next:
        'A masked form is now shown to the person in this chat. Tell them it is there and wait; do not ask them to paste the value. ' +
        'When they save it you will see a "Saved …" line; then use it by name ($NAME in a card session, {{secret:NAME}} through the secrets tool).',
    },
    summary: view.existing.length ? `Asked for ${row.label} (replaces the saved ${row.name})` : `Asked for ${row.label} through a secure form`,
    secret_request_id: row.id,
  }
}

// ── pasted keys: the server backstop ──

const ENTROPY_TOKEN = /(?<![\w[/.:@-])([A-Za-z0-9][A-Za-z0-9_+=-]{31,})(?![\w/.@-])/g

function shannonBits(s: string): number {
  const counts = new Map<string, number>()
  for (const ch of s) counts.set(ch, (counts.get(ch) ?? 0) + 1)
  let h = 0
  for (const n of counts.values()) {
    const p = n / s.length
    h -= p * Math.log2(p)
  }
  return h
}

/** A long, random-looking string with letters AND digits that is not a hex id, a UUID or a slug. */
export function looksHighEntropy(s: string): boolean {
  if (s.length < 32) return false
  if (!/\d/.test(s) || !/[A-Za-z]/.test(s)) return false
  if (/^[0-9a-f-]+$/i.test(s)) return false // git SHAs, hex ids, UUIDs
  if (/^[a-z0-9]+(?:[-_][a-z0-9]+)+$/.test(s)) return false // slugs, branch names
  if (/^cc-\d+-\d+$/.test(s)) return false
  return shannonBits(s) >= 3.8
}

/** Store names for the shapes the card chat's detector does not name by itself. */
const SHAPE_NAME: Record<string, string> = { AWS_ACCESS_KEY: 'AWS_ACCESS_KEY_ID', CC_API_KEY: 'CC_API_KEY', JWT: 'PASTED_JWT', PRIVATE_KEY: 'PASTED_PRIVATE_KEY' }

export interface PasteRedaction {
  text: string
  /** Suggested store names, one per value removed. Never a value. */
  names: string[]
}

/**
 * Cut every key-like value out of a chat message. Vendor shapes (sk-, ghp_,
 * xox*, AKIA, …) and `NAME=value` come from the card chat's detector; a long
 * high-entropy string is the fallback. Pure: nothing is stored.
 */
export function redactChatPaste(text: string, pendingNames: string[] = []): PasteRedaction {
  const { text: out1, found } = detectPastedSecrets(text, pendingNames.map(name => ({ name, reason: '', requested_at: '' })))
  const names = found.map(f => f.name)
  // Every other high-confidence shape (AWS keys, JWTs, private keys, cc_live_ keys): named by family.
  let out2 = out1
  for (const rule of PATTERN_RULES) {
    if (!rule.high || rule.replace) continue
    rule.re.lastIndex = 0
    out2 = out2.replace(rule.re, (m: string) => {
      if (m.startsWith('[REDACTED')) return m
      const name = SHAPE_NAME[rule.family] ?? `PASTED_${rule.family}`
      names.push(name)
      return `[REDACTED:${name}]`
    })
  }
  let fallbackUsed = 0
  const out = out2.replace(ENTROPY_TOKEN, (m: string) => {
    if (m.startsWith('REDACTED') || !looksHighEntropy(m)) return m
    const name = fallbackUsed === 0 ? 'PASTED_SECRET' : `PASTED_SECRET_${fallbackUsed + 1}`
    fallbackUsed += 1
    names.push(name)
    return `[REDACTED:${name}]`
  })
  return { text: out, names: [...new Set(names)] }
}

/** Open form names in a lane (a pasted value is named after the only one, if there is exactly one). */
export function pendingNamesInLane(userId: number, slug: string, lane: ChatLane, db: Database.Database = getDb()): string[] {
  const rows = db
    .prepare(`SELECT name FROM agent_chat_secret_requests WHERE user_id = ? AND agent_slug = ? AND thread_id IS ? AND status = 'pending' AND kind = 'token'`)
    .all(userId, slug, laneThreadId(lane)) as Array<{ name: string }>
  return rows.map(r => r.name)
}
