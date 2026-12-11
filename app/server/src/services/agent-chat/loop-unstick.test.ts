/**
 * obj 902669 — a stuck loop is picked up by its owner bot, by itself (the loop
 * sweep) or from the Unstick button, on the ONE existing wake path
 * (`enqueueLoopWake` kind `stuck`).
 *
 * Real database, real agent files, real wake routing, the real sweep with the
 * host unstick wiring, and the real wake drain; only the AI provider's HTTP call
 * is scripted. What this file proves, by acceptance criterion:
 *
 *   c1  a loop marked stuck wakes its owner bot ONCE, the timeline shows a
 *       "woken to unstick" line, and a second sweep does not wake it again;
 *   c3  the wake ends the loop marked complete with one outcome line per part of
 *       the goal, or with a new card linked to the loop;
 *   c4  an owner that cannot be woken → the workspace's fallback bot, on the
 *       timeline; that failing too → the loop needs the person, with the reason;
 *       a wake that ends with the loop still stuck walks the same path;
 *   c5  an unstick wake cannot approve a merge, deploy, migration or decision,
 *       and cannot close or drop the loop;
 *   +   the Unstick button: who pressed is on the timeline, and it retries a
 *       loop that needs a person.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

// The import graph reaches node-pty; nothing here opens a terminal.
vi.mock('node-pty', () => ({ spawn: () => { throw new Error('node-pty is not available in this test') } }))

process.env.JWT_SECRET = 'test-secret-loop-unstick-xxxxxxxxx'
const TMP_DB = path.join(os.tmpdir(), `cc-loop-unstick-${process.pid}-${Date.now()}.db`)
process.env.DB_PATH = TMP_DB
const TMP_AGENTS = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-loop-unstick-agents-'))
const TMP_KB = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-loop-unstick-kb-'))
process.env.AGENT_FILES_DIR = TMP_AGENTS
process.env.KNOWLEDGE_BASE_DIR = TMP_KB
process.env.AGENT_CHAT_BUILTINS = '0'

const { initDb, getDb } = await import('../../db/index.js')
const { findAgent } = await import('./engine.js')
const { runChatTool } = await import('./tools.js')
const { resolveConnectors } = await import('./connectors.js')
const { MAIN_LANE } = await import('./threads.js')
const { setBotWorkspaces } = await import('./bot-workspaces.js')
const { clearInstalledChatBotCache } = await import('../bots/card-owner.js')
const { setCardWakeSwitch } = await import('./card-wake-routing.js')
const { deliverCardWake } = await import('./card-wakes.js')
const { runLoopSweep } = await import('../loops/sweep.js')
const { startUnstick, unstickOutcomeSince } = await import('../loops/unstick.js')
const { hostUnstickDeps } = await import('../loops/unstick-host.js')
const { loopStatuses } = await import('../loops/feed.js')
const { closeLoop, dropLoop, requireLoop } = await import('../loops/index.js')
const { UNSTICK_WAKE_REFUSED_TOOLS } = await import('../../lib/unstick-wake.js')
const { loopCanUnstick, loopDisplayStatus } = await import('../../../../shared/loops.js')

const OPERATOR = 1
const WS = 'operationkit'
const HOUR = 3_600_000
const ENV = { ...process.env, ANTHROPIC_API_KEY: 'k', AGENT_CHAT_PROVIDER: 'anthropic' } as NodeJS.ProcessEnv

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = any
type Seen = { body: Loose }
const textReply = (t: string) => ({ content: [{ type: 'text', text: t }] })
let tu = 0
const toolCall = (name: string, input: Record<string, unknown>) => ({ content: [{ type: 'tool_use', id: `tu-${name}-${++tu}`, name, input }] })
function scripted(seen: Seen[], replies: unknown[]) {
  let i = 0
  return (async (_url: string, init: RequestInit) => {
    seen.push({ body: JSON.parse(String(init.body)) })
    const r = replies[Math.min(i++, replies.length - 1)]
    return new Response(JSON.stringify(r), { status: 200, headers: { 'Content-Type': 'application/json' } })
  }) as unknown as typeof fetch
}
function writeBot(slug: string, name: string) {
  fs.mkdirSync(path.join(TMP_AGENTS, slug), { recursive: true })
  fs.writeFileSync(path.join(TMP_AGENTS, slug, 'agent.yaml'), `name: ${name}\nsystem_prompt: You are ${name}.\nknowledge_folders: []\ntools: [create_objective, bot_messages]\nversion: 1.0.0\nauthor: Test\n`)
}
const one = (sql: string, ...p: unknown[]) => getDb().prepare(sql).get(...p) as Loose
const rows = (sql: string, ...p: unknown[]) => getDb().prepare(sql).all(...p) as Loose[]
const setting = (k: string, v: string | null) =>
  v == null
    ? getDb().prepare('DELETE FROM settings WHERE key = ?').run(k)
    : getDb().prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(k, v)

function loop(owner = 'dev', goal = 'Part one is shipped and part two is shipped'): number {
  return Number(getDb().prepare(
    "INSERT INTO loops (workspace, title, goal, owner_bot, origin_kind, requested_by_user_id) VALUES (?, 'Ship both parts', ?, ?, 'manual', ?)",
  ).run(WS, goal, owner, OPERATOR).lastInsertRowid)
}
function card(title: string, status = 'done'): number {
  return Number(getDb().prepare("INSERT INTO objectives (title, agent_context, workspace, created_by, status, owner_bot) VALUES (?, 'dev', ?, ?, ?, 'dev')").run(title, WS, OPERATOR, status).lastInsertRowid)
}
const link = (c: number, l: number) => getDb().prepare("INSERT INTO loop_cards (objective_id, loop_id, linked_by) VALUES (?, ?, 'bot:dev')").run(c, l)
const events = (l: number, kind?: string) => rows(`SELECT id, kind, actor_type, actor, body, meta FROM loop_events WHERE loop_id = ? ${kind ? 'AND kind = ?' : ''} ORDER BY id`, ...(kind ? [l, kind] : [l]))
const wakes = (l: number) => rows('SELECT id, slug, need_kind, status, user_id FROM bot_card_wakes WHERE loop_id = ? AND objective_id = 0 ORDER BY id', l)
const liveWake = (l: number) => one("SELECT id FROM bot_card_wakes WHERE loop_id = ? AND objective_id = 0 AND status = 'pending' ORDER BY id DESC LIMIT 1", l)?.id as number
const row = (l: number) => requireLoop(getDb(), l)

const sweepDeps = () => ({
  wake: () => false,
  notify: () => {},
  resolveAlert: () => {},
  awakeHighAgencyBots: () => new Set<string>(),
  clearLoopDecisions: () => 0,
  loopUrl: (id: number) => `https://ok.example/loops/${id}`,
  unstick: hostUnstickDeps(),
})
/** One pass of the real sweep, `h` hours from now (past the 48-hour stuck limit by default). */
const sweep = (h = 49) => runLoopSweep(getDb(), sweepDeps(), new Date(Date.now() + h * HOUR))
const runWake = (wakeId: number, replies: unknown[], seen: Seen[] = []) => deliverCardWake(wakeId, { env: ENV, deps: { fetch: scripted(seen, replies) } })

beforeAll(() => {
  if (fs.existsSync(TMP_DB)) fs.unlinkSync(TMP_DB)
  initDb()
  const db = getDb()
  db.prepare("INSERT INTO users (id, username, password_hash, role) VALUES (1, 'operator', 'x', 'admin')").run()
  db.prepare("INSERT OR IGNORE INTO workspaces (slug, name) VALUES (?, 'Operation Kit')").run(WS)
  db.prepare('INSERT INTO user_workspaces (user_id, workspace) VALUES (1, ?)').run(WS)
  writeBot('dev', 'Dev')
  writeBot('legal', 'Legal')
  clearInstalledChatBotCache()
  setBotWorkspaces('dev', [WS], 'test')
  setBotWorkspaces('legal', [WS], 'test')
})

beforeEach(() => {
  setting('loops_enabled', '1')
  setting('loops_wake_post_to_chat', '0')
  setting('bot_card_wake_window_minutes', '0')
  setting('bot_card_wake_max_per_hour', '0')
  setting('loops_fallback_bot', null)
  setting(`loops_fallback_bot:${WS}`, null)
  setCardWakeSwitch('dev', true, OPERATOR)
  setCardWakeSwitch('legal', true, OPERATOR)
  const db = getDb()
  db.prepare("UPDATE bot_card_wakes SET status = 'done' WHERE status IN ('pending', 'running')").run()
  // Each case works on its own loop: earlier ones are out of the sweep's way.
  db.prepare("UPDATE loops SET state = 'dropped', health = 'ok', unstick_stage = NULL WHERE state IN ('open', 'review')").run()
})

afterAll(() => {
  for (const p of [TMP_DB, `${TMP_DB}-wal`, `${TMP_DB}-shm`]) if (fs.existsSync(p)) fs.unlinkSync(p)
  fs.rmSync(TMP_AGENTS, { recursive: true, force: true })
  fs.rmSync(TMP_KB, { recursive: true, force: true })
})

describe('c1: the sweep wakes the owner bot once per stuck period', () => {
  it('stuck → one stuck wake for the owner and a "woken to unstick" timeline line; a second sweep wakes nobody', () => {
    const l = loop()
    const first = sweep()
    expect(first.stuck).toEqual([l])
    expect(first.woken).toEqual([l])
    expect(wakes(l)).toEqual([expect.objectContaining({ slug: 'dev', need_kind: 'loop_stuck', status: 'pending', user_id: OPERATOR })])
    const woken = events(l, 'unstick_wake')
    expect(woken).toHaveLength(1)
    expect(woken[0]).toMatchObject({ actor_type: 'system', actor: 'loop-unstick' })
    expect(woken[0].body).toMatch(/^Woken to unstick: dev was asked to get this loop moving\. Stuck because no update, card move or new card for 49 hours/)
    expect(JSON.parse(woken[0].meta)).toMatchObject({ stage: 'owner', bot: 'dev', trigger: 'sweep', wake_id: wakes(l)[0].id })
    expect(row(l).unstick_stage).toBe('owner')

    // The same stuck period: no second stuck event, no second wake, no second line.
    const second = sweep(50)
    expect(second.stuck).toEqual([])
    expect(second.woken).toEqual([])
    expect(wakes(l)).toHaveLength(1)
    expect(events(l, 'unstick_wake')).toHaveLength(1)
    expect(events(l, 'stuck')).toHaveLength(1)
  })

  it('a loop that was already stuck before this shipped (no unstick attempt yet) is picked up on the next sweep, once', () => {
    const l = loop()
    getDb().prepare("UPDATE loops SET health = 'stuck', stuck_reason = 'no card is open and dev has done nothing on it for 67 hours', stuck_since = ? WHERE id = ?").run(new Date().toISOString(), l)
    expect(sweep().woken).toEqual([l])
    expect(sweep(50).woken).toEqual([])
    expect(wakes(l)).toHaveLength(1)
  })

  it('with loops switched off nothing is woken', () => {
    const l = loop()
    setting('loops_enabled', '0')
    expect(sweep().ran).toBe(false)
    expect(wakes(l)).toEqual([])
  })
})

describe('c3: how an unstick wake ends', () => {
  it('goal met, every card done → the loop is marked complete with one outcome line per part of the goal', async () => {
    const l = loop()
    const a = card('Part one'); link(a, l)
    const b = card('Part two'); link(b, l)
    sweep()
    const seen: Seen[] = []
    const out = await runWake(liveWake(l), [
      toolCall('complete_loop', {
        loop_id: l,
        summary: 'Both parts are shipped.',
        outcomes: [
          { criterion: 'Part one is shipped', evidence: `Card #${a} is done.`, card_ids: [a] },
          { criterion: 'Part two is shipped', evidence: `Card #${b} is done.`, card_ids: [b] },
        ],
      }),
      textReply('Marked the loop complete: both parts of the goal are shipped (one outcome line each).'),
    ], seen)
    expect(out).toBe('done')
    const after = row(l)
    expect(after.state).toBe('review')
    const outcomes = JSON.parse(after.completion_outcomes as string) as Array<{ criterion: string; evidence: string }>
    expect(outcomes.map(o => o.criterion)).toEqual(['Part one is shipped', 'Part two is shipped'])
    expect(outcomes.every(o => o.evidence.length > 0)).toBe(true)
    // ONE loop update: the wake's final answer, saying which outcome and why.
    expect(events(l, 'update').map(e => e.body)).toEqual(['Marked the loop complete: both parts of the goal are shipped (one outcome line each).'])

    // The bot was told what an unstick wake is and how it must end, and was given the loop's goal, cards and the stuck reason.
    const system = typeof seen[0].body.system === 'string' ? seen[0].body.system : JSON.stringify(seen[0].body.system)
    expect(system).toContain('UNSTICK wake')
    expect(system).toContain('End this wake with exactly ONE of these four')
    expect(system).toContain('cannot approve a merge, a deploy, a migration or a decision')
    const brief = JSON.stringify(seen[0].body.messages[0])
    expect(brief).toContain(`L-${l} is stuck`)
    expect(brief).toContain('Part one is shipped and part two is shipped')
    expect(brief).toContain(`Card list: #${a} done · #${b} done`)

    // Settled: nothing more is escalated, and the loop is no longer on the unstick path.
    sweep()
    expect(row(l).unstick_stage ?? null).toBeNull()
    expect(events(l, 'unstick_failed')).toEqual([])
    expect(events(l, 'needs_person')).toEqual([])
  })

  it('work left → the wake files the next card, linked to the loop; the loop stays with its owner', async () => {
    const l = loop()
    const a = card('Part one'); link(a, l)
    sweep()
    expect(await runWake(liveWake(l), [
      toolCall('create_objective', { title: 'Ship part two of the loop goal', description: 'Part two is not built yet. Build and ship it.', loop_id: l }),
      textReply('Filed the next card for part two: part one is done, part two had no card.'),
    ])).toBe('done')
    const linked = rows('SELECT o.id, o.title FROM loop_cards lc JOIN objectives o ON o.id = lc.objective_id WHERE lc.loop_id = ? ORDER BY o.id', l)
    expect(linked.map(c => c.title)).toEqual(['Part one', 'Ship part two of the loop goal'])
    expect(unstickOutcomeSince(getDb(), row(l), row(l).unstick_event_id as number)).toBe('card')
    sweep()
    expect(row(l).owner_bot).toBe('dev')
    expect(row(l).unstick_stage).not.toBe('person')
    expect(events(l, 'unstick_failed')).toEqual([])
    expect(events(l, 'handoff')).toEqual([])
  })

  it('a restarted linked card counts as the outcome too', () => {
    const l = loop()
    const a = card('Part one', 'review'); link(a, l)
    sweep()
    expect(unstickOutcomeSince(getDb(), row(l), row(l).unstick_event_id as number)).toBeNull()
    getDb().prepare("UPDATE objectives SET status = 'working' WHERE id = ?").run(a)
    getDb().prepare("INSERT INTO objective_events (objective_id, kind, from_value, to_value, created_at) VALUES (?, 'status', 'review', 'working', datetime('now', '+2 seconds'))").run(a)
    expect(unstickOutcomeSince(getDb(), row(l), row(l).unstick_event_id as number)).toBe('card')
  })
})

describe('c4: owner cannot be woken → fallback bot → the person', () => {
  it('the owner cannot be woken → the loop is passed to the workspace fallback bot, and the timeline says so', () => {
    const l = loop()
    setCardWakeSwitch('dev', false, OPERATOR)
    setting(`loops_fallback_bot:${WS}`, 'legal')
    const r = sweep()
    expect(r.woken).toEqual([l])
    expect(row(l)).toMatchObject({ owner_bot: 'legal', unstick_stage: 'fallback' })
    const failed = events(l, 'unstick_failed')
    expect(failed.map(e => e.body)).toEqual(['Could not wake dev to unstick this loop: dev has card wakes switched off.'])
    const handoff = events(l, 'handoff')
    expect(handoff).toHaveLength(1)
    expect(handoff[0]).toMatchObject({ actor_type: 'system', actor: 'loop-unstick' })
    expect(handoff[0].body).toBe('Passed to the fallback bot legal because its owner bot dev could not be woken (dev has card wakes switched off).')
    expect(JSON.parse(handoff[0].meta)).toMatchObject({ from: 'dev', to: 'legal' })
    expect(events(l, 'unstick_wake').map(e => JSON.parse(e.meta))).toEqual([expect.objectContaining({ stage: 'fallback', bot: 'legal' })])
    expect(wakes(l)).toEqual([expect.objectContaining({ slug: 'legal', need_kind: 'loop_stuck', status: 'pending' })])
  })

  it('an owner that is not installed, with no fallback bot → the loop needs the person, with the reason in plain words', () => {
    const l = loop('ghost')
    const r = sweep()
    expect(r.woken).toEqual([])
    expect(r.needs_person).toEqual([l])
    const after = row(l)
    expect(after.unstick_stage).toBe('person')
    expect(after.unstick_reason).toBe('no bot could take this loop: its owner bot ghost could not be woken (ghost is not an installed chat bot), and there is no fallback bot for the operationkit workspace.')
    expect(events(l, 'needs_person').map(e => e.body)).toEqual([`Needs a person: ${after.unstick_reason}`])
    expect(wakes(l)).toEqual([])
    // What every surface shows: Needs you, with the reason; Unstick can be pressed to try again.
    expect(loopStatuses(getDb(), [after]).get(l)?.display_status).toBe('needs_you')
    expect(loopDisplayStatus({ state: 'open', health: 'stuck', unstick_stage: 'person' })).toBe('needs_you')
    expect(loopCanUnstick(after)).toBe(true)
    // It stays that way: the next sweep neither wakes anybody nor repeats the line.
    sweep(50)
    expect(events(l, 'needs_person')).toHaveLength(1)
  })

  it('the fallback bot cannot be woken either → the person, naming both', () => {
    const l = loop()
    setCardWakeSwitch('dev', false, OPERATOR)
    setCardWakeSwitch('legal', false, OPERATOR)
    setting('loops_fallback_bot', 'legal')
    sweep()
    const after = row(l)
    expect(after).toMatchObject({ owner_bot: 'dev', unstick_stage: 'person' })
    expect(after.unstick_reason).toContain('its owner bot dev could not be woken (dev has card wakes switched off)')
    expect(after.unstick_reason).toContain('the fallback bot legal could not be woken (legal has card wakes switched off)')
    expect(events(l, 'unstick_failed').map(e => e.body)).toEqual([
      'Could not wake dev to unstick this loop: dev has card wakes switched off.',
      'Could not pass this loop to the fallback bot legal: legal has card wakes switched off.',
    ])
    expect(events(l, 'handoff')).toEqual([])
  })

  it('still stuck after the wake (it ended with none of the four outcomes) → fallback bot; still stuck after that → the person', async () => {
    const l = loop()
    setting(`loops_fallback_bot:${WS}`, 'legal')
    sweep()
    expect(await runWake(liveWake(l), [textReply('Looked at it. Nothing to do right now.')])).toBe('done')
    const r2 = sweep()
    expect(r2.woken).toEqual([l])
    expect(row(l)).toMatchObject({ owner_bot: 'legal', unstick_stage: 'fallback' })
    expect(events(l, 'unstick_failed').map(e => e.body)).toEqual([
      'dev was woken but the loop is still stuck: its wake ended without completing the loop, filing or restarting a card, raising a decision or handing it off.',
    ])
    expect(events(l, 'handoff')).toHaveLength(1)

    expect(await runWake(liveWake(l), [textReply('I also have nothing to add.')])).toBe('done')
    const r3 = sweep()
    expect(r3.needs_person).toEqual([l])
    const after = row(l)
    expect(after.unstick_stage).toBe('person')
    expect(after.unstick_reason).toMatch(/^no bot could unstick this loop: legal was woken but the loop is still stuck/)
    expect(loopStatuses(getDb(), [after]).get(l)?.display_status).toBe('needs_you')
  })

  it('a wake that failed for good is treated like a bot that could not be woken', () => {
    const l = loop()
    sweep()
    getDb().prepare("UPDATE bot_card_wakes SET status = 'failed', last_error = 'no AI account is available' WHERE id = ?").run(liveWake(l))
    sweep()
    expect(row(l).unstick_stage).toBe('person')
    expect(row(l).unstick_reason).toContain("dev's wake failed (no AI account is available)")
  })
})

describe('the Unstick button (startUnstick, trigger "button")', () => {
  it('wakes the owner now and records who pressed; a loop that needs a person can be retried', () => {
    const l = loop()
    setCardWakeSwitch('dev', false, OPERATOR)
    sweep()
    expect(row(l).unstick_stage).toBe('person')

    setCardWakeSwitch('dev', true, OPERATOR)
    const r = startUnstick(getDb(), l, hostUnstickDeps(), { trigger: 'button', userId: OPERATOR })
    expect(r).toMatchObject({ stage: 'owner', bot: 'dev', woken: true, message: 'dev was woken to unstick it.' })
    const pressed = events(l, 'unstick_wake').at(-1)
    expect(pressed).toMatchObject({ actor_type: 'person', actor: String(OPERATOR) })
    expect(pressed.body).toContain('(Unstick was pressed)')
    expect(JSON.parse(pressed.meta)).toMatchObject({ trigger: 'button', requested_by_user_id: OPERATOR, bot: 'dev' })
    const after = row(l)
    expect(after.unstick_stage).toBe('owner')
    expect(after.unstick_reason).toBeNull()
    expect(wakes(l).filter(w => w.status === 'pending')).toHaveLength(1)
    // Pressed again while that wake is queued: the same wake, not a second one.
    startUnstick(getDb(), l, hostUnstickDeps(), { trigger: 'button', userId: OPERATOR })
    expect(wakes(l).filter(w => w.status === 'pending')).toHaveLength(1)
  })

  it('refuses a loop that is not stuck, and one that is not open', () => {
    const l = loop()
    expect(startUnstick(getDb(), l, hostUnstickDeps(), { trigger: 'button', userId: OPERATOR })).toMatchObject({ stage: null, woken: false })
    getDb().prepare("UPDATE loops SET state = 'closed' WHERE id = ?").run(l)
    expect(() => startUnstick(getDb(), l, hostUnstickDeps(), { trigger: 'button', userId: OPERATOR })).toThrow(/only an open loop can be unstuck/)
  })
})

describe('c5: an unstick wake is the bot, never the person', () => {
  function wakeCtx(l: number, extra: Record<string, unknown> = {}) {
    const agent = findAgent('dev')
    if (!agent) throw new Error('no agent dev')
    return {
      userId: OPERATOR, username: 'operator', workspace: WS, agent, kbRoot: TMP_KB, connectors: resolveConnectors({ demo: false }), now: () => new Date(), lane: MAIN_LANE,
      cardWake: { wakeId: 1, objectiveId: 0, objectiveIds: [], workspace: WS, toolScope: 'chat', loopId: l, unstick: true },
      ...extra,
    } as Loose
  }

  it('every merge, deploy and operator tool is refused in the turn, whatever the bot may do in chat', async () => {
    const l = loop()
    expect([...UNSTICK_WAKE_REFUSED_TOOLS]).toEqual(expect.arrayContaining(['merge_approved_pr', 'dev_merge_pr', 'dev_merge_repo_pr', 'dev_deploy', 'deploy_on_owner_word']))
    for (const tool of [...UNSTICK_WAKE_REFUSED_TOOLS, 'answer_decision', 'close_loop', 'drop_loop', 'reopen_loop']) {
      await expect(runChatTool(wakeCtx(l), tool, { id: 1, loop_id: l, number: 1, repo: 'x/y' }), tool).rejects.toThrow(/not available in an unstick wake\. Being woken to unstick a loop approves nothing: no merge, deploy, migration or decision/)
    }
    // Browser session, Full access or a grant on the context change nothing.
    await expect(runChatTool(wakeCtx(l, { browserSession: true }), 'dev_deploy', {})).rejects.toThrow(/not available in an unstick wake/)
  })

  it('a real unstick wake: the tools are not offered, a call to one is refused, an open decision stays open, and the loop is neither closed nor dropped', async () => {
    const l = loop()
    const decision = Number(getDb().prepare(
      "INSERT INTO decisions (loop_id, workspace, agent_slug, source, question, state) VALUES (?, ?, 'dev', 'bot', 'Deploy part two to production?', 'open')",
    ).run(l, WS).lastInsertRowid)
    sweep()
    const seen: Seen[] = []
    expect(await runWake(liveWake(l), [
      toolCall('merge_approved_pr', { id: 1 }),
      toolCall('dev_merge_pr', { id: 1 }),
      toolCall('dev_deploy', {}),
      toolCall('deploy_on_owner_word', {}),
      toolCall('answer_decision', { id: decision, choice: 'A' }),
      toolCall('close_loop', { loop_id: l }),
      toolCall('drop_loop', { loop_id: l, note: 'not needed' }),
      textReply('I could not merge, deploy, decide, close or drop anything from this wake.'),
    ], seen)).toBe('done')

    // Not offered to the model at all.
    const offered = (seen[0].body.tools as Array<{ name: string }>).map(t => t.name)
    expect(offered.filter(n => UNSTICK_WAKE_REFUSED_TOOLS.has(n) || /answer_decision|close_loop|drop_loop|reopen_loop/.test(n))).toEqual([])
    expect(offered).toContain('complete_loop')

    // Every attempt came back as a refusal.
    const results = seen.flatMap(s => (s.body.messages as Loose[]).flatMap(m => (Array.isArray(m.content) ? m.content : []).filter((c: Loose) => c.type === 'tool_result')))
    const text = [...new Map(results.map((r: Loose) => [r.tool_use_id, JSON.stringify(r.content)])).values()]
    expect(text).toHaveLength(7)
    for (const t of text) expect(t).toContain('not available in an unstick wake')

    expect(one('SELECT state, chosen FROM decisions WHERE id = ?', decision)).toEqual({ state: 'open', chosen: null })
    expect(row(l).state).toBe('open')
    expect(events(l).some(e => ['closed', 'dropped', 'decision_answered', 'marked_complete'].includes(e.kind))).toBe(false)
  })

  it('the bot (and the unstick job itself) can never close or drop a loop: only a person in the browser can', () => {
    const l = loop()
    getDb().prepare("UPDATE loops SET state = 'review' WHERE id = ?").run(l)
    for (const actor of [{ type: 'bot' as const, slug: 'dev', actsForUserId: OPERATOR }, { type: 'system' as const, job: 'loop-unstick' }]) {
      expect(() => closeLoop(getDb(), l, { actor })).toThrow()
      expect(() => dropLoop(getDb(), l, { actor, note: 'no' })).toThrow()
    }
    expect(row(l).state).toBe('review')
  })
})
