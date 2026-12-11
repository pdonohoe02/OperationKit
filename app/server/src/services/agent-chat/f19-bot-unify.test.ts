import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

/*
 * F19 (obj 902483, audit 2026-12-06): one rule, one builder, no lost answers.
 *
 *   A. ONE WORKSPACE RULE   botWorkspacesFor(person, bot) is the only "person ∩ bot"
 *                           rule. Every caller that used to carry its own copy — the
 *                           chat tools (kbWorkspacesForChat / botWorkspacesForPerson),
 *                           bot messaging, High Agency wake options, the bot Work
 *                           view, and the chat workspace pick — gives the same answer
 *                           for an admin and for a member.
 *   B. ONE TURN BUILDER     a chat turn, a card wake and a bot-to-bot wake send the
 *                           model the same base system prompt and the same tools
 *                           (the wakes only ADD their own rules / own-card tools).
 *                           Proven through the three real entry points, with only
 *                           the provider's HTTP call stubbed.
 *   C. ANSWERS SURVIVE      a queued `decision_answered` wake is not overwritten by a
 *                           later card event, and the owner's answer still reaches
 *                           the bot's brief.
 */
process.env.JWT_SECRET = 'test-secret-f19-bot-unify-xxxxxx'
process.env.SECRETS_MASTER_KEY = Buffer.alloc(32, 19).toString('base64')
const TMP_DB = path.join(os.tmpdir(), `cc-f19-bot-unify-${process.pid}-${Date.now()}.db`)
process.env.DB_PATH = TMP_DB
const TMP_AGENTS = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-f19-agents-'))
const TMP_KB = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-f19-kb-'))
process.env.AGENT_FILES_DIR = TMP_AGENTS
process.env.KNOWLEDGE_BASE_DIR = TMP_KB
process.env.AGENT_CHAT_BUILTINS = '0'

const { initDb, getDb } = await import('../../db/index.js')
const { findAgent, runTurn, workspaceFor } = await import('./engine.js')
const { botWorkspacesForPerson, kbWorkspacesForChat, runChatTool } = await import('./tools.js')
const { resolveConnectors } = await import('./connectors.js')
const { botWorkspacesFor, grantBotWorkspace, personWorkspaces, HIGH_AGENCY_PREFIX, highAgencyRoutineSlug } = await import('./bot-workspaces.js')
const { botViewScope } = await import('./bot-work.js')
const { workspaceOptions, routineNameFor } = await import('./high-agency.js')
const { drainBotMessages } = await import('./bot-wake.js')
const { clearInstalledChatBotCache } = await import('../bots/card-owner.js')
const routing = await import('./card-wake-routing.js')
const wakes = await import('./card-wakes.js')
const { cardWakeToolSpecs } = await import('./card-wake-tools.js')
const { raiseDecision, recordChoice, setOutcome } = await import('../decisions.js')

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = any
type Seen = { body: Loose }

const ADMIN = 1 // admin, member of growth only
const ALICE = 2 // member of growth + other
const BOB = 3 // member of other only
const ENV = { ...process.env, ANTHROPIC_API_KEY: 'k', AGENT_CHAT_PROVIDER: 'anthropic' } as NodeJS.ProcessEnv

const textReply = (t: string) => ({ content: [{ type: 'text', text: t }] })
function scripted(seen: Seen[], replies: unknown[]) {
  let i = 0
  return (async (_url: string, init: RequestInit) => {
    seen.push({ body: JSON.parse(String(init.body)) })
    const r = replies[Math.min(i++, replies.length - 1)]
    return new Response(JSON.stringify(r), { status: 200, headers: { 'Content-Type': 'application/json' } })
  }) as unknown as typeof fetch
}
const systemText = (s: Seen): string =>
  typeof s.body.system === 'string' ? s.body.system : (s.body.system as Loose[]).map(b => b.text).join('')
const toolNames = (s: Seen): string[] => ((s.body.tools ?? []) as Loose[]).map(t => t.name).sort()
const one = (sql: string, ...params: unknown[]) => getDb().prepare(sql).get(...params) as Loose
const rows = (sql: string, ...params: unknown[]) => getDb().prepare(sql).all(...params) as Loose[]

function writeBot(slug: string, name: string, tools: string) {
  fs.mkdirSync(path.join(TMP_AGENTS, slug), { recursive: true })
  fs.writeFileSync(path.join(TMP_AGENTS, slug, 'agent.yaml'), `name: ${name}\nsystem_prompt: You are ${name}.\nknowledge_folders: []\ntools: ${tools}\nversion: 1.0.0\nauthor: Test\n`)
}

beforeAll(() => {
  if (fs.existsSync(TMP_DB)) fs.unlinkSync(TMP_DB)
  initDb()
  const db = getDb()
  for (const [id, name, role] of [[ADMIN, 'operator', 'admin'], [ALICE, 'alice', 'member'], [BOB, 'bob', 'member']] as const) {
    db.prepare(`INSERT INTO users (id, username, password_hash, role) VALUES (?, ?, 'x', ?)`).run(id, name, role)
  }
  for (const ws of ['growth', 'other', 'quiet', 'old', 'gone', 'operationkit']) db.prepare('INSERT OR IGNORE INTO workspaces (slug, name) VALUES (?, ?)').run(ws, ws)
  db.prepare("UPDATE workspaces SET archived = 1 WHERE slug = 'old'").run()
  db.prepare("UPDATE workspaces SET deleted_at = datetime('now'), archived = 1 WHERE slug = 'gone'").run()
  const member = db.prepare(`INSERT INTO user_workspaces (user_id, workspace, role, objective_visibility) VALUES (?, ?, 'member', 'all')`)
  member.run(ADMIN, 'growth')
  member.run(ADMIN, 'operationkit')
  member.run(ALICE, 'growth')
  member.run(ALICE, 'other')
  member.run(ALICE, 'gone') // a membership in a deleted workspace is no workspace
  member.run(BOB, 'other')

  // restricted: granted growth, quiet, old (archived) and gone (deleted after the grant row)
  writeBot('rbot', 'R Bot', '[list_objectives]')
  // unrestricted: a bot that predates access lists
  writeBot('ubot', 'U Bot', '[list_objectives]')
  // the parity bots
  writeBot('dev-bot', 'Dev Bot', '[list_objectives, get_objective, board_briefing, bot_messages]')
  writeBot('pal', 'Pal', '[bot_messages]')
  clearInstalledChatBotCache()

  for (const ws of ['growth', 'quiet', 'old']) grantBotWorkspace('rbot', ws, 'test')
  db.prepare("INSERT INTO agent_chat_bot_workspaces (slug, workspace, granted_by, granted_at) VALUES ('rbot', 'gone', 'test', datetime('now'))").run()
  db.prepare("INSERT INTO agent_chat_bot_access (slug, mode, updated_by, updated_at) VALUES ('ubot', 'unrestricted', 'seed', datetime('now'))").run()
  grantBotWorkspace('dev-bot', 'operationkit', 'test')
  grantBotWorkspace('pal', 'operationkit', 'test')
})

afterAll(() => {
  try { getDb().close() } catch { /* already closed */ }
  for (const s of ['', '-wal', '-shm']) { const f = `${TMP_DB}${s}`; if (fs.existsSync(f)) fs.unlinkSync(f) }
  fs.rmSync(TMP_AGENTS, { recursive: true, force: true })
  fs.rmSync(TMP_KB, { recursive: true, force: true })
})

// ── A ──────────────────────────────────────────────────────────────────────

describe('A. one person ∩ bot workspace rule (botWorkspacesFor)', () => {
  const role = (id: number) => (id === ADMIN ? 'admin' : 'member')

  it('states the rule: admin = every live workspace, member = memberships, deleted never, ∩ the bot list', () => {
    expect(personWorkspaces(ADMIN)).toEqual(['growth', 'old', 'operationkit', 'other', 'quiet'])
    expect(personWorkspaces(ALICE)).toEqual(['growth', 'other'])
    expect(personWorkspaces(999)).toEqual([])
    expect(botWorkspacesFor(ADMIN, 'rbot')).toEqual(['growth', 'old', 'quiet'])
    expect(botWorkspacesFor(ALICE, 'rbot')).toEqual(['growth'])
    expect(botWorkspacesFor(BOB, 'rbot')).toEqual([])
    expect(botWorkspacesFor(ADMIN, 'ubot')).toEqual(['growth', 'old', 'operationkit', 'other', 'quiet'])
    expect(botWorkspacesFor(ALICE, 'ubot')).toEqual(['growth', 'other'])
    // ownFirst keeps the same set, the person's own memberships first.
    expect(botWorkspacesFor(ADMIN, 'rbot', { ownFirst: true })).toEqual(['growth', 'old', 'quiet'])
    expect(botWorkspacesFor({ id: ADMIN, role: 'admin' }, 'rbot')).toEqual(botWorkspacesFor(ADMIN, 'rbot'))
  })

  for (const [who, id] of [['admin', ADMIN], ['member alice', ALICE], ['member bob', BOB]] as const) {
    for (const slug of ['rbot', 'ubot']) {
      it(`${who} + ${slug}: all five callers agree with botWorkspacesFor`, async () => {
        const want = botWorkspacesFor(id, slug)
        const sorted = (xs: string[] | null) => (xs ? [...xs].sort() : xs)
        // 1. chat tools (tools.ts): the knowledge-folder remap and the prompt's list
        expect(kbWorkspacesForChat(id, slug)).toEqual(want)
        expect(botWorkspacesForPerson(id, slug)).toEqual(slug === 'ubot' ? null : want)
        // 2. bot Work view (bot-work.ts)
        expect(botViewScope(getDb(), slug, { id, role: role(id) }).workspaces).toEqual(want)
        // 3. High Agency wake options (high-agency.ts): same set, own memberships first
        expect(sorted(workspaceOptions(id, slug))).toEqual(sorted(want))
        // 4. the chat workspace pick (engine.ts): the first shared workspace, own first
        if (slug === 'rbot') expect(workspaceFor(id, slug)).toBe(botWorkspacesFor(id, slug, { ownFirst: true })[0] ?? '')
        // 5. bot messaging (bot-messaging.ts / bot-wake.ts): the bot's threads are listed in exactly those workspaces
        const db = getDb()
        db.prepare('DELETE FROM bot_conversations').run()
        for (const ws of ['growth', 'other', 'quiet', 'old', 'gone', 'operationkit']) {
          db.prepare("INSERT INTO bot_conversations (workspace, initiator_slug, recipient_slug, started_by_user_id) VALUES (?, ?, 'pal', ?)").run(ws, slug, id)
        }
        const ctx = { userId: id, username: 'x', workspace: '', agent: { ...findAgent(slug, ENV)!, tools: ['bot_messages'] }, kbRoot: TMP_KB, connectors: resolveConnectors({ demo: false }) }
        const listed = await runChatTool(ctx as Loose, 'list_bot_conversations', {})
        expect(((listed.result as Loose).conversations as Loose[]).map(c => c.workspace).sort()).toEqual([...want].sort())
      })
    }
  }

  it('an admin is offered the same wake workspaces as chat reaches (the drift the audit found)', () => {
    // Before: workspaceOptions gave the admin only their memberships ∩ bot = [growth];
    // chat already reached every workspace the bot is granted.
    expect(workspaceOptions(ADMIN, 'rbot')).toEqual(['growth', 'old', 'quiet'])
    expect(workspaceOptions(ADMIN, 'rbot')[0]).toBe('growth') // the default is still one of theirs
  })

  it('the High Agency routine name is built and parsed through one prefix', () => {
    expect(HIGH_AGENCY_PREFIX).toBe('high-agency:')
    expect(routineNameFor('dev-bot')).toBe('high-agency:dev-bot')
    expect(highAgencyRoutineSlug(routineNameFor('dev-bot'))).toBe('dev-bot')
  })
})

// ── B ──────────────────────────────────────────────────────────────────────

describe('B. one turn builder: chat, card wake and bot-to-bot wake get the same base prompt and tools', () => {
  beforeEach(() => {
    const db = getDb()
    for (const t of ['bot_card_wakes', 'bot_card_wake_self_actions', 'agent_chat_messages', 'agent_chat_threads', 'bot_messages', 'bot_conversations', 'decisions']) db.prepare(`DELETE FROM ${t}`).run()
    db.prepare("DELETE FROM settings WHERE key LIKE 'bot_card_wake%'").run()
  })

  it('the three real entry points send the same base system prompt and the same tools', async () => {
    const clock = new Date(Date.now() + 120_000)
    const now = () => clock
    const agent = { ...findAgent('dev-bot', ENV)!, provider: 'anthropic' as const }

    // The bot owns one card, so every prompt carries the same "cards you own" block.
    const card = Number(getDb().prepare(
      `INSERT INTO objectives (title, description, agent_context, workspace, created_by, status, owner_bot, origin) VALUES ('Fix it', 'd', 'general', 'operationkit', ?, 'review', 'Dev Bot', 'manual')`,
    ).run(ADMIN).lastInsertRowid)

    // 1. a chat turn
    const chat: Seen[] = []
    await runTurn({ userId: ADMIN, username: 'operator', agent, text: 'hello', env: ENV, now, deps: { fetch: scripted(chat, [textReply('hi')]) } })
    expect(chat).toHaveLength(1)

    // 2. a card wake (chat tool scope, the default)
    routing.enqueueCardWake(getDb(), { event_id: 'f19-parity', slug: 'dev-bot', objective_id: card, workspace: 'operationkit', user_id: ADMIN, source_event_id: null, need_kind: 'review', need_why: 'needs a look' }, new Date())
    const wake: Seen[] = []
    expect(await wakes.drainCardWakes({ env: ENV, deps: { fetch: scripted(wake, [textReply('looked')]) }, now })).toBe(1)

    // 3. a bot-to-bot wake (Pal messages Dev Bot, acting for the admin)
    const palCtx = { userId: ADMIN, username: 'operator', workspace: 'operationkit', agent: findAgent('pal', ENV)!, kbRoot: TMP_KB, connectors: resolveConnectors({ demo: false }) }
    await runChatTool(palCtx as Loose, 'message_bot', { to: 'dev-bot', text: 'ping', workspace: 'operationkit' })
    const bot: Seen[] = []
    expect((await drainBotMessages({ env: ENV, now, deps: { fetch: scripted(bot, [textReply('pong')]) } })).delivered).toBe(1)

    // obj 902599: every turn ENDS with its own tool list ("Your tools in this turn: …");
    // the shared base is everything before it.
    const toolsLine = /\n- Your tools in this turn: [^\n]*$/
    for (const seen of [chat, wake, bot]) expect(systemText(seen[0])).toMatch(toolsLine)
    const base = systemText(chat[0]).replace(toolsLine, '')
    expect(base).toContain('You are Dev Bot.')
    // The wakes send the SAME base prompt; only their own rules follow it.
    expect(systemText(wake[0]).startsWith(`${base}\n`)).toBe(true)
    expect(systemText(bot[0]).startsWith(`${base}\n`)).toBe(true)
    expect(systemText(wake[0]).length).toBeGreaterThan(base.length + 1)
    expect(systemText(bot[0]).length).toBeGreaterThan(base.length + 1)

    // Same tools: the bot-to-bot wake exactly the chat set; the card wake that set
    // plus its own-card tools, nothing else.
    const chatTools = toolNames(chat[0])
    expect(chatTools).toEqual(expect.arrayContaining(['list_objectives', 'get_objective', 'board_briefing', 'message_bot']))
    expect(toolNames(bot[0])).toEqual(chatTools)
    const own = cardWakeToolSpecs().map(t => t.function.name)
    expect(toolNames(wake[0])).toEqual([...new Set([...chatTools, ...own])].sort())
  })
})

// ── C ──────────────────────────────────────────────────────────────────────

describe('C. a decision_answered wake is not clobbered by later card events', () => {
  const BRIEFING = {
    context: 'The fix is ready. Two ways to ship it.',
    question: 'Ship the fix today?',
    options: [
      { key: 'A', label: 'Ship today', pros: ['Live sooner'], cons: ['No second look'], next: 'I merge it.' },
      { key: 'B', label: 'Hold', pros: ['Second look'], cons: ['Later'], next: 'I wait.' },
    ],
    recommended: 'A',
    recommended_why: 'It is small.',
  }
  const enqueue = (card: number, eventId: string, kind: string, sourceEventId: number | null) =>
    routing.enqueueCardWake(getDb(), { event_id: eventId, slug: 'dev-bot', objective_id: card, workspace: 'operationkit', user_id: ADMIN, source_event_id: sourceEventId, need_kind: kind, need_why: `why ${kind}` }, new Date())
  const newCard = (status = 'done') => Number(getDb().prepare(
    `INSERT INTO objectives (title, description, agent_context, workspace, created_by, status, owner_bot, origin) VALUES ('Ship it', 'd', 'general', 'operationkit', ?, ?, 'Dev Bot', 'manual')`,
  ).run(ADMIN, status).lastInsertRowid)
  const wakesFor = (card: number) => rows('SELECT id, need_kind, source_event_id, status, skip_reason FROM bot_card_wakes WHERE objective_id = ? ORDER BY id', card)

  beforeEach(() => {
    const db = getDb()
    for (const t of ['bot_card_wakes', 'bot_card_wake_self_actions', 'agent_chat_messages', 'agent_chat_threads', 'decisions']) db.prepare(`DELETE FROM ${t}`).run()
    db.prepare("DELETE FROM settings WHERE key LIKE 'bot_card_wake%'").run()
  })

  it('a later card event queues its own wake and leaves the answer wake as it was', () => {
    const card = newCard()
    const answer = enqueue(card, 'c-ans', 'decision_answered', 4242)!
    expect(answer.status).toBe('pending')
    const later = enqueue(card, 'c-status', 'review', 9001)!
    expect(later.status).toBe('pending') // not "coalesced" into the answer
    const again = enqueue(card, 'c-status-2', 'completed', 9002)!
    expect(again).toMatchObject({ status: 'skipped', skip_reason: expect.stringContaining(`coalesced: wake #${later.id}`) })
    expect(wakesFor(card).filter(w => w.status === 'pending')).toEqual([
      expect.objectContaining({ id: answer.id, need_kind: 'decision_answered', source_event_id: 4242 }),
      expect.objectContaining({ id: later.id, need_kind: 'completed', source_event_id: 9002 }),
    ])
  })

  it('a second answer never overwrites the first, and an answer never swallows a queued event', () => {
    const card = newCard()
    const plain = enqueue(card, 'p-1', 'review', 1)!
    const first = enqueue(card, 'p-ans-1', 'decision_answered', 501)!
    const second = enqueue(card, 'p-ans-2', 'decision_answered', 502)!
    expect([plain.status, first.status, second.status]).toEqual(['pending', 'pending', 'pending'])
    expect(wakesFor(card).map(w => [w.need_kind, w.source_event_id])).toEqual([
      ['review', 1], ['decision_answered', 501], ['decision_answered', 502],
    ])
  })

  it('end to end: the owner\'s answer still reaches the bot when a status event lands after it', async () => {
    const card = newCard('done')
    wakes.enqueueDecisionCardWakes(new Date(Date.now() - 5000)) // anchor the cursor
    const r = raiseDecision(getDb(), { objective_id: card, workspace: 'operationkit', source: 'worker', briefing: BRIEFING }) as Loose
    getDb().prepare('DELETE FROM bot_card_wakes').run()
    recordChoice(getDb(), r.decision.id, { choice: 'A', by: 'operator' })
    setOutcome(getDb(), r.decision.id, 'card_done', 'Recorded; the card had finished.')
    expect(wakes.enqueueDecisionCardWakes()).toBe(1)
    // A later card event for the same bot and card, while the answer wake is still queued.
    enqueue(card, 'e2e-status', 'completed', null)
    const pending = wakesFor(card).filter(w => w.status === 'pending')
    expect(pending.map(w => w.need_kind)).toEqual(['decision_answered', 'completed'])
    expect(one('SELECT source_event_id FROM bot_card_wakes WHERE id = ?', pending[0].id).source_event_id).toBe(r.decision.id)

    const seen: Seen[] = []
    expect(await wakes.drainCardWakes({ env: ENV, deps: { fetch: scripted(seen, [textReply('Acting on your answer.')]) }, now: () => new Date(Date.now() + 120_000) })).toBe(1)
    expect(seen).toHaveLength(1) // one turn answers both
    const brief = String(seen[0].body.messages[0].content?.[0]?.text ?? seen[0].body.messages[0].content)
    expect(brief).toContain('Answer: A')
    expect(wakesFor(card).every(w => w.status === 'done')).toBe(true)
  })
})
