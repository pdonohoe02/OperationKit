/**
 * obj 902785 — Stop echoing answered decisions as full chat messages.
 *
 * Verifies:
 *   1. `deliveryChatText` and `deliverDecisionToBot` post a short single-line
 *      acknowledgment (no question, no option list, no "Do this next:" block),
 *      while `takePendingAnswersBlock` still hands the full follow-up to the
 *      bot's next worker session.
 *   2. `deliverDecisionToChat` posts only the single-line chat-action prompt
 *      without the full `decisionFollowUpText` echo block.
 *   3. `assistantContentForModel` re-attaches full decision context from the
 *      `decisions` table in memory for the LLM (so typing "merge" / "deploy"
 *      keeps full context) without duplicating legacy multi-line rows.
 *   4. Existing legacy multi-line echo rows in `agent_chat_messages` are left
 *      untouched.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-decision-902785-'))
process.env.DB_PATH = path.join(TMP, 'db.sqlite')
process.env.JWT_SECRET = 'test-secret-902785'
process.env.TRANSCRIPT_DIR = TMP
const TMP_AGENTS = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-decision-902785-agents-'))
process.env.AGENT_FILES_DIR = TMP_AGENTS
process.env.AGENT_CHAT_BUILTINS = '0'
process.env.AGENT_CHAT_PROVIDER = 'demo'

vi.mock('node-pty', () => ({ spawn: vi.fn(), default: { spawn: vi.fn() } }))

const { getDb, initDb } = await import('../db/index.js')
const { raiseDecision, recordChoice } = await import('./decisions.js')
const { deliveryChatText, deliverDecisionToBot, deliverDecisionToChat, takePendingAnswersBlock } = await import('./decision-delivery.js')
const { assistantContentForModel } = await import('./agent-chat/engine.js')
const { clearInstalledChatBotCache } = await import('./bots/card-owner.js')
const { createWorkspace } = await import('./workspaces.js')
const { DENY_CHOICE, OWN_ANSWER_CHOICE } = await import('@operationkit/shared')

const WS = 'operationkit'
const BOT = 'example-cto'
const OWNER = 1

const briefing = {
  context: 'PR 1588 passed CI and AI review.',
  question: 'Should we merge PR 1588 now?',
  options: [
    { key: 'A', label: 'Merge PR 1588', pros: ['Ships fix'], cons: ['None'], next: 'You type merge in this chat and I merge PR 1588.' },
    { key: 'B', label: 'Hold for tomorrow', pros: ['More soak time'], cons: ['Fix waits'], next: 'I hold PR 1588 until tomorrow.' },
  ],
  recommended: 'A',
  recommended_why: 'Green checks and small diff.',
}

beforeAll(() => {
  fs.mkdirSync(path.join(TMP_AGENTS, BOT), { recursive: true })
  fs.writeFileSync(
    path.join(TMP_AGENTS, BOT, 'agent.yaml'),
    'name: Example CTO\nsystem_prompt: You are CTO.\nknowledge_folders: []\ntools: [get_objective]\nversion: 1.0.0\nauthor: Test\n',
  )
  clearInstalledChatBotCache()
  initDb()
  const db = getDb()
  db.prepare(`INSERT INTO users (id, username, password_hash, role) VALUES (?, 'operator', 'x', 'admin')`).run(OWNER)
  createWorkspace({ slug: WS, name: 'Operation Kit', default_agent_pool: ['general'] })
})

afterAll(() => {
  fs.rmSync(TMP, { recursive: true, force: true })
  fs.rmSync(TMP_AGENTS, { recursive: true, force: true })
})

describe('obj 902785: short one-line decision chat acknowledgments', () => {
  it('deliveryChatText formats option, deny and own-answer choices as one clean line', () => {
    const db = getDb()
    const cardId = Number(db.prepare(`INSERT INTO objectives (title, agent_context, workspace, created_by, status) VALUES ('Ship PR 1588', ?, ?, ?, 'done')`).run(BOT, WS, OWNER).lastInsertRowid)
    const r = raiseDecision(db, { objective_id: cardId, workspace: WS, source: 'worker', agent_slug: BOT, briefing })
    if (!r.ok) throw new Error(r.errors.join('; '))

    const opted = recordChoice(db, r.decision.id, { choice: 'A', by: 'operator', note: 'looks good' })
    const lineA = deliveryChatText({ decision: opted })
    expect(lineA).toBe(`Decision #${opted.id} answered: Merge PR 1588 (card #${cardId})`)
    expect(lineA).not.toContain('\n')
    expect(lineA).not.toContain(briefing.question)
    expect(lineA).not.toContain('Do this next:')

    expect(deliveryChatText({ decision: { ...opted, chosen: DENY_CHOICE } })).toBe(`Decision #${opted.id} answered: Denied (card #${cardId})`)
    const ownLine = deliveryChatText({ decision: { ...opted, chosen: OWN_ANSWER_CHOICE, decision_note: 'Merge PR 1588\nafter standup' } })
    expect(ownLine).toBe(`Decision #${opted.id} answered: “Merge PR 1588 after standup” (card #${cardId})`)
    expect(ownLine).not.toContain('\n')
  })

  it('deliverDecisionToBot & deliverDecisionToChat leave legacy echo rows intact and only write one-line notes', () => {
    const db = getDb()
    const legacyContent = 'Your answer on card #100 reached me.\n\nDecision #450: Legacy question?\nAnswer: option A — Old choice.\nDo this next: Old next.'
    const legacyId = Number(
      db
        .prepare("INSERT INTO agent_chat_messages (user_id, agent_slug, role, content, meta) VALUES (?, ?, 'assistant', ?, ?)")
        .run(OWNER, BOT, legacyContent, JSON.stringify({ kind: 'decision_delivered', decision_id: 450, objective_id: 100 }))
        .lastInsertRowid,
    )

    const doneCardId = Number(db.prepare(`INSERT INTO objectives (title, agent_context, workspace, created_by, status) VALUES ('Done bot card', ?, ?, ?, 'done')`).run(BOT, WS, OWNER).lastInsertRowid)
    const r1 = raiseDecision(db, { objective_id: doneCardId, workspace: WS, source: 'worker', agent_slug: BOT, briefing })
    if (!r1.ok) throw new Error(r1.errors.join('; '))
    const d1 = recordChoice(db, r1.decision.id, { choice: 'B', by: 'operator', note: null })
    const obj1 = db.prepare('SELECT * FROM objectives WHERE id = ?').get(doneCardId) as never
    deliverDecisionToBot(db, d1, obj1, { userId: OWNER })

    const row1 = db.prepare("SELECT content, meta FROM agent_chat_messages WHERE meta LIKE ?").get(`%"decision_id":${d1.id}%`) as { content: string; meta: string }
    expect(row1.content).toBe(`Decision #${d1.id} answered: Hold for tomorrow (card #${doneCardId})`)
    expect(row1.content).not.toContain('\n')
    expect(row1.content).not.toContain('Should we merge PR 1588 now?')
    expect(row1.content).not.toContain('Do this next:')

    // Next worker session STILL receives the full follow-up text from decisions table.
    const nextCardId = Number(db.prepare(`INSERT INTO objectives (title, agent_context, workspace, created_by, status) VALUES ('Next card', ?, ?, ?, 'working')`).run(BOT, WS, OWNER).lastInsertRowid)
    const nextCard = db.prepare('SELECT * FROM objectives WHERE id = ?').get(nextCardId) as never
    const workerPrompt = takePendingAnswersBlock(db, nextCard, 'Operator').join('\n')
    expect(workerPrompt).toContain(`Decision #${d1.id}: Should we merge PR 1588 now?`)
    expect(workerPrompt).toContain('Do this next: I hold PR 1588 until tomorrow.')

    // Chat-action (merge/deploy) path writes only the single-line action prompt.
    const r2 = raiseDecision(db, { objective_id: doneCardId, workspace: WS, source: 'bot', agent_slug: BOT, briefing })
    if (!r2.ok) throw new Error(r2.errors.join('; '))
    const d2 = recordChoice(db, r2.decision.id, { choice: 'A', by: 'operator', note: null })
    deliverDecisionToChat(db, d2, 'merge', { userId: OWNER })
    const row2 = db.prepare("SELECT content, meta FROM agent_chat_messages WHERE meta LIKE ?").get(`%"decision_id":${d2.id}%`) as { content: string; meta: string }
    expect(row2.content).toMatch(new RegExp(`^You chose Merge \\(A: Merge PR 1588\\) on decision #${d2.id}, card #${doneCardId}\\. Type merge here to run it\\.`))
    expect(row2.content).not.toContain('\n')
    expect(row2.content).not.toContain('Should we merge PR 1588 now?')
    expect(row2.content).not.toContain('Do this next:')

    // Model history enrichment gives the LLM full context when replying (e.g. after typing "merge").
    const enriched = assistantContentForModel({ content: row2.content, meta: JSON.parse(row2.meta) })
    expect(enriched).toContain(row2.content)
    expect(enriched).toContain(`Decision #${d2.id}: Should we merge PR 1588 now?`)
    expect(enriched).toContain('Do this next: You type merge in this chat and I merge PR 1588.')

    // Legacy multi-line row in agent_chat_messages was NOT deleted or altered, and is not duplicated for the model.
    const legacyAfter = db.prepare('SELECT content, meta FROM agent_chat_messages WHERE id = ?').get(legacyId) as { content: string; meta: string }
    expect(legacyAfter.content).toBe(legacyContent)
    expect(assistantContentForModel({ content: legacyAfter.content, meta: JSON.parse(legacyAfter.meta) })).toBe(legacyContent)
  })
})
