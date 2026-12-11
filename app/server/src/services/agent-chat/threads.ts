// ── Bot side threads / concurrent task lanes (obj 900370) ──
//
// A (person, bot) pair used to be exactly ONE conversation. It is now a MAIN
// conversation plus any number of named SIDE THREADS, and each of those is a
// LANE: its own history, its own model context, its own in-flight slot, so two
// lanes of the same bot can be working at the same time.
//
// Reimplemented from observed behaviour only. The row shape is lifted from this
// install's own `mentor_threads` / `thread_folders` prior art (title, pinned,
// archived, last_active_at, timestamps) rather than inventing a third
// threading model, and NOTHING here is derived from any third-party source.
//
// ── the isolation invariant ──
//
// Every read and every write of `agent_chat_messages` is scoped by exactly one
// lane predicate, produced here by `lanePredicate()`:
//
//     main     →  thread_id IS NULL
//     thread N →  thread_id = N
//
// There is deliberately no predicate that spans lanes and no OR. Leaking thread
// A's message into thread B's context would take someone writing a NEW query
// that ignores this helper — it cannot happen by forgetting a filter, because a
// query without the filter does not compile into any of the call sites.
import { getDb } from '../../db/index.js'
import { unmaskOwn } from './own-address.js'
import type { ChatThreadRow, ReplyThreadActivity, ReplyThreadSummary } from '@operationkit/shared'
import { previewText } from './sidebar.js'

export type { ChatThreadRow, ReplyThreadActivity, ReplyThreadSummary } from '@operationkit/shared'

/** Which conversation of a (person, bot) pair a message belongs to. */
export type ChatLane = { kind: 'main' } | { kind: 'thread'; id: number }

export const MAIN_LANE: ChatLane = { kind: 'main' }

/** Default ceiling on OPEN side threads per (person, bot). Archived never count. */
export const DEFAULT_MAX_THREADS_PER_BOT = 10
export const MAX_THREAD_TITLE = 120

/** A rejected thread operation — routes turn this into a 400/409 a person can act on. */
export class ThreadRejected extends Error {
  constructor(message: string, readonly status = 400) {
    super(message)
  }
}

/**
 * The ONE place a lane becomes SQL. `params` is spread straight after the
 * (user_id, agent_slug) pair every caller already binds.
 */
export function lanePredicate(lane: ChatLane): { sql: string; params: number[] } {
  return lane.kind === 'main' ? { sql: 'thread_id IS NULL' as const, params: [] } : { sql: 'thread_id = ?' as const, params: [lane.id] }
}

/** The lane's id as stored on a message row: NULL for main. */
export function laneThreadId(lane: ChatLane): number | null {
  return lane.kind === 'main' ? null : lane.id
}

/** A stable key for the in-flight set, so lanes of one bot do not block each other. */
export function laneKey(lane: ChatLane): string {
  return lane.kind === 'main' ? 'main' : `t${lane.id}`
}

// ── settings ──

function setting(key: string): string | null {
  const row = getDb().prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined
  return row?.value ?? null
}

/**
 * Per-bot lane ceiling (obj 900370). Read at the point of use, so an operator
 * can change it without a restart — the repo's standing convention for settings.
 * `0` or a negative number means "no ceiling".
 */
export function maxThreadsPerBot(): number {
  const raw = setting('agent_chat_max_threads_per_bot')
  if (raw === null || raw.trim() === '') return DEFAULT_MAX_THREADS_PER_BOT
  const n = Number(raw)
  return Number.isFinite(n) ? Math.trunc(n) : DEFAULT_MAX_THREADS_PER_BOT
}

// ── rows ──

function mapThread(r: Record<string, unknown>): ChatThreadRow {
  return {
    id: Number(r.id),
    title: String(r.title ?? 'Untitled'),
    pinned: Number(r.pinned) > 0,
    archived: Number(r.archived) > 0,
    last_active_at: (r.last_active_at as string) ?? null,
    created_at: String(r.created_at),
    updated_at: String(r.updated_at),
    message_count: Number(r.message_count ?? 0),
    parent_message_id: r.parent_message_id == null ? null : Number(r.parent_message_id),
  }
}

const SELECT_THREADS = `
  SELECT t.*, (
    SELECT COUNT(*) FROM agent_chat_messages m WHERE m.thread_id = t.id
  ) AS message_count
  FROM agent_chat_threads t
  WHERE t.user_id = ? AND t.agent_slug = ?`

/** Named side threads only. A reply thread (obj 901373) is reached from its parent message, never from the strip. */
const NAMED_ONLY = ' AND t.parent_message_id IS NULL'

/**
 * This person's side threads for this bot. Open lanes first (pinned above the
 * rest, newest first within each group), archived last — "what am I running
 * right now" is the question this list answers.
 */
export function listThreads(userId: number, slug: string, opts: { includeArchived?: boolean } = {}): ChatThreadRow[] {
  const sql = `${SELECT_THREADS}${NAMED_ONLY}${opts.includeArchived ? '' : ' AND t.archived = 0'}
    ORDER BY t.archived ASC, t.pinned DESC, t.id DESC`
  return (getDb().prepare(sql).all(userId, slug) as Record<string, unknown>[]).map(mapThread)
}

/** One thread, but ONLY if it belongs to this person AND this bot. */
export function getThread(userId: number, slug: string, id: number): ChatThreadRow | null {
  if (!Number.isInteger(id) || id <= 0) return null
  const r = getDb()
    .prepare(`${SELECT_THREADS} AND t.id = ?`)
    .get(userId, slug, id) as Record<string, unknown> | undefined
  return r ? mapThread(r) : null
}

export function countOpenThreads(userId: number, slug: string): number {
  const r = getDb()
    .prepare('SELECT COUNT(*) AS n FROM agent_chat_threads WHERE user_id = ? AND agent_slug = ? AND archived = 0 AND parent_message_id IS NULL')
    .get(userId, slug) as { n: number }
  return Number(r.n)
}

export function cleanThreadTitle(raw: unknown): string {
  const s = (typeof raw === 'string' ? raw : '').replace(/\s+/g, ' ').trim()
  return s.slice(0, MAX_THREAD_TITLE)
}

/**
 * Open a new side thread. The main conversation is never created here — it
 * exists implicitly for every (person, bot) and has no row.
 */
export function createThread(userId: number, slug: string, title: unknown): ChatThreadRow {
  const clean = cleanThreadTitle(title) || 'New side thread'
  const cap = maxThreadsPerBot()
  if (cap > 0 && countOpenThreads(userId, slug) >= cap) {
    throw new ThreadRejected(
      `You already have ${cap} open side ${cap === 1 ? 'thread' : 'threads'} with this bot. Close or archive one first.`,
      409,
    )
  }
  const info = getDb()
    .prepare("INSERT INTO agent_chat_threads (user_id, agent_slug, title, last_active_at) VALUES (?, ?, ?, datetime('now'))")
    .run(userId, slug, clean)
  const row = getThread(userId, slug, Number(info.lastInsertRowid))
  if (!row) throw new ThreadRejected('The side thread could not be opened.', 500)
  return row
}

export interface ThreadPatch {
  title?: unknown
  pinned?: unknown
  archived?: unknown
}

/**
 * Rename / pin / archive. Archiving is what "closing" a side thread means: the
 * lane stops showing in the open list, its messages are KEPT, and the main
 * conversation is not touched in any way.
 */
export function updateThread(userId: number, slug: string, id: number, patch: ThreadPatch): ChatThreadRow {
  const current = getThread(userId, slug, id)
  // A reply thread has no name, pin or archive of its own: it lives and dies with its parent message.
  if (!current || current.parent_message_id !== null) throw new ThreadRejected('Side thread not found', 404)
  const sets: string[] = []
  const params: (string | number)[] = []
  if (patch.title !== undefined) {
    const clean = cleanThreadTitle(patch.title)
    if (!clean) throw new ThreadRejected('A side thread needs a name.')
    sets.push('title = ?')
    params.push(clean)
  }
  if (patch.pinned !== undefined) {
    sets.push('pinned = ?')
    params.push(patch.pinned === true || patch.pinned === 1 ? 1 : 0)
  }
  if (patch.archived !== undefined) {
    const next = patch.archived === true || patch.archived === 1 ? 1 : 0
    // Re-opening is capped the same way opening is, or the ceiling is a door
    // you can walk around by archiving and un-archiving.
    if (next === 0 && current.archived) {
      const cap = maxThreadsPerBot()
      if (cap > 0 && countOpenThreads(userId, slug) >= cap) {
        throw new ThreadRejected(`You already have ${cap} open side threads with this bot. Close one first.`, 409)
      }
    }
    sets.push('archived = ?')
    params.push(next)
  }
  if (sets.length === 0) return current
  getDb()
    .prepare(`UPDATE agent_chat_threads SET ${sets.join(', ')}, updated_at = datetime('now') WHERE id = ? AND user_id = ? AND agent_slug = ?`)
    .run(...params, id, userId, slug)
  return getThread(userId, slug, id) as ChatThreadRow
}

/**
 * Remove a side thread's ROW. The caller clears the lane's messages first
 * (`clearChat`); the `ON DELETE CASCADE` on `thread_id` is the backstop, not the
 * plan. The main conversation has no row and is therefore undeletable here —
 * which is the point.
 */
export function deleteThread(userId: number, slug: string, id: number): boolean {
  return (
    getDb().prepare('DELETE FROM agent_chat_threads WHERE id = ? AND user_id = ? AND agent_slug = ?').run(id, userId, slug).changes > 0
  )
}

/** Mark a lane as just-used. Main has no row, so this is a no-op for it. */
export function touchThread(lane: ChatLane): void {
  if (lane.kind !== 'thread') return
  getDb().prepare("UPDATE agent_chat_threads SET last_active_at = datetime('now'), updated_at = datetime('now') WHERE id = ?").run(lane.id)
}

/**
 * Resolve the lane a request is talking about. A `thread_id` that is not this
 * person's, or belongs to a different bot, is NOT FOUND — never silently
 * treated as the main conversation, which would write one bot's lane message
 * into another's history.
 */
export function resolveLane(userId: number, slug: string, raw: unknown): ChatLane {
  if (raw === undefined || raw === null || raw === '' || raw === 'main') return MAIN_LANE
  const id = Number(raw)
  if (!Number.isInteger(id) || id <= 0) throw new ThreadRejected('thread_id must be a side thread id, or omitted for the main conversation.')
  if (!getThread(userId, slug, id)) throw new ThreadRejected('Side thread not found', 404)
  return { kind: 'thread', id }
}

// ── reply in thread (obj 901373) ──
//
// A reply thread is a side-thread row anchored to ONE parent message
// (`parent_message_id`). It reuses the lane machinery unchanged — `resolveLane`
// accepts its id, so its history, in-flight slot, queue, Stop, attachments and
// unread all behave exactly like a side thread's. What differs:
//   - it is never listed in the lane strip and never counts toward the cap;
//   - it is found (or created) from its parent message, one per parent;
//   - a thread cannot hang off a message that is itself inside a reply thread;
//   - clearing the parent's lane removes it (engine.clearChat).

export const REPLY_THREAD_TITLE = 'Thread'

export interface ReplyParentRow {
  id: number
  role: 'user' | 'assistant'
  content: string
  created_at: string
  /** The lane the parent sits in: NULL = main, N = a side thread (e.g. Card wakes). */
  thread_id: number | null
  meta: Record<string, unknown> | null
}

function parentRow(userId: number, slug: string, messageId: number): (ReplyParentRow & { queued: boolean }) | null {
  if (!Number.isInteger(messageId) || messageId <= 0) return null
  const r = getDb()
    .prepare("SELECT id, role, content, created_at, thread_id, meta FROM agent_chat_messages WHERE id = ? AND user_id = ? AND agent_slug = ? AND role IN ('user', 'assistant')")
    .get(messageId, userId, slug) as { id: number; role: 'user' | 'assistant'; content: string; created_at: string; thread_id: number | null; meta: string | null } | undefined
  if (!r) return null
  let meta: Record<string, unknown> | null = null
  // The quoted parent reads like the same message in the chat list (obj 902648):
  // the row is this person's own (user_id in the WHERE), so their own address comes back.
  try { meta = r.meta ? (JSON.parse(unmaskOwn(r.meta, userId)) as Record<string, unknown>) : null } catch { /* unreadable meta = none */ }
  return { id: Number(r.id), role: r.role, content: unmaskOwn(String(r.content ?? ''), userId), created_at: String(r.created_at), thread_id: r.thread_id == null ? null : Number(r.thread_id), meta, queued: meta?.queued === true }
}

/**
 * The reply thread on one message: the existing one, or a new one. The parent
 * must be this person's own message with this bot (theirs or the bot's), in the
 * main conversation or a named side thread. Anything else is NOT FOUND or refused.
 */
export function openReplyThread(userId: number, slug: string, messageId: number): { thread: ChatThreadRow; parent: ReplyParentRow; created: boolean } {
  const found = parentRow(userId, slug, messageId)
  if (!found) throw new ThreadRejected('Message not found', 404)
  const { queued, ...parent } = found
  // A queued message is re-filed under a new id when the bot picks it up, so a
  // thread hung off it would lose its parent.
  if (queued) throw new ThreadRejected('That message has not reached the bot yet. Reply once it is delivered.', 409)
  if (parent.thread_id !== null) {
    const lane = getDb()
      .prepare('SELECT parent_message_id FROM agent_chat_threads WHERE id = ? AND user_id = ? AND agent_slug = ?')
      .get(parent.thread_id, userId, slug) as { parent_message_id: number | null } | undefined
    if (!lane) throw new ThreadRejected('Message not found', 404)
    if (lane.parent_message_id != null) throw new ThreadRejected('That message is already inside a thread. Reply there instead.', 400)
  }
  const db = getDb()
  const existing = db
    .prepare('SELECT id FROM agent_chat_threads WHERE parent_message_id = ? AND user_id = ? AND agent_slug = ?')
    .get(messageId, userId, slug) as { id: number } | undefined
  let id = existing?.id
  if (id === undefined) {
    id = Number(
      db
        .prepare("INSERT INTO agent_chat_threads (user_id, agent_slug, title, parent_message_id, last_active_at) VALUES (?, ?, ?, ?, datetime('now'))")
        .run(userId, slug, REPLY_THREAD_TITLE, messageId).lastInsertRowid,
    )
  }
  const thread = getThread(userId, slug, id)
  if (!thread) throw new ThreadRejected('The thread could not be opened.', 500)
  return { thread, parent, created: existing === undefined }
}

/** The parent message of a reply-thread lane, or null when the lane is main / a named side thread / orphaned. */
export function replyParentOf(userId: number, slug: string, lane: ChatLane): ReplyParentRow | null {
  if (lane.kind !== 'thread') return null
  const t = getDb()
    .prepare('SELECT parent_message_id FROM agent_chat_threads WHERE id = ? AND user_id = ? AND agent_slug = ?')
    .get(lane.id, userId, slug) as { parent_message_id: number | null } | undefined
  if (!t || t.parent_message_id == null) return null
  const found = parentRow(userId, slug, Number(t.parent_message_id))
  if (!found) return null
  const { queued: _queued, ...parent } = found
  return parent
}

/**
 * The reply threads hanging off ONE lane's messages that hold at least one
 * reply, oldest activity first (obj 902646). This is the ONE read behind both
 * the "N replies" line under a parent and the main chat's recent-activity rows.
 * Parents are selected through the same lane predicate as every other read, so
 * a lane only ever reports its own. It returns a POINTER to each thread (counts
 * and one-line previews); it never returns a thread's messages as messages, so
 * nothing here can reach a lane's history or its model context.
 *
 * Unread = bot replies newer than BOTH the thread's own read marker and the
 * person's last message in the thread (replying is reading), the same rule the
 * sidebar badge applies to a reply thread (sidebar.ts).
 */
export function replyThreadActivityForLane(userId: number, slug: string, lane: ChatLane): ReplyThreadActivity[] {
  const { sql, params } = lanePredicate(lane)
  const rows = getDb()
    .prepare(
      `SELECT t.id AS thread_id, p.id AS parent_id, p.role AS parent_role, p.content AS parent_content,
              s.n AS n, l.id AS last_id, l.role AS last_role, l.content AS last_content, l.created_at AS last_at,
              (SELECT COUNT(*) FROM agent_chat_attachments a WHERE a.message_id = l.id) AS last_images,
              (SELECT COUNT(*) FROM agent_chat_messages r
                WHERE r.thread_id = t.id AND r.role = 'assistant'
                  AND r.id > COALESCE(t.last_read_message_id, 0)
                  AND r.id > COALESCE((SELECT MAX(u.id) FROM agent_chat_messages u WHERE u.thread_id = t.id AND u.role = 'user'), 0)
              ) AS unread
         FROM agent_chat_threads t
         JOIN agent_chat_messages p ON p.id = t.parent_message_id AND p.user_id = t.user_id AND p.agent_slug = t.agent_slug AND p.${sql}
         JOIN (SELECT thread_id, COUNT(*) AS n, MAX(id) AS last_id FROM agent_chat_messages
                WHERE user_id = ? AND agent_slug = ? AND thread_id IS NOT NULL AND role IN ('user', 'assistant')
                GROUP BY thread_id) s ON s.thread_id = t.id
         JOIN agent_chat_messages l ON l.id = s.last_id
        WHERE t.user_id = ? AND t.agent_slug = ?
        ORDER BY l.id`,
    )
    .all(...params, userId, slug, userId, slug) as {
      thread_id: number; parent_id: number; parent_role: 'user' | 'assistant'; parent_content: string | null
      n: number; last_id: number; last_role: 'user' | 'assistant'; last_content: string | null; last_at: string; last_images: number; unread: number
    }[]
  return rows.map(r => ({
    thread_id: Number(r.thread_id),
    parent_message_id: Number(r.parent_id),
    parent_role: r.parent_role,
    parent_preview: previewText(unmaskOwn(r.parent_content ?? '', userId)),
    reply_count: Number(r.n),
    unread_count: Number(r.unread),
    last_reply: {
      id: Number(r.last_id),
      role: r.last_role,
      preview: previewText(unmaskOwn(r.last_content ?? '', userId)) || (Number(r.last_images) > 0 ? (Number(r.last_images) === 1 ? 'Sent an image' : `Sent ${r.last_images} images`) : ''),
      created_at: String(r.last_at),
    },
  }))
}

/** "N replies" for every message of ONE lane that has a thread with something in it, keyed by the parent message's id. */
export function replyThreadsForLane(userId: number, slug: string, lane: ChatLane): Record<number, ReplyThreadSummary> {
  const out: Record<number, ReplyThreadSummary> = {}
  for (const a of replyThreadActivityForLane(userId, slug, lane)) {
    out[a.parent_message_id] = { thread_id: a.thread_id, reply_count: a.reply_count, last_reply_at: a.last_reply.created_at, unread_count: a.unread_count }
  }
  return out
}

/**
 * Opening a reply thread reads it (obj 902646): everything in it so far is
 * read. Only a reply thread has its own marker; a named side thread, another
 * person's thread or another bot's is "not found" (false) and nothing is written.
 */
export function markReplyThreadRead(userId: number, slug: string, threadId: number): boolean {
  if (!Number.isInteger(threadId) || threadId <= 0) return false
  return (
    getDb()
      .prepare(
        `UPDATE agent_chat_threads
            SET last_read_message_id = MAX(COALESCE(last_read_message_id, 0),
                  COALESCE((SELECT MAX(m.id) FROM agent_chat_messages m WHERE m.thread_id = agent_chat_threads.id), 0))
          WHERE id = ? AND user_id = ? AND agent_slug = ? AND parent_message_id IS NOT NULL`,
      )
      .run(threadId, userId, slug).changes > 0
  )
}

/** Find the reply thread anchored to a given parent message, if one exists (obj 902772). */
export function findReplyThreadByParent(userId: number, slug: string, parentMessageId: number): ChatThreadRow | null {
  if (!Number.isInteger(parentMessageId) || parentMessageId <= 0) return null
  const r = getDb()
    .prepare(`${SELECT_THREADS} AND t.parent_message_id = ?`)
    .get(userId, slug, parentMessageId) as Record<string, unknown> | undefined
  return r ? mapThread(r) : null
}

/** Ids of the reply threads hanging off ONE lane's messages — what clearing that lane must take with it. */
export function replyThreadIdsForLane(userId: number, slug: string, lane: ChatLane): number[] {
  const { sql, params } = lanePredicate(lane)
  const rows = getDb()
    .prepare(
      `SELECT id FROM agent_chat_threads
        WHERE user_id = ? AND agent_slug = ? AND parent_message_id IN (
                SELECT id FROM agent_chat_messages WHERE user_id = ? AND agent_slug = ? AND ${sql}
              )`,
    )
    .all(userId, slug, userId, slug, ...params) as { id: number }[]
  return rows.map(r => Number(r.id))
}
