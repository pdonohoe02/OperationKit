/**
 * Duplicate guard for starting a loop (obj 902218, docs/design/LOOPS.md §5.1
 * `POST /api/loops`). Same two habits as the card filing guard (obj 901498):
 *
 *  1. **Same key = the same loop.** An `idempotency_key` is bound to the loop
 *     it started, per caller and workspace. A retry with the key gets that loop
 *     back (`reused: true`); the key reused for a different title is refused.
 *     The binding is a fingerprint in the loop's own `created` event (meta
 *     `idem`), so it needs no table and never expires.
 *  2. **Search first.** An open (or in-review) loop in the workspace whose
 *     title is near-identical (`titleSimilarity >= 0.8`, the card guard's own
 *     rule) comes back as a possible duplicate, and nothing is started until the
 *     caller passes `file_anyway: true`. Only loops the caller may see are
 *     compared, so the answer never tells anyone about a loop they cannot open.
 */
import crypto from 'node:crypto'
import type Database from 'better-sqlite3'
import { NEAR_DUPLICATE_THRESHOLD, titleSimilarity } from '../agent-chat/card-filing-guard.js'
import { normalizeTitle } from '../../lib/title-normalize.js'
import type { LoopRow } from '../../../../shared/loops.js'
import { LoopError } from './core.js'
import { loopVisibility, type LoopViewer } from './access.js'

type Db = Database.Database

const KEY_RE = /^[\x21-\x7e]{1,120}$/

/** The explicit key, or null when none was given; a malformed one is a 400. */
export function parseLoopIdempotencyKey(raw: unknown): string | null {
  if (raw === undefined || raw === null || raw === '') return null
  if (typeof raw !== 'string' || !KEY_RE.test(raw.trim())) {
    throw new LoopError('invalid_input', 'idempotency_key must be 1-120 letters, digits or symbols with no spaces')
  }
  return raw.trim()
}

/**
 * The stored fingerprint: who asked (person, key, and the bot it acts as) +
 * workspace + key. A hash, so the raw key is never stored.
 */
export function loopKeyFingerprint(who: { userId: number; keyId?: number | null; bot?: string | null }, workspace: string, key: string): string {
  const principal = `user:${idPart(who.userId)}|key:${keyPart(who.keyId)}|bot:${who.bot == null ? '-' : botPart(who.bot)}`
  return crypto.createHash('sha256').update(`${principal}\u0000${workspace}\u0000${key}`).digest('hex').slice(0, 40)
}

/**
 * The principal goes into the fingerprint as plain ids only (obj 902541): the
 * person and key are row ids taken off the signed-in caller, never the API key
 * or anything else the auth step read, and a bot is its slug. A value that is
 * not one of those is a programming error, not a different principal.
 */
function idPart(v: unknown): number {
  const n = Number(v)
  if (!Number.isSafeInteger(n) || n < 0) throw new Error(`loop fingerprint: invalid id ${JSON.stringify(v)}`)
  return n
}

/**
 * A named key is its row id (unchanged, so stored fingerprints still match). An
 * MCP OAuth connection carries the NEGATIVE grant id (obj 902610); it gets its
 * own `oauth-<grant>` form so it can neither crash the fingerprint nor collide
 * with a key row of the same number.
 */
function keyPart(v: number | null | undefined): string | number {
  if (v == null) return '-'
  const n = Number(v)
  if (Number.isSafeInteger(n) && n < 0) return `oauth-${idPart(-n)}`
  return idPart(v)
}

const BOT_SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/
function botPart(v: unknown): string {
  if (typeof v !== 'string' || !BOT_SLUG_RE.test(v)) throw new Error(`loop fingerprint: invalid bot slug ${JSON.stringify(v)}`)
  return v
}

/** The loop a fingerprint started, if any. */
export function findLoopByFingerprint(db: Db, workspace: string, fingerprint: string): LoopRow | null {
  const r = db.prepare(
    `SELECT l.* FROM loop_events e JOIN loops l ON l.id = e.loop_id
      WHERE e.kind = 'created' AND l.workspace = ? AND json_extract(e.meta, '$.idem') = ?
      ORDER BY e.id LIMIT 1`,
  ).get(workspace, fingerprint) as LoopRow | undefined
  return r ?? null
}

/** Same title after the board's own normalisation (case, punctuation, "(copy)"). */
export function sameLoopTitle(a: string, b: string): boolean {
  return normalizeTitle(a) === normalizeTitle(b)
}

export interface PossibleDuplicateLoop {
  id: number
  title: string
  state: LoopRow['state']
  owner_bot: string
  similarity: number
}

/** The open/in-review loop the viewer can see in `workspace` whose title is closest, when near-identical. */
export function findPossibleDuplicateLoop(db: Db, v: LoopViewer, workspace: string, title: string): PossibleDuplicateLoop | null {
  if (!normalizeTitle(title)) return null
  const vis = loopVisibility(v, workspace)
  if (!vis) return null
  const rows = db.prepare(
    `SELECT l.id, l.title, l.state, l.owner_bot FROM loops l
      WHERE ${vis.sql} AND l.state IN ('open', 'review') ORDER BY l.id DESC LIMIT 2000`,
  ).all(...vis.params) as Array<Omit<PossibleDuplicateLoop, 'similarity'>>
  let best: PossibleDuplicateLoop | null = null
  for (const r of rows) {
    const similarity = titleSimilarity(title, r.title)
    if (similarity < NEAR_DUPLICATE_THRESHOLD) continue
    if (best && best.similarity >= similarity) continue
    best = { ...r, similarity }
  }
  return best
}
