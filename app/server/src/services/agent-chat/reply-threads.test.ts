import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

/*
 * Reply in thread on bot chats — obj 901373.
 *
 * A reply thread is a side-thread row anchored to one parent message. Asserted
 * here against the real engine and database:
 *   1. one thread per parent, found again on a second open, never in the lane strip or the cap;
 *   2. the bot's answer to a thread reply lands IN the thread and the parent's lane is unchanged;
 *   3. the model is handed the parent message, then the thread's earlier replies
 *      (read from the captured request body), and nothing else from the parent's lane;
 *   4. unread thread replies count toward the bot's unread badge, and clear when the THREAD is read (obj 902646);
 *   6. the main chat's recent-activity rows: one per thread, ordered by newest reply, never part of Main's history or model context (obj 902646);
 *   5. clearing the parent's lane removes its reply threads; clearing a thread leaves the parent alone.
 */
process.env.JWT_SECRET = 'test-secret-reply-threads-xxxx'
const TMP_DB = path.join(os.tmpdir(), `cc-reply-threads-${process.pid}-${Date.now()}.db`)
process.env.DB_PATH = TMP_DB
const TMP_AGENTS = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-reply-threads-agents-'))
const TMP_KB = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-reply-threads-kb-'))
process.env.AGENT_FILES_DIR = TMP_AGENTS
process.env.KNOWLEDGE_BASE_DIR = TMP_KB

const { initDb, getDb } = await import('../../db/index.js')
const { findAgent, listMessages, clearChat, runTurn, submitMessage, addMessage, ChatUnavailableError } = await import('./engine.js')
const { ProviderUnavailableError } = await import('./providers.js')
const { createThread, listThreads, countOpenThreads, openReplyThread, replyThreadsForLane, replyThreadActivityForLane, markReplyThreadRead, replyParentOf, updateThread, ThreadRejected, MAIN_LANE } = await import('./threads.js')
const { unreadCounts, unreadBreakdown, sidebarState, markRead } = await import('./sidebar.js')

const OWNER = 2
const OTHER = 3
const ENV = { ANTHROPIC_API_KEY: 'k', AGENT_CHAT_PROVIDER: 'anthropic' } as NodeJS.ProcessEnv
type Seen = { body: Record<string, unknown> }
type Lane = NonNullable<Parameters<typeof runTurn>[0]['lane']>

function captureFetch(seen: Seen[], text: string) {
  return (async (_url: string, init: RequestInit) => {
    seen.push({ body: JSON.parse(String(init.body)) })
    return new Response(JSON.stringify({ content: [{ type: 'text', text }] }), { status: 200, headers: { 'Content-Type': 'application/json' } })
  }) as unknown as typeof fetch
}
const agent = () => ({ ...findAgent('helper')!, provider: 'anthropic' as const })
const modelMessages = (s: Seen) => (s.body.messages ?? []) as { role: string; content: unknown }[]

function say(lane: Lane, text: string, seen: Seen[] = [], userId = OWNER) {
  return runTurn({ userId, username: `user${userId}`, agent: agent(), text, lane, env: ENV, deps: { fetch: captureFetch(seen, `ack: ${text}`) } })
}
const main = (userId = OWNER) => listMessages(userId, 'helper', { lane: MAIN_LANE })
const lane = (id: number): Lane => ({ kind: 'thread', id })

beforeAll(() => {
  if (fs.existsSync(TMP_DB)) fs.unlinkSync(TMP_DB)
  initDb()
  const db = getDb()
  db.prepare(`INSERT INTO users (id, username, password_hash, role) VALUES (?, 'user2', 'x', 'member')`).run(OWNER)
  db.prepare(`INSERT INTO users (id, username, password_hash, role) VALUES (?, 'user3', 'x', 'member')`).run(OTHER)
  for (const slug of ['helper', 'second-bot']) {
    fs.mkdirSync(path.join(TMP_AGENTS, slug))
    fs.writeFileSync(
      path.join(TMP_AGENTS, slug, 'agent.yaml'),
      'name: Helper\nsystem_prompt: You help.\nknowledge_folders: []\ntools: []\ncolour: blue\nversion: 1.0.0\nauthor: Test\n',
    )
  }
})

beforeEach(() => {
  const db = getDb()
  db.prepare('DELETE FROM agent_chat_messages').run()
  db.prepare('DELETE FROM agent_chat_threads').run()
  db.prepare('DELETE FROM agent_chat_sidebar_bots').run()
})

afterAll(() => {
  try { getDb().close() } catch { /* already closed */ }
  for (const s of ['', '-wal', '-shm']) { const f = `${TMP_DB}${s}`; if (fs.existsSync(f)) fs.unlinkSync(f) }
  fs.rmSync(TMP_AGENTS, { recursive: true, force: true })
  fs.rmSync(TMP_KB, { recursive: true, force: true })
})

describe('opening a reply thread', () => {
  it('is one thread per parent message, found again on a second open', async () => {
    await say(MAIN_LANE, 'status please')
    const bot = main().find(m => m.role === 'assistant')!
    const a = openReplyThread(OWNER, 'helper', bot.id)
    expect(a.created).toBe(true)
    expect(a.thread.parent_message_id).toBe(bot.id)
    expect(a.parent.content).toBe('ack: status please')
    const b = openReplyThread(OWNER, 'helper', bot.id)
    expect(b.created).toBe(false)
    expect(b.thread.id).toBe(a.thread.id)
  })

  it('works on the person’s own message and on a message in a named side thread', async () => {
    await say(MAIN_LANE, 'mine')
    const mine = main().find(m => m.role === 'user')!
    expect(openReplyThread(OWNER, 'helper', mine.id).parent.role).toBe('user')
    const side = createThread(OWNER, 'helper', 'Card wakes')
    await say(lane(side.id), 'a wake')
    const wake = listMessages(OWNER, 'helper', { lane: lane(side.id) }).find(m => m.role === 'assistant')!
    const t = openReplyThread(OWNER, 'helper', wake.id)
    expect(t.parent.thread_id).toBe(side.id)
  })

  it('never shows in the lane strip and never counts toward the side-thread cap', async () => {
    await say(MAIN_LANE, 'one')
    for (const m of main()) openReplyThread(OWNER, 'helper', m.id)
    expect(listThreads(OWNER, 'helper', { includeArchived: true })).toEqual([])
    expect(countOpenThreads(OWNER, 'helper')).toBe(0)
  })

  it('refuses someone else’s message, another bot’s message, a missing one, and a message inside a thread', async () => {
    await say(MAIN_LANE, 'private')
    const bot = main().find(m => m.role === 'assistant')!
    const status = (fn: () => unknown) => { try { fn(); return 0 } catch (e) { return e instanceof ThreadRejected ? e.status : -1 } }
    expect(status(() => openReplyThread(OTHER, 'helper', bot.id))).toBe(404)
    expect(status(() => openReplyThread(OWNER, 'second-bot', bot.id))).toBe(404)
    expect(status(() => openReplyThread(OWNER, 'helper', 999999))).toBe(404)
    const t = openReplyThread(OWNER, 'helper', bot.id)
    await say(lane(t.thread.id), 'in thread')
    const inner = listMessages(OWNER, 'helper', { lane: lane(t.thread.id) })[0]
    expect(status(() => openReplyThread(OWNER, 'helper', inner.id))).toBe(400)
  })

  it('refuses a queued message (it is re-filed under a new id on delivery)', () => {
    const q = addMessage(OWNER, 'helper', { role: 'user', content: 'waiting', provider: null, model: null, tool_name: null, meta: { queued: true } })
    expect(() => openReplyThread(OWNER, 'helper', q.id)).toThrow(/not reached the bot/)
  })

  it('cannot be renamed, pinned or archived like a named side thread', async () => {
    await say(MAIN_LANE, 'x')
    const t = openReplyThread(OWNER, 'helper', main()[0].id)
    expect(() => updateThread(OWNER, 'helper', t.thread.id, { archived: true })).toThrow(ThreadRejected)
  })
})

describe('replying in a thread', () => {
  it('puts the bot’s answer in the thread and leaves the main conversation unchanged', async () => {
    await say(MAIN_LANE, 'first item')
    await say(MAIN_LANE, 'second item')
    const before = JSON.stringify(main())
    const parent = main().filter(m => m.role === 'assistant')[0]
    const t = openReplyThread(OWNER, 'helper', parent.id)
    const r = await say(lane(t.thread.id), 'about the first one')
    expect(r.messages.map(m => m.role)).toEqual(['user', 'assistant'])
    expect(listMessages(OWNER, 'helper', { lane: lane(t.thread.id) }).map(m => m.content)).toEqual(['about the first one', 'ack: about the first one'])
    expect(JSON.stringify(main())).toBe(before)
  })

  it('hands the model the parent message, then the thread’s earlier replies — and nothing else from main', async () => {
    await say(MAIN_LANE, 'UNRELATED-MAIN-TOPIC')
    await say(MAIN_LANE, 'the decision')
    const parent = main().find(m => m.content === 'ack: the decision')!
    const t = openReplyThread(OWNER, 'helper', parent.id)
    await say(lane(t.thread.id), 'reply one')
    const seen: Seen[] = []
    await say(lane(t.thread.id), 'reply two', seen)
    // The provider folds adjacent user turns into one message of text blocks, so
    // order is asserted on the flattened text that left the process.
    const msgs = modelMessages(seen[0])
    const flat = JSON.stringify(msgs)
    expect(msgs[0].role).toBe('user')
    const order = ['[Thread context, not a new request]', 'you (the bot) wrote', 'ack: the decision', 'reply one', 'ack: reply one', 'reply two'].map(x => flat.indexOf(x))
    expect(order.every(i => i >= 0)).toBe(true)
    expect([...order].sort((a, b) => a - b)).toEqual(order)
    expect(msgs[msgs.length - 1].role).toBe('user')
    expect(JSON.stringify(msgs)).not.toContain('UNRELATED-MAIN-TOPIC')
  })

  it('says the person wrote the parent when it is their own message', async () => {
    await say(MAIN_LANE, 'my own note')
    const t = openReplyThread(OWNER, 'helper', main().find(m => m.role === 'user')!.id)
    const seen: Seen[] = []
    await say(lane(t.thread.id), 'more on this', seen)
    const first = JSON.stringify(modelMessages(seen[0])[0])
    expect(first).toContain('I wrote')
    expect(first).toContain('my own note')
  })

  it('a named side thread gets no thread context', async () => {
    const side = createThread(OWNER, 'helper', 'Side')
    const seen: Seen[] = []
    await say(lane(side.id), 'hello', seen)
    expect(replyParentOf(OWNER, 'helper', lane(side.id))).toBeNull()
    expect(JSON.stringify(modelMessages(seen[0]))).not.toContain('Thread context')
  })
})

describe('the parent’s "N replies"', () => {
  it('reports count and last reply time for the parent’s own lane only, and only once there is a reply', async () => {
    await say(MAIN_LANE, 'item')
    const parent = main().find(m => m.role === 'assistant')!
    const t = openReplyThread(OWNER, 'helper', parent.id)
    expect(replyThreadsForLane(OWNER, 'helper', MAIN_LANE)).toEqual({})
    await say(lane(t.thread.id), 'r1')
    const s = replyThreadsForLane(OWNER, 'helper', MAIN_LANE)
    expect(Object.keys(s)).toEqual([String(parent.id)])
    expect(s[parent.id].thread_id).toBe(t.thread.id)
    expect(s[parent.id].reply_count).toBe(2)
    expect(s[parent.id].last_reply_at).toBeTruthy()
    expect(replyThreadsForLane(OWNER, 'helper', lane(t.thread.id))).toEqual({})
    expect(replyThreadsForLane(OTHER, 'helper', MAIN_LANE)).toEqual({})
  })
})

const botSays = (threadId: number, content: string) =>
  addMessage(OWNER, 'helper', { role: 'assistant', content, provider: null, model: null, tool_name: null, meta: null }, [], lane(threadId))

describe('unread', () => {
  it('a bot reply in a thread counts toward the bot’s unread badge until the THREAD is read; opening the bot does not read it', async () => {
    await say(MAIN_LANE, 'item')
    const parent = main().find(m => m.role === 'assistant')!
    markRead(OWNER, 'helper')
    expect(unreadCounts(OWNER).get('helper') ?? 0).toBe(0)
    const t = openReplyThread(OWNER, 'helper', parent.id)
    // A reply the bot posts into the thread on its own (after the person's last message there).
    botSays(t.thread.id, 'late answer')
    expect(unreadCounts(OWNER).get('helper')).toBe(1)
    expect(unreadBreakdown(OWNER).get('helper')).toEqual({ total: 1, threads: 1 })
    // Opening the bot reads the main conversation, not the thread nobody opened.
    markRead(OWNER, 'helper')
    expect(unreadCounts(OWNER).get('helper')).toBe(1)
    expect(replyThreadsForLane(OWNER, 'helper', MAIN_LANE)[parent.id].unread_count).toBe(1)
    // Opening the thread reads it, for this person only.
    expect(markReplyThreadRead(OTHER, 'helper', t.thread.id)).toBe(false)
    expect(markReplyThreadRead(OWNER, 'second-bot', t.thread.id)).toBe(false)
    expect(unreadCounts(OWNER).get('helper')).toBe(1)
    expect(markReplyThreadRead(OWNER, 'helper', t.thread.id)).toBe(true)
    expect(unreadCounts(OWNER).get('helper') ?? 0).toBe(0)
    expect(replyThreadsForLane(OWNER, 'helper', MAIN_LANE)[parent.id].unread_count).toBe(0)
    // A later reply is unread again; "Mark as read" on the bot reads every thread.
    botSays(t.thread.id, 'one more')
    expect(unreadCounts(OWNER).get('helper')).toBe(1)
    markRead(OWNER, 'helper', { all: true })
    expect(unreadCounts(OWNER).get('helper') ?? 0).toBe(0)
  })

  it('no double count: a thread reply is one unread, beside (not inside) the main and side-thread counts, which are measured as before', async () => {
    await say(MAIN_LANE, 'item')
    const parent = main().find(m => m.role === 'assistant')!
    const side = createThread(OWNER, 'helper', 'Numbers')
    markRead(OWNER, 'helper')
    const t = openReplyThread(OWNER, 'helper', parent.id)
    botSays(t.thread.id, 'thread reply')
    addMessage(OWNER, 'helper', { role: 'assistant', content: 'main reply', provider: null, model: null, tool_name: null, meta: null }, [], MAIN_LANE)
    botSays(side.id, 'side reply')
    expect(unreadBreakdown(OWNER).get('helper')).toEqual({ total: 3, threads: 1 })
    expect(sidebarState(OWNER, ['helper']).bots.helper).toMatchObject({ unread: true, unread_count: 3, thread_unread_count: 1 })
    // Reading the thread takes exactly its one reply away.
    markReplyThreadRead(OWNER, 'helper', t.thread.id)
    expect(unreadBreakdown(OWNER).get('helper')).toEqual({ total: 2, threads: 0 })
    // Opening the bot reads main and the named side thread, exactly as before this change.
    botSays(t.thread.id, 'thread reply two')
    markRead(OWNER, 'helper')
    expect(unreadBreakdown(OWNER).get('helper')).toEqual({ total: 1, threads: 1 })
    // A named side thread has no marker of its own: the thread-read call refuses it.
    expect(markReplyThreadRead(OWNER, 'helper', side.id)).toBe(false)
  })

  it('answering in the thread reads it (replying is reading)', async () => {
    await say(MAIN_LANE, 'item')
    const parent = main().find(m => m.role === 'assistant')!
    const t = openReplyThread(OWNER, 'helper', parent.id)
    botSays(t.thread.id, 'bot first')
    expect(replyThreadActivityForLane(OWNER, 'helper', MAIN_LANE)[0].unread_count).toBe(1)
    addMessage(OWNER, 'helper', { role: 'user', content: 'thanks', provider: null, model: null, tool_name: null, meta: null }, [], lane(t.thread.id))
    expect(replyThreadActivityForLane(OWNER, 'helper', MAIN_LANE)[0].unread_count).toBe(0)
  })
})

describe('recent thread activity for the main chat (obj 902646)', () => {
  const threadOn = (id: number) => openReplyThread(OWNER, 'helper', id).thread.id

  it('is one row per thread, ordered by newest reply; a newer reply moves the row, it does not add one', async () => {
    await say(MAIN_LANE, 'first question')
    await say(MAIN_LANE, 'second question')
    const [p1, p2] = main().filter(m => m.role === 'assistant')
    const t1 = threadOn(p1.id)
    const t2 = threadOn(p2.id)
    // An empty thread is not activity.
    expect(replyThreadActivityForLane(OWNER, 'helper', MAIN_LANE)).toEqual([])

    botSays(t1, 'reply in **one**')
    botSays(t2, 'reply in two')
    let rows = replyThreadActivityForLane(OWNER, 'helper', MAIN_LANE)
    expect(rows.map(r => r.thread_id)).toEqual([t1, t2])
    expect(rows[0]).toMatchObject({
      parent_message_id: p1.id,
      parent_role: 'assistant',
      parent_preview: 'ack: first question',
      reply_count: 1,
      unread_count: 1,
      last_reply: { role: 'assistant', preview: 'reply in one' },
    })

    // Thread one gets another reply: still two rows, thread one is now the latest.
    const newest = botSays(t1, 'newest reply in one')
    rows = replyThreadActivityForLane(OWNER, 'helper', MAIN_LANE)
    expect(rows.map(r => r.thread_id)).toEqual([t2, t1])
    expect(rows[1]).toMatchObject({ reply_count: 2, unread_count: 2, last_reply: { id: newest.id, preview: 'newest reply in one' } })
    // The newest reply's id is past every main message, so the row sorts to the bottom of the chat.
    expect(rows[1].last_reply.id).toBeGreaterThan(Math.max(...main().map(m => m.id)))
  })

  it('belongs to the parent’s lane and person only', async () => {
    await say(MAIN_LANE, 'item')
    const parent = main().find(m => m.role === 'assistant')!
    const t = threadOn(parent.id)
    botSays(t, 'a reply')
    const side = createThread(OWNER, 'helper', 'Side')
    expect(replyThreadActivityForLane(OWNER, 'helper', lane(side.id))).toEqual([])
    expect(replyThreadActivityForLane(OWNER, 'helper', lane(t))).toEqual([])
    expect(replyThreadActivityForLane(OTHER, 'helper', MAIN_LANE)).toEqual([])
    expect(replyThreadActivityForLane(OWNER, 'second-bot', MAIN_LANE)).toEqual([])
  })

  it('is a view: Main’s history and Main’s model context hold no thread message', async () => {
    await say(MAIN_LANE, 'main question')
    const parent = main().find(m => m.role === 'assistant')!
    const before = main().map(m => [m.id, m.content])
    const t = threadOn(parent.id)
    await say(lane(t), 'THREAD-ONLY person words')
    botSays(t, 'THREAD-ONLY bot words')
    expect(replyThreadActivityForLane(OWNER, 'helper', MAIN_LANE)).toHaveLength(1)

    // No row was added to (or changed in) the main lane.
    expect(main().map(m => [m.id, m.content])).toEqual(before)
    expect(getDb().prepare('SELECT COUNT(*) AS n FROM agent_chat_messages WHERE thread_id IS NULL').get()).toEqual({ n: before.length })

    // The next main turn: the request the model gets has main's messages and nothing from the thread.
    const seen: Seen[] = []
    await say(MAIN_LANE, 'next main question', seen)
    const sent = JSON.stringify(seen[0].body)
    expect(sent).toContain('main question')
    expect(sent).toContain('next main question')
    expect(sent).not.toContain('THREAD-ONLY')
    expect(sent).not.toContain('Thread context')
    expect(modelMessages(seen[0]).map(m => m.role)).toEqual(['user', 'assistant', 'user'])
  })
})

describe('clearing', () => {
  it('clearing the main conversation removes its reply threads and their messages', async () => {
    await say(MAIN_LANE, 'item')
    const t = openReplyThread(OWNER, 'helper', main()[1].id)
    await say(lane(t.thread.id), 'r1')
    const side = createThread(OWNER, 'helper', 'Kept')
    await say(lane(side.id), 'side stays')
    clearChat(OWNER, 'helper', MAIN_LANE)
    const db = getDb()
    expect(main()).toEqual([])
    expect(db.prepare('SELECT COUNT(*) AS n FROM agent_chat_threads WHERE parent_message_id IS NOT NULL').get()).toEqual({ n: 0 })
    expect(db.prepare('SELECT COUNT(*) AS n FROM agent_chat_messages WHERE thread_id = ?').get(t.thread.id)).toEqual({ n: 0 })
    // A named side thread is not a reply thread: it is untouched.
    expect(listMessages(OWNER, 'helper', { lane: lane(side.id) })).toHaveLength(2)
  })

  it('clearing a side thread removes the reply threads on ITS messages only', async () => {
    await say(MAIN_LANE, 'main item')
    const mainThread = openReplyThread(OWNER, 'helper', main()[1].id)
    await say(lane(mainThread.thread.id), 'main reply')
    const side = createThread(OWNER, 'helper', 'Card wakes')
    await say(lane(side.id), 'wake')
    const wakeThread = openReplyThread(OWNER, 'helper', listMessages(OWNER, 'helper', { lane: lane(side.id) })[1].id)
    await say(lane(wakeThread.thread.id), 'wake reply')
    clearChat(OWNER, 'helper', lane(side.id))
    expect(listMessages(OWNER, 'helper', { lane: lane(wakeThread.thread.id) })).toEqual([])
    expect(listMessages(OWNER, 'helper', { lane: lane(mainThread.thread.id) })).toHaveLength(2)
    expect(Object.keys(replyThreadsForLane(OWNER, 'helper', MAIN_LANE))).toHaveLength(1)
  })

  it('clearing a reply thread leaves the parent and the main conversation as they were', async () => {
    await say(MAIN_LANE, 'item')
    const before = JSON.stringify(main())
    const t = openReplyThread(OWNER, 'helper', main()[1].id)
    await say(lane(t.thread.id), 'r1')
    clearChat(OWNER, 'helper', lane(t.thread.id))
    expect(JSON.stringify(main())).toBe(before)
    expect(replyThreadsForLane(OWNER, 'helper', MAIN_LANE)).toEqual({})
  })
})

describe('auto-threaded top-level questions (obj 902772)', () => {
  function askAuto(text: string, seen: Seen[] = [], opts: { clientMsgId?: string; sendAgain?: boolean } = {}) {
    return submitMessage({
      userId: OWNER,
      username: `user${OWNER}`,
      agent: agent(),
      text,
      lane: MAIN_LANE,
      autoThread: true,
      clientMsgId: opts.clientMsgId,
      sendAgain: opts.sendAgain,
      env: ENV,
      deps: { fetch: captureFetch(seen, `auto-ack: ${text}`) },
    })
  }

  it('stores the question in Main, opens a reply thread automatically, and posts the bot answer inside that thread', async () => {
    const seen: Seen[] = []
    const r = await askAuto('What is our Q3 pipeline?', seen)
    expect(r.queued).toBe(false)
    expect(r.autoThread).toBeDefined()
    expect(r.messages).toHaveLength(1)
    expect(r.messages[0].role).toBe('user')
    expect(r.messages[0].content).toBe('What is our Q3 pipeline?')

    const threadId = r.autoThread!.thread_id
    const parentId = r.autoThread!.parent_message_id
    expect(parentId).toBe(r.messages[0].id)

    // Main contains ONLY the user's question (not the bot's answer).
    expect(main().map(m => [m.role, m.content])).toEqual([['user', 'What is our Q3 pipeline?']])
    // The thread contains ONLY the bot's answer (no duplicate user row).
    expect(listMessages(OWNER, 'helper', { lane: lane(threadId) }).map(m => [m.role, m.content])).toEqual([
      ['assistant', 'auto-ack: What is our Q3 pipeline?'],
    ])
    // Model saw the question directly as a normal user turn (no "[Thread context]" wrapper).
    const initialFlat = JSON.stringify(modelMessages(seen[0]))
    expect(initialFlat).toContain('What is our Q3 pipeline?')
    expect(initialFlat).not.toContain('Thread context')
    // Never appears in named side threads strip.
    expect(listThreads(OWNER, 'helper', { includeArchived: true })).toEqual([])
  })

  it('starts unread in Main and in sidebar until opened; opening the bot does not clear it, opening the thread does', async () => {
    const r = await askAuto('How many deals closed this week?')
    const { thread_id: threadId, parent_message_id: parentId } = r.autoThread!

    // Unread in thread_activity, reply_threads, and sidebar breakdown.
    const act = replyThreadActivityForLane(OWNER, 'helper', MAIN_LANE)
    expect(act).toHaveLength(1)
    expect(act[0]).toMatchObject({
      thread_id: threadId,
      parent_message_id: parentId,
      parent_role: 'user',
      parent_preview: 'How many deals closed this week?',
      reply_count: 1,
      unread_count: 1,
      last_reply: { role: 'assistant', preview: 'auto-ack: How many deals closed this week?' },
    })
    expect(replyThreadsForLane(OWNER, 'helper', MAIN_LANE)[parentId]).toMatchObject({ thread_id: threadId, reply_count: 1, unread_count: 1 })
    expect(unreadBreakdown(OWNER).get('helper')).toEqual({ total: 1, threads: 1 })

    // Opening the bot reads Main only; the auto-thread stays unread.
    markRead(OWNER, 'helper')
    expect(unreadBreakdown(OWNER).get('helper')).toEqual({ total: 1, threads: 1 })
    expect(replyThreadActivityForLane(OWNER, 'helper', MAIN_LANE)[0].unread_count).toBe(1)

    // Opening the thread clears its unread mark.
    expect(markReplyThreadRead(OWNER, 'helper', threadId)).toBe(true)
    expect(unreadBreakdown(OWNER).get('helper')).toBeUndefined()
    expect(replyThreadActivityForLane(OWNER, 'helper', MAIN_LANE)[0].unread_count).toBe(0)
  })

  it('follow-up replies inside an auto-created thread include the parent question + prior answer in model context', async () => {
    const r = await askAuto('What is our Q3 pipeline?')
    const threadId = r.autoThread!.thread_id
    const seen: Seen[] = []
    await say(lane(threadId), 'Break that down by rep', seen)
    const flat = JSON.stringify(modelMessages(seen[0]))
    const idx = ['What is our Q3 pipeline?', 'auto-ack: What is our Q3 pipeline?', 'Break that down by rep'].map(s => flat.indexOf(s))
    expect(idx.every(i => i >= 0)).toBe(true)
    expect([...idx].sort((a, b) => a - b)).toEqual(idx)
  })

  it('deduplicates retries by client_msg_id and same-text repeats without creating a second thread', async () => {
    const first = await askAuto('Summarize our open enterprise deals for Q3', [], { clientMsgId: 'auto-dedupe-1234' })
    const retry = await askAuto('Summarize our open enterprise deals for Q3', [], { clientMsgId: 'auto-dedupe-1234' })
    expect(retry.duplicate).toBe(true)
    expect(retry.duplicateBy).toBe('id')
    expect(retry.autoThread?.thread_id).toBe(first.autoThread?.thread_id)
    expect(main()).toHaveLength(1)

    const sameText = await askAuto('Summarize our open enterprise deals for Q3', [], { clientMsgId: 'auto-dedupe-9999' })
    expect(sameText.duplicate).toBe(true)
    expect(sameText.duplicateBy).toBe('text')
    expect(sameText.autoThread?.thread_id).toBe(first.autoThread?.thread_id)
    expect(main()).toHaveLength(1)
  })

  it('rolls back both the parent question and empty auto-thread if no AI seat can take the turn', async () => {
    const failingFetch = (async () => { throw new ProviderUnavailableError('No seat free', 'no_seat') }) as unknown as typeof fetch
    await expect(
      submitMessage({
        userId: OWNER,
        username: `user${OWNER}`,
        agent: agent(),
        text: 'Will this fail cleanly?',
        lane: MAIN_LANE,
        autoThread: true,
        env: ENV,
        deps: { fetch: failingFetch },
      }),
    ).rejects.toThrow(ChatUnavailableError)
    expect(main()).toEqual([])
    expect(getDb().prepare('SELECT COUNT(*) AS n FROM agent_chat_threads').get()).toEqual({ n: 0 })
  })
})
