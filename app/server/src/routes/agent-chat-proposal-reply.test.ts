// Reply to a proposed breakdown (obj 902671), end to end through the real
// messages route, the real engine and chat tools, a scripted model and a temp DB:
//   1. A reply to a pending proposal is an ordinary turn in the same chat; the
//      model is handed the proposal's id and its CURRENT content, the person's
//      unsaved hand edits included.
//   2. revise_proposed_outcome replaces that SAME proposal row (no second
//      proposal, no second card in the chat) and marks it revised; fields the
//      bot leaves out keep what the person typed.
//   3. A reply and a revision file NO card and start nothing; the proposal stays
//      pending until the person's own Approve click, which still works after.
//   4. An approved or discarded proposal refuses both the reply and the revision
//      with a reason, and the view says it can no longer be replied to.
//   5. Only the bot that made the proposal, in the chat it made it in, for the
//      person it made it for, can revise it.
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import type { Server } from 'http'
import express from 'express'
import cookieParser from 'cookie-parser'
import jwt from 'jsonwebtoken'

process.env.JWT_SECRET = 'test-secret-proposal-reply-xxxxxxxx'
const TMP_DB = path.join(os.tmpdir(), `cc-proposal-reply-${process.pid}-${Date.now()}.db`)
process.env.DB_PATH = TMP_DB
const TMP_KB = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-proposal-reply-kb-'))
const TMP_AGENTS = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-proposal-reply-agents-'))
process.env.AGENT_FILES_DIR = TMP_AGENTS
process.env.KNOWLEDGE_BASE_DIR = TMP_KB
process.env.AGENT_CHAT_BUILTINS = '0'
process.env.AGENT_CHAT_PROVIDER = 'anthropic'
process.env.ANTHROPIC_API_KEY = 'test-anthropic-key-not-real'
for (const slug of ['operator', 'second']) {
  fs.mkdirSync(path.join(TMP_AGENTS, slug), { recursive: true })
  fs.writeFileSync(
    path.join(TMP_AGENTS, slug, 'agent.yaml'),
    `name: ${slug === 'operator' ? 'Operator' : 'Second'}\ndescription: Turns requests into cards\ntools: [create_objective, list_objectives]\nknowledge_folders: [shared]\ncolour: amber\nversion: 1.0.0\nauthor: Test\nsystem_prompt: You turn requests into cards.\n`,
  )
}

// The chat router pulls in the terminal bridge; no terminal is opened here.
vi.mock('node-pty', () => ({ spawn: vi.fn() }))

// The board's Start, stubbed: the real one spawns a worker session.
const starts: number[] = []
vi.mock('../services/objectives-status-service.js', () => ({
  runStatusChange: vi.fn(async (_req: unknown, id: number) => {
    starts.push(id)
    const { getDb } = await import('../db/index.js')
    getDb().prepare("UPDATE objectives SET status = 'working' WHERE id = ?").run(id)
    return { code: 200, body: { id, status: 'working' } }
  }),
}))

const { initDb, getDb } = await import('../db/index.js')
const { default: router } = await import('./agent-chat.js')
const { runChatTool, toolSpecsFor, ToolUseError } = await import('../services/agent-chat/tools.js')
const { findAgent, systemPromptFor } = await import('../services/agent-chat/engine.js')
const { grantBotWorkspace } = await import('../services/agent-chat/bot-workspaces.js')
const { createThread } = await import('../services/agent-chat/threads.js')
const { createWorkspace } = await import('../services/workspaces.js')

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = any

const ADMIN = 1
const ALICE = 2
const BOB = 3
const WS = 'growth'
let server: Server
let baseUrl = ''
const realFetch = globalThis.fetch
/** Every request body the bot's model was sent. */
let modelBodies: string[] = []
let replies: unknown[] = []

const textReply = (t: string) => ({ content: [{ type: 'text', text: t }], stop_reason: 'end_turn' })
const toolCall = (name: string, input: Record<string, unknown>) => ({ content: [{ type: 'tool_use', id: `tu-${name}-${Math.random().toString(36).slice(2)}`, name, input }], stop_reason: 'tool_use' })

function tokenFor(id: number) {
  return jwt.sign({ id, username: `user${id}`, role: id === ADMIN ? 'admin' : 'member' }, process.env.JWT_SECRET as string, { expiresIn: '1h' })
}

async function call(method: string, p: string, opts: { as: number; body?: unknown; bearer?: boolean }) {
  const auth: Record<string, string> = opts.bearer ? { Authorization: `Bearer ${tokenFor(opts.as)}` } : { Cookie: `token=${tokenFor(opts.as)}` }
  const res = await realFetch(`${baseUrl}/api/agent-chat${p}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...auth },
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  })
  const text = await res.text()
  return { status: res.status, json: (text ? JSON.parse(text) : null) as Loose }
}

type Lane = { kind: 'main' } | { kind: 'thread'; id: number }
function ctx(userId = ALICE, slug = 'operator', lane: Lane = { kind: 'main' }) {
  return { userId, username: `user${userId}`, workspace: WS, agent: findAgent(slug)!, kbRoot: TMP_KB, connectors: { mail: null, calendar: null }, lane }
}

const GOOD = {
  outcome: 'I want a contact form on the website that emails sales.',
  title: 'Contact form on the website emails sales',
  brief: 'Add a contact form to the marketing site. Submissions email the sales inbox.',
  done_when: 'One open PR with CI green; submitting the form on the preview sends an email to sales.',
  criteria: [
    { criterion: 'The contact page shows name, email and message fields', type: 'visual', method: 'browser' },
    { criterion: 'A submission sends one email to the sales inbox' },
  ],
  children: [
    { title: 'Form page', brief: 'Build the page.', done_when: 'The page renders.', criteria: [{ criterion: 'The page renders on desktop' }] },
    { title: 'Email delivery', brief: 'Send the email.', done_when: 'An email arrives.', criteria: [{ criterion: 'One email per submission' }] },
  ],
}

async function propose(userId = ALICE, slug = 'operator', lane: Lane = { kind: 'main' }): Promise<number> {
  const r = (await runChatTool(ctx(userId, slug, lane) as Loose, 'propose_outcome', GOOD)) as Loose
  // The engine stores the tool row the chat renders the card from; do the same here.
  getDb()
    .prepare("INSERT INTO agent_chat_messages (user_id, agent_slug, role, content, tool_name, meta, thread_id) VALUES (?, ?, 'tool', ?, 'propose_outcome', ?, ?)")
    .run(userId, slug, r.summary, JSON.stringify({ ok: true, outcome_proposal_id: r.outcome_proposal_id }), lane.kind === 'thread' ? lane.id : null)
  return r.outcome_proposal_id
}

const revise = (id: number, args: Loose, userId = ALICE, slug = 'operator', lane: Lane = { kind: 'main' }) =>
  runChatTool(ctx(userId, slug, lane) as Loose, 'revise_proposed_outcome', { proposal_id: id, change_summary: 'Changed it', ...args }) as Promise<Loose>

const cardCount = () => (getDb().prepare('SELECT COUNT(*) AS n FROM objectives').get() as { n: number }).n
const proposalRows = () => getDb().prepare('SELECT id, status, revised_at, revision_count, revision_note, proposal_json FROM outcome_proposals ORDER BY id').all() as Loose[]
const chatRows = (userId = ALICE) => getDb().prepare('SELECT role, content, tool_name, meta, thread_id FROM agent_chat_messages WHERE user_id = ? ORDER BY id').all(userId).map((r: Loose) => ({ ...r, meta: r.meta ? JSON.parse(r.meta) : null })) as Loose[]
const view = (id: number, as = ALICE) => call('GET', `/outcome-proposals/${id}`, { as })

type ModelTurn = { role: string; content: unknown }
/** A model turn's words, whether the provider was sent a bare string or text blocks. */
function turnText(m: ModelTurn): string {
  if (typeof m.content === 'string') return m.content
  return (m.content as { type: string; text?: string }[]).map(b => b.text ?? '').join('')
}
const modelTurns = (i: number) => (JSON.parse(modelBodies[i]) as { messages: ModelTurn[] }).messages
/** The text of the last user turn the model was sent in request `i`. */
const lastUserText = (i: number): string => turnText([...modelTurns(i)].reverse().find(m => m.role === 'user')!)

beforeAll(async () => {
  if (fs.existsSync(TMP_DB)) fs.unlinkSync(TMP_DB)
  initDb()
  const db = getDb()
  db.prepare(`INSERT INTO users (id, username, password_hash, role) VALUES (?, 'user1', 'x', 'admin')`).run(ADMIN)
  db.prepare(`INSERT INTO users (id, username, password_hash, role) VALUES (?, 'user2', 'x', 'member')`).run(ALICE)
  db.prepare(`INSERT INTO users (id, username, password_hash, role) VALUES (?, 'user3', 'x', 'member')`).run(BOB)
  createWorkspace({ slug: WS, name: 'Growth', default_agent_pool: ['general'] })
  for (const u of [ALICE, BOB]) db.prepare(`INSERT INTO user_workspaces (user_id, workspace, role, objective_visibility) VALUES (?, ?, 'member', 'all')`).run(u, WS)
  for (const slug of ['operator', 'second']) grantBotWorkspace(slug, WS, 'user1')

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input)
    if (!url.includes('anthropic.com')) return realFetch(input as RequestInfo, init)
    modelBodies.push(String(init?.body ?? ''))
    const r = replies.length ? replies.shift() : textReply('ok')
    return new Response(JSON.stringify(r), { status: 200, headers: { 'Content-Type': 'application/json' } })
  }) as typeof fetch

  const app = express()
  app.use(express.json())
  app.use(cookieParser())
  app.use('/api/agent-chat', router)
  await new Promise<void>(resolve => { server = app.listen(0, () => resolve()) })
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw new Error('no address')
  baseUrl = `http://127.0.0.1:${addr.port}`
})

afterAll(async () => {
  globalThis.fetch = realFetch
  await new Promise<void>(resolve => server.close(() => resolve()))
  try { getDb().close() } catch { /* already closed */ }
  for (const s of ['', '-wal', '-shm']) { const f = `${TMP_DB}${s}`; if (fs.existsSync(f)) fs.unlinkSync(f) }
  fs.rmSync(TMP_KB, { recursive: true, force: true })
  fs.rmSync(TMP_AGENTS, { recursive: true, force: true })
})

beforeEach(() => {
  const db = getDb()
  for (const t of ['agent_chat_cards', 'bot_job_origins', 'idempotency_keys', 'outcome_proposals', 'outcome_rules', 'fanout_groups', 'agent_chat_messages', 'agent_chat_threads', 'agent_chat_turn_jobs']) {
    try { db.prepare(`DELETE FROM ${t}`).run() } catch { /* table not created yet */ }
  }
  db.prepare('DELETE FROM objectives').run()
  starts.length = 0
  modelBodies = []
  replies = []
})

describe('the revise tool comes with propose_outcome', () => {
  it('is offered to every bot that can propose, and the platform prompt says a reply is never approval', () => {
    const agent = findAgent('operator')!
    expect(toolSpecsFor(agent).map(s => s.function.name)).toContain('revise_proposed_outcome')
    const prompt = systemPromptFor(agent, { username: 'user2', now: new Date('2026-12-08T10:00:00Z'), connectors: [] })
    expect(prompt).toContain('revise_proposed_outcome')
    expect(prompt).toContain('never treat their reply as approval')
  })
})

describe('[c1] a reply is a turn in the same chat that carries the proposal', () => {
  it('hands the model the proposal id and its current content, the person\'s unsaved hand edits included', async () => {
    const id = await propose()
    const { json: before } = await view(id)
    expect(before).toMatchObject({ status: 'pending', can_reply: true, revised: null, thread_id: null })
    // The person retitled the card by hand and has not pressed Save.
    const edited = { ...before.proposal, card: { ...before.proposal.card, title: 'Website contact form (hand edited)' } }

    const r = await call('POST', '/agents/operator/messages', { as: ALICE, body: { text: 'drop part 1 and add a criterion about mobile', proposal_reply: { id, proposal: edited } } })
    expect([200, 202]).toContain(r.status)

    // The reply is the person's own message in the same chat, tagged with the proposal.
    const mine = chatRows().filter(m => m.role === 'user')
    expect(mine).toHaveLength(1)
    expect(mine[0]).toMatchObject({ content: 'drop part 1 and add a criterion about mobile', thread_id: null })
    expect(mine[0].meta.proposal_reply_id).toBe(id)

    // What the model was sent: the id, the content as it stands now, then the person's words.
    expect(modelBodies).toHaveLength(1)
    const sent = lastUserText(0)
    expect(sent).toContain(`proposal_id ${id}`)
    expect(sent).toContain('Website contact form (hand edited)')
    expect(sent).toContain('A submission sends one email to the sales inbox')
    expect(sent).toContain('Form page')
    expect(sent).toContain('NOT an approval')
    expect(sent.trimEnd().endsWith('drop part 1 and add a criterion about mobile')).toBe(true)
    // The stored message is only what the person typed.
    expect(mine[0].content).not.toContain('proposal_id')
    expect(cardCount()).toBe(0)
  })

  it('in later history the reply is one short label, not the whole proposal again', async () => {
    const id = await propose()
    await call('POST', '/agents/operator/messages', { as: ALICE, body: { text: 'make the title shorter', proposal_reply: { id } } })
    await call('POST', '/agents/operator/messages', { as: ALICE, body: { text: 'thanks' } })
    const earlier = modelTurns(1).map(turnText).find(t => t.includes('make the title shorter'))
    expect(earlier).toBe(`[Reply to proposed work ${id}]\nmake the title shorter`)
  })

  it('needs words, the signed-in browser, and a proposal of this chat', async () => {
    const id = await propose()
    expect((await call('POST', '/agents/operator/messages', { as: ALICE, bearer: true, body: { text: 'change it', proposal_reply: { id } } })).status).toBe(403)
    expect((await call('POST', '/agents/operator/messages', { as: ALICE, body: { text: '', proposal_reply: { id } } })).status).toBe(400)
    // Someone else's proposal reads as missing; another bot's chat and another lane are refused.
    expect((await call('POST', '/agents/operator/messages', { as: BOB, body: { text: 'change it', proposal_reply: { id } } })).status).toBe(404)
    const other = await call('POST', '/agents/second/messages', { as: ALICE, body: { text: 'change it', proposal_reply: { id } } })
    expect(other.status).toBe(409)
    expect(other.json).toMatchObject({ code: 'proposal_wrong_chat' })
    const side = createThread(ALICE, 'operator', 'Side')
    const lane = await call('POST', '/agents/operator/messages', { as: ALICE, body: { text: 'change it', thread_id: side.id, proposal_reply: { id } } })
    expect(lane.status).toBe(409)
    expect(lane.json.error).toMatch(/different chat/)
    // Nothing was stored or run for any refused reply.
    expect(chatRows().filter(m => m.role === 'user')).toHaveLength(0)
    expect(chatRows(BOB)).toHaveLength(0)
    expect(modelBodies).toHaveLength(0)
  })
})

describe('[c2][c3] the bot revises the same proposal in place', () => {
  it('updates the one proposal row, marks it revised, adds no second proposal card, and keeps hand edits it was not asked to change', async () => {
    const id = await propose()
    const { json: before } = await view(id)
    const edited = {
      ...before.proposal,
      card: { ...before.proposal.card, title: 'Website contact form (hand edited)', done_when: 'Hand-written done bar: a test submission reaches sales.' },
    }
    replies = [
      toolCall('revise_proposed_outcome', {
        proposal_id: id,
        change_summary: 'Dropped part 1 and added a criterion about mobile',
        criteria: [...before.proposal.card.criteria, { criterion: 'The form is usable on a 390px wide phone', type: 'visual', method: 'browser' }],
        children: [before.proposal.children[1]],
      }),
      textReply('Dropped part 1 and added a mobile criterion. It is still waiting for your approval.'),
    ]
    const r = await call('POST', '/agents/operator/messages', { as: ALICE, body: { text: 'drop part 1 and add a criterion about mobile', proposal_reply: { id, proposal: edited } } })
    expect(r.status).toBe(200)

    // ONE proposal row, the same id, still pending, marked revised with the bot's line.
    const rows = proposalRows()
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ id, status: 'pending', revision_count: 1, revision_note: 'Dropped part 1 and added a criterion about mobile' })
    expect(rows[0].revised_at).toBeTruthy()

    const { json: after } = await view(id)
    expect(after.revised).toMatchObject({ count: 1, note: 'Dropped part 1 and added a criterion about mobile' })
    expect(after.status).toBe('pending')
    // What the reply asked for.
    expect(after.proposal.children.map((c: Loose) => c.title)).toEqual(['Email delivery'])
    expect(after.proposal.card.criteria.map((c: Loose) => c.criterion)).toContain('The form is usable on a 390px wide phone')
    expect(after.proposal.card.criteria).toHaveLength(3)
    // [c3] What the person typed by hand and the reply did not mention is kept.
    expect(after.proposal.card.title).toBe('Website contact form (hand edited)')
    expect(after.proposal.card.done_when).toBe('Hand-written done bar: a test submission reaches sales.')
    expect(after.proposal.card.brief).toBe(GOOD.brief)
    expect(after.proposal.outcome).toBe(GOOD.outcome)

    // The chat: exactly one row renders a proposal card (the original); the
    // revision is a tool line pointing at the same proposal, with the bot's summary.
    const chat = chatRows()
    expect(chat.filter(m => typeof m.meta?.outcome_proposal_id === 'number')).toHaveLength(1)
    const line = chat.find(m => m.tool_name === 'revise_proposed_outcome')!
    expect(line.meta).toMatchObject({ ok: true, outcome_proposal_revised_id: id })
    expect(line.meta.outcome_proposal_id).toBeUndefined()
    expect(line.content).toBe('Revised the proposed work: Dropped part 1 and added a criterion about mobile')
    // The person's reply and the bot's answer are both in the chat.
    expect(chat.find(m => m.role === 'user')!.content).toBe('drop part 1 and add a criterion about mobile')
    expect(chat.find(m => m.role === 'assistant')!.content).toMatch(/still waiting for your approval/)
  })

  it('a second revision counts up on the same row', async () => {
    const id = await propose()
    await revise(id, { title: 'First new title' })
    const r = await revise(id, { title: 'Second new title', change_summary: 'Retitled again' })
    expect(r.result).toMatchObject({ proposal_id: id, revised: true, revision: 2, status: 'pending', changed_fields: ['title'] })
    expect(proposalRows()).toHaveLength(1)
    expect((await view(id)).json).toMatchObject({ revised: { count: 2, note: 'Retitled again' } })
  })

  it('refuses a revision that drops the definition of done, or changes nothing', async () => {
    const id = await propose()
    await expect(revise(id, { criteria: [] })).rejects.toThrow(/acceptance criterion/)
    await expect(revise(id, {})).rejects.toThrow(/No change was given/)
    await expect(runChatTool(ctx() as Loose, 'revise_proposed_outcome', { proposal_id: id, title: 'x' })).rejects.toThrow(/change_summary is required/)
    expect(proposalRows()[0]).toMatchObject({ revision_count: null, revised_at: null })
  })
})

describe('[c4] a reply or a revision files nothing and starts nothing', () => {
  it('leaves the board with no card until the person presses Approve and start', async () => {
    const id = await propose()
    replies = [
      toolCall('revise_proposed_outcome', { proposal_id: id, change_summary: 'Made it one card', children: [] }),
      textReply('Done. Approve it when you are ready.'),
    ]
    // The person's reply even says "approved": words are never the approval.
    const r = await call('POST', '/agents/operator/messages', { as: ALICE, body: { text: 'approved, go ahead and start it, but make it one card', proposal_reply: { id } } })
    expect(r.status).toBe(200)
    expect(chatRows().some(m => m.tool_name === 'revise_proposed_outcome' && m.meta?.ok === true)).toBe(true)

    expect(cardCount()).toBe(0)
    expect(starts).toEqual([])
    expect(proposalRows()[0]).toMatchObject({ status: 'pending', revision_count: 1 })
    const { json: pending } = await view(id)
    expect(pending).toMatchObject({ status: 'pending', card_id: null, child_ids: [], cards: [] })

    // Only the person's own click files the (revised) work and starts it.
    const ok = await call('POST', `/outcome-proposals/${id}/approve`, { as: ALICE, body: {} })
    expect(ok.status).toBe(200)
    expect(ok.json).toMatchObject({ status: 'approved' })
    expect(cardCount()).toBe(1)
    expect(starts).toEqual([ok.json.card_id])
  })

  it('the revise tool is refused in a wake, where there is no person to approve', async () => {
    const id = await propose()
    await expect(runChatTool({ ...ctx(), cardWake: { objectiveId: 1 } } as Loose, 'revise_proposed_outcome', { proposal_id: id, change_summary: 'x', title: 'y' })).rejects.toBeInstanceOf(ToolUseError)
    await expect(runChatTool({ ...ctx(), botWake: true } as Loose, 'revise_proposed_outcome', { proposal_id: id, change_summary: 'x', title: 'y' })).rejects.toThrow(/only for a chat with the person/)
    expect(proposalRows()[0].revision_count).toBeNull()
  })
})

describe('[c5] an approved or discarded proposal cannot be replied to or revised', () => {
  it('refuses both with a clear reason once approved, and the view says no reply', async () => {
    const id = await propose()
    expect((await call('POST', `/outcome-proposals/${id}/approve`, { as: ALICE, body: {} })).status).toBe(200)
    const cardsAfterApprove = cardCount()
    const json = proposalRows()[0].proposal_json

    await expect(revise(id, { title: 'Too late' })).rejects.toBeInstanceOf(ToolUseError)
    await expect(revise(id, { title: 'Too late' })).rejects.toThrow(/already approved and its cards are filed, so it can no longer be changed/)
    const reply = await call('POST', '/agents/operator/messages', { as: ALICE, body: { text: 'change the title', proposal_reply: { id } } })
    expect(reply.status).toBe(409)
    expect(reply.json).toMatchObject({ code: 'proposal_not_pending' })
    expect(reply.json.error).toMatch(/already approved/)

    expect((await view(id)).json).toMatchObject({ status: 'approved', can_reply: false, can_edit: false, revised: null })
    expect(proposalRows()[0].proposal_json).toBe(json)
    expect(cardCount()).toBe(cardsAfterApprove)
    expect(chatRows().filter(m => m.role === 'user')).toHaveLength(0)
    expect(modelBodies).toHaveLength(0)
  })

  it('refuses both with a clear reason once discarded', async () => {
    const id = await propose()
    expect((await call('POST', `/outcome-proposals/${id}/discard`, { as: ALICE })).status).toBe(200)
    await expect(revise(id, { title: 'Too late' })).rejects.toThrow(/was discarded, so it can no longer be changed/)
    const reply = await call('POST', '/agents/operator/messages', { as: ALICE, body: { text: 'bring it back', proposal_reply: { id } } })
    expect(reply.status).toBe(409)
    expect(reply.json.error).toMatch(/was discarded/)
    expect((await view(id)).json).toMatchObject({ status: 'discarded', can_reply: false })
    expect(proposalRows()[0]).toMatchObject({ status: 'discarded', revision_count: null })
    expect(cardCount()).toBe(0)
  })
})

describe('[c6] only the bot that made it, in the chat it made it in', () => {
  it('refuses another bot, another chat lane, another person and a missing proposal; the owner bot in its own chat succeeds', async () => {
    const id = await propose(ALICE, 'operator', { kind: 'main' })
    const before = proposalRows()[0].proposal_json

    // Another bot, same person, same lane.
    await expect(revise(id, { title: 'Hijacked' }, ALICE, 'second')).rejects.toThrow(/made by a different agent/)
    // The same bot in another chat lane (a side thread).
    const side = createThread(ALICE, 'operator', 'Side')
    await expect(revise(id, { title: 'Hijacked' }, ALICE, 'operator', { kind: 'thread', id: side.id })).rejects.toThrow(/made in a different chat/)
    // The same bot chatting with another person: reads as missing.
    await expect(revise(id, { title: 'Hijacked' }, BOB, 'operator')).rejects.toThrow(/was not found in this chat/)
    await expect(revise(999999, { title: 'Hijacked' })).rejects.toThrow(/was not found in this chat/)
    for (const attempt of [() => revise(id, { title: 'Hijacked' }, ALICE, 'second'), () => revise(id, { title: 'Hijacked' }, BOB, 'operator')]) {
      await expect(attempt()).rejects.toBeInstanceOf(ToolUseError)
    }
    expect(proposalRows()[0]).toMatchObject({ proposal_json: before, revision_count: null })

    // A proposal made in a side thread is revised there, not from the main chat.
    const inSide = await propose(ALICE, 'operator', { kind: 'thread', id: side.id })
    await expect(revise(inSide, { title: 'From main' })).rejects.toThrow(/made in a different chat/)
    const ok = await revise(inSide, { title: 'Retitled in its own thread' }, ALICE, 'operator', { kind: 'thread', id: side.id })
    expect(ok.outcome_proposal_revised_id).toBe(inSide)

    // And the owner bot, in its own chat, for its own person.
    const mine = await revise(id, { title: 'Retitled by its own bot' })
    expect(mine.result).toMatchObject({ proposal_id: id, revised: true })
    expect((await view(id)).json.proposal.card.title).toBe('Retitled by its own bot')
    expect(cardCount()).toBe(0)
  })
})
