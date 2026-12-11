// obj 902832 (L-27 A7 + C3 option A): closing a loop closes its eligible review cards (with
// undo), clean read-only loop cards close themselves, and FYI loops, on a real initDb() database.
import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

vi.mock('node-pty', () => ({ spawn: () => { throw new Error('node-pty is not available in loops tests') } }))

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-loops-close-test-'))
process.env.DB_PATH = path.join(TMP, 'db.sqlite')
process.env.JWT_SECRET = 'test-secret-loops-close'
process.env.TRANSCRIPT_DIR = TMP

const { getDb, initDb } = await import('../../db/index.js')
const {
  createLoop, linkCards, completeLoop, closeLoop, reopenLoop, listLoopEvents, requireLoop, LoopError,
  loopCloseCards, closeLoopWithCards, undoCloseLoop, fyiRefusals,
} = await import('./index.js')
const {
  decideReadOnlyAutoClose, recordReadOnlyAutoClose, readOnlyAutoCloseEnabled, cardShippedNothing, READONLY_AUTO_CLOSE_SETTING,
} = await import('../readonly-auto-close.js')
const { loopDisplayStatus, loopNeedsPerson, LOOP_CLOSE_UNDO_WINDOW_MS } = await import('../../../../shared/loops.js')
const { mustRouteToHumanReview } = await import('../../lib/human-tracked.js')

type Db = ReturnType<typeof getDb>
let db: Db
const WS = 'ws-close'
const DEV = { type: 'bot' as const, slug: 'operation-kit-dev' }
let admin: number
let other: number
const person = (id: number) => ({ type: 'person' as const, userId: id })

let n = 0
function card(over: Record<string, unknown> = {}): number {
  const row = { title: `Card ${++n}`, status: 'review', type: 'task', workspace: WS, session_id: `sess-${n}`, ...over } as Record<string, unknown>
  const cols = Object.keys(row)
  const id = Number(db.prepare(`INSERT INTO objectives (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(...cols.map(c => row[c])).lastInsertRowid)
  return id
}
function pr(cardId: number, state: 'open' | 'merged' | 'closed', num = 100 + cardId): void {
  db.prepare('INSERT INTO objective_prs (objective_id, pr_number, pr_url, state) VALUES (?, ?, ?, ?)').run(cardId, num, `https://github.com/a/b/pull/${num}`, state)
  db.prepare('UPDATE objectives SET pr_number = ?, pr_url = ? WHERE id = ?').run(num, `https://github.com/a/b/pull/${num}`, cardId)
}
function decision(cardId: number): void {
  db.prepare("INSERT INTO decisions (objective_id, workspace, source, question) VALUES (?, ?, 'worker', 'Ship?')").run(cardId, WS)
}
function newLoop(cards: number[] = [], title = `Loop ${++n}`) {
  const { loop } = createLoop(db, { actor: DEV, workspace: WS, title, goal: 'Every part is done', originKind: 'chat', requestedByUserId: admin })
  if (cards.length) linkCards(db, loop.id, cards, { actor: DEV })
  return loop
}
const OUTCOMES = [{ criterion: 'The audit', evidence: 'ARTIFACT.md on the card' }]
function toReview(loopId: number) { return completeLoop(db, loopId, { actor: DEV, summary: 'Done', outcomes: OUTCOMES }) }
const status = (id: number) => (db.prepare('SELECT status FROM objectives WHERE id = ?').get(id) as { status: string }).status
/** The ordinary status change, reduced to its write (the route passes runStatusChange). */
const closeCard = (id: number) => { db.prepare("UPDATE objectives SET status = 'done' WHERE id = ?").run(id); return { ok: true as const } }
function code(fn: () => unknown): string {
  try { fn() } catch (e) { if (e instanceof LoopError) return e.code; throw e }
  return 'no error'
}

// Transcripts, by session id.
const tool = (name: string, input: Record<string, unknown>) => JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name, input }] } })
const END = JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'Audit finished.' })
const READ_ONLY = [tool('Grep', { pattern: 'x' }), tool('Bash', { command: 'git log --oneline -3' }), END]
const PUSHED = [tool('Bash', { command: 'git push -u origin branch' }), END]
const SENT = [tool('Bash', { command: 'curl -s -X POST https://api.vendor.com/send -d x' }), END]
const transcripts = new Map<string, string[]>()
const artifacts = new Set<number>()
const deps = { readTranscript: (sid: string) => transcripts.get(sid) ?? null, hasArtifact: (id: number) => artifacts.has(id) }
function sessionOf(id: number): string { return (db.prepare('SELECT session_id FROM objectives WHERE id = ?').get(id) as { session_id: string }).session_id }
/** A finished top-level card with a summary, a read-only transcript, linked to an open loop. */
function cleanCard(over: Record<string, unknown> = {}, lines: string[] = READ_ONLY) {
  const id = card({ status: 'working', last_session_summary: 'Audit: 3 findings, none blocking.', ...over })
  transcripts.set(sessionOf(id), lines)
  const loop = newLoop([id])
  return { id, loop, row: () => db.prepare('SELECT * FROM objectives WHERE id = ?').get(id) as any }
}

beforeAll(() => {
  initDb()
  db = getDb()
  admin = Number(db.prepare("INSERT INTO users (username, password_hash, role) VALUES ('closer', 'x', 'admin')").run().lastInsertRowid)
  other = Number(db.prepare("INSERT INTO users (username, password_hash, role) VALUES ('other-admin', 'x', 'admin')").run().lastInsertRowid)
})
beforeEach(() => {
  db.exec('DELETE FROM decisions')
  db.prepare("INSERT INTO settings (key, value) VALUES ('loops_enabled', '1') ON CONFLICT(key) DO UPDATE SET value = '1'").run()
  db.prepare('DELETE FROM settings WHERE key = ?').run(READONLY_AUTO_CLOSE_SETTING)
})

describe('closing a loop also closes its linked review cards', () => {
  it('splits review cards into eligible and held, each held card with why', () => {
    const clean = card()
    const mergedPr = card(); pr(mergedPr, 'merged')
    const openPr = card(); pr(openPr, 'open')
    const failed = card({ ai_review_verdict: 'fail' })
    const asked = card(); decision(asked)
    const blocked = card({ has_blockers: 1 })
    const done = card({ status: 'done' })
    const loop = newLoop([clean, mergedPr, openPr, failed, asked, blocked, done])
    const plan = loopCloseCards(db, loop.id)
    expect(plan.eligible.map(c => c.id)).toEqual([clean, mergedPr])
    expect(Object.fromEntries(plan.held.map(c => [c.id, c.reasons]))).toEqual({
      [openPr]: ['its pull request is not merged'],
      [failed]: ['its AI review failed'],
      [asked]: ['it has an open decision'],
      [blocked]: ['it has a blocker'],
    })
  })

  it('a PR pointer with no stored state is not "merged": the card is held', () => {
    const c = card({ pr_number: 77, pr_url: 'https://github.com/a/b/pull/77' })
    const loop = newLoop([c])
    expect(loopCloseCards(db, loop.id).held.map(h => h.id)).toEqual([c])
  })

  it('close with the box ticked marks only the eligible cards done and lists the rest', async () => {
    const clean = card()
    const openPr = card(); pr(openPr, 'open')
    const failed = card({ ai_review_verdict: 'fail' })
    const loop = newLoop([clean, openPr, failed])
    // completeLoop refuses open decisions, so the held cards here are the PR and the failed review.
    toReview(loop.id)
    const r = await closeLoopWithCards(db, loop.id, { actor: person(admin), closeReviewCards: true }, closeCard)
    expect(r.loop.state).toBe('closed')
    expect(r.closed_cards).toEqual([clean])
    expect(r.held_cards.map(h => h.id).sort()).toEqual([openPr, failed].sort())
    expect(status(clean)).toBe('done')
    expect(status(openPr)).toBe('review')
    expect(status(failed)).toBe('review')
    const ev = listLoopEvents(db, loop.id, { limit: 1 })[0]
    expect(ev.kind).toBe('closed')
    expect(JSON.parse(ev.meta!)).toMatchObject({ closed_cards: [clean], close_review_cards: true })
  })

  it('with the box unticked no card moves', async () => {
    const clean = card()
    const loop = newLoop([clean]); toReview(loop.id)
    const r = await closeLoopWithCards(db, loop.id, { actor: person(admin), closeReviewCards: false }, closeCard)
    expect(r.closed_cards).toEqual([])
    expect(status(clean)).toBe('review')
  })

  it('a card whose status change is refused stays open and is listed with the reason', async () => {
    const a = card(); const b = card()
    const loop = newLoop([a, b]); toReview(loop.id)
    const r = await closeLoopWithCards(db, loop.id, { actor: person(admin), closeReviewCards: true },
      id => (id === b ? { ok: false, error: 'PR required checks not green' } : closeCard(id)))
    expect(r.closed_cards).toEqual([a])
    expect(r.held_cards).toEqual([expect.objectContaining({ id: b, reasons: ['PR required checks not green'] })])
  })

  it('a bot, an agent key, or a loop that is not in review: nothing closes, no card moves', async () => {
    const c = card()
    const loop = newLoop([c])
    const calls: number[] = []
    const spy = (id: number) => { calls.push(id); return closeCard(id) }
    await expect(closeLoopWithCards(db, loop.id, { actor: person(admin), closeReviewCards: true }, spy)).rejects.toMatchObject({ code: 'invalid_transition' })
    toReview(loop.id)
    await expect(closeLoopWithCards(db, loop.id, { actor: DEV, closeReviewCards: true }, spy)).rejects.toMatchObject({ code: 'not_allowed' })
    await expect(closeLoopWithCards(db, loop.id, { actor: { ...person(admin), keyId: 9 }, closeReviewCards: true }, spy)).rejects.toMatchObject({ code: 'not_allowed' })
    expect(calls).toEqual([])
    expect(status(c)).toBe('review')
    expect(requireLoop(db, loop.id).state).toBe('review')
  })
})

describe('undo', () => {
  async function closed() {
    const a = card(); const b = card(); const held = card({ ai_review_verdict: 'fail' })
    const loop = newLoop([a, b, held]); toReview(loop.id)
    await closeLoopWithCards(db, loop.id, { actor: person(admin), note: 'ok', closeReviewCards: true }, closeCard)
    return { loop, a, b, held }
  }

  it('puts the loop back in review and the cards it closed back in review', async () => {
    const { loop, a, b, held } = await closed()
    const r = undoCloseLoop(db, loop.id, { actor: person(admin) })
    expect(r.loop).toMatchObject({ state: 'review', closed_at: null, closed_by_user_id: null })
    expect(r.loop.completion_summary).toBe('Done')
    expect(r.restored_cards).toEqual([a, b])
    expect([status(a), status(b), status(held)]).toEqual(['review', 'review', 'review'])
    expect(listLoopEvents(db, loop.id, { limit: 1 })[0].kind).toBe('close_undone')
    const audit = db.prepare("SELECT from_status, to_status, pathway FROM objective_audit WHERE objective_id = ? ORDER BY id DESC LIMIT 1").get(a)
    expect(audit).toMatchObject({ from_status: 'done', to_status: 'review', pathway: 'loop-close-undo' })
    // And it can be closed again.
    expect(closeLoop(db, loop.id, { actor: person(admin) }).state).toBe('closed')
  })

  it('leaves alone a card someone moved since, and a card done before the close', async () => {
    const already = card({ status: 'done' })
    const a = card()
    const loop = newLoop([already, a]); toReview(loop.id)
    await closeLoopWithCards(db, loop.id, { actor: person(admin), closeReviewCards: true }, closeCard)
    db.prepare("UPDATE objectives SET status = 'queue' WHERE id = ?").run(a)
    expect(undoCloseLoop(db, loop.id, { actor: person(admin) }).restored_cards).toEqual([])
    expect(status(already)).toBe('done')
    expect(status(a)).toBe('queue')
  })

  it('only the person who closed it, only within the window, never a bot or a key', async () => {
    const { loop, a } = await closed()
    expect(code(() => undoCloseLoop(db, loop.id, { actor: person(other) }))).toBe('not_allowed')
    expect(code(() => undoCloseLoop(db, loop.id, { actor: DEV }))).toBe('not_allowed')
    expect(code(() => undoCloseLoop(db, loop.id, { actor: { ...person(admin), keyId: 3 } }))).toBe('not_allowed')
    expect(code(() => undoCloseLoop(db, loop.id, { actor: person(admin), now: Date.now() + LOOP_CLOSE_UNDO_WINDOW_MS + 60_000 }))).toBe('invalid_transition')
    expect(status(a)).toBe('done')
    expect(requireLoop(db, loop.id).state).toBe('closed')
  })
})

describe('a clean read-only loop card closes itself', () => {
  it('the switch defaults ON, needs loops on, and an admin can switch it off', () => {
    expect(readOnlyAutoCloseEnabled(db)).toBe(true)
    db.prepare("INSERT INTO settings (key, value) VALUES (?, '0') ON CONFLICT(key) DO UPDATE SET value = '0'").run(READONLY_AUTO_CLOSE_SETTING)
    expect(readOnlyAutoCloseEnabled(db)).toBe(false)
    const c = cleanCard()
    expect(decideReadOnlyAutoClose(db, c.row(), deps)).toEqual({ close: false, reason: 'switched off' })
    db.prepare('DELETE FROM settings WHERE key = ?').run(READONLY_AUTO_CLOSE_SETTING)
    db.prepare("UPDATE settings SET value = '0' WHERE key = 'loops_enabled'").run()
    expect(readOnlyAutoCloseEnabled(db)).toBe(false)
  })

  it('closes, and posts its summary and artifact link on the loop timeline', () => {
    const c = cleanCard()
    artifacts.add(c.id)
    const d = decideReadOnlyAutoClose(db, c.row(), deps)
    expect(d).toMatchObject({ close: true, loopId: c.loop.id, summary: 'Audit: 3 findings, none blocking.', hasArtifact: true })
    if (!d.close) throw new Error('expected close')
    db.prepare("UPDATE objectives SET status = 'done' WHERE id = ?").run(c.id)
    recordReadOnlyAutoClose(db, c.row(), d, { fromStatus: 'working', pathway: 'worker-end-readonly-auto-close' })
    const ev = listLoopEvents(db, c.loop.id, { limit: 1 })[0]
    expect(ev).toMatchObject({ kind: 'card_result', actor_type: 'system', objective_id: c.id, body: 'Audit: 3 findings, none blocking.' })
    const meta = JSON.parse(ev.meta!)
    expect(meta).toMatchObject({ auto_closed: true, read_only: true, artifact: 'ARTIFACT.md' })
    expect(meta.artifact_url).toContain(`/o/${c.id}`)
    expect(db.prepare("SELECT to_status, actor, pathway FROM objective_audit WHERE objective_id = ? ORDER BY id DESC LIMIT 1").get(c.id))
      .toMatchObject({ to_status: 'done', actor: 'machine', pathway: 'worker-end-readonly-auto-close' })
    expect(db.prepare("SELECT 1 FROM activity_log WHERE objective_id = ? AND metadata LIKE '%readonly_auto_closed%'").get(c.id)).toBeTruthy()
  })

  it("uses the worker's closing message when the summary is not written yet, or the artifact alone", () => {
    const a = cleanCard({ last_session_summary: null })
    expect(decideReadOnlyAutoClose(db, a.row(), deps, { finalText: 'Checked 4 routes; all fine.' })).toMatchObject({ close: true, summary: 'Checked 4 routes; all fine.' })
    expect(decideReadOnlyAutoClose(db, a.row(), deps)).toEqual({ close: false, reason: 'no result to post on the loop' })
    artifacts.add(a.id)
    expect(decideReadOnlyAutoClose(db, a.row(), deps)).toMatchObject({ close: true, summary: null, hasArtifact: true })
  })

  const stays = (c: { row: () => any }, why: RegExp) => {
    const d = decideReadOnlyAutoClose(db, c.row(), deps)
    expect(d.close).toBe(false)
    if (!d.close) expect(d.reason).toMatch(why)
    // …and the old rule still sends it to review.
    expect(mustRouteToHumanReview(c.row())).toBe(true)
  }

  it('a card with a pull request still goes to review (filed for one, a PR pointer, or a PR row)', () => {
    stays(cleanCard({ create_pr: 1 }), /pull request/)
    stays(cleanCard({ pr_url: 'https://github.com/a/b/pull/5' }), /pull request/)
    const c = cleanCard(); pr(c.id, 'merged')
    stays(c, /pull request/)
  })

  it('a failed or blocked review, an open decision, a blocker, a pending secret, or a job that ended by asking', () => {
    stays(cleanCard({ ai_review_verdict: 'fail' }), /review fail/)
    stays(cleanCard({ ai_review_verdict: 'blocked' }), /review blocked/)
    const asked = cleanCard(); decision(asked.id)
    stays(asked, /open decision/)
    db.exec('DELETE FROM decisions')
    stays(cleanCard({ has_blockers: 1 }), /blocker/)
    stays(cleanCard({ needs_secret: JSON.stringify([{ name: 'X_KEY', reason: 'r' }]) }), /secret/)
    stays(cleanCard({ job_disposition: 'needs_review' }), /asking/)
  })

  it('a card in no loop, or in a closed loop, still goes to review', () => {
    const id = card({ status: 'working', last_session_summary: 'Done.' })
    transcripts.set(sessionOf(id), READ_ONLY)
    const row = () => db.prepare('SELECT * FROM objectives WHERE id = ?').get(id) as any
    stays({ row }, /not linked to an open loop/)
    const c = cleanCard({ status: 'done' })
    toReview(c.loop.id); closeLoop(db, c.loop.id, { actor: person(admin) })
    stays(c, /not linked to an open loop/)
  })

  it('a session that wrote, sent or spent, or that the server cannot read, still goes to review', () => {
    stays(cleanCard({}, PUSHED), /cannot prove read-only: git push/)
    stays(cleanCard({}, SENT), /cannot prove read-only/)
    const missing = cleanCard(); transcripts.delete(sessionOf(missing.id))
    stays(missing, /transcript could not be read/)
  })

  it('EVERY session of the card counts, not only the last one', () => {
    const c = cleanCard()
    db.prepare("INSERT INTO session_starts (objective_id, session_id, kind, reason) VALUES (?, 'earlier-session', 'spawn', 'start')").run(c.id)
    stays(c, /transcript could not be read/)
    transcripts.set('earlier-session', PUSHED)
    stays(c, /git push/)
    transcripts.set('earlier-session', READ_ONLY)
    expect(decideReadOnlyAutoClose(db, c.row(), deps).close).toBe(true)
  })

  it('a child card, a routine run and a delegator are not this rule\'s business', () => {
    const parent = card()
    expect(decideReadOnlyAutoClose(db, cleanCard({ parent_id: parent }).row(), deps)).toEqual({ close: false, reason: 'not a top-level card' })
    expect(decideReadOnlyAutoClose(db, cleanCard({ delegate_mode: 1 }).row(), deps)).toEqual({ close: false, reason: 'delegator or strategy card' })
  })
})

describe('Completed (FYI)', () => {
  const fyi = (loopId: number, shipped: (id: number) => boolean) =>
    completeLoop(db, loopId, { actor: DEV, summary: 'Nothing to change', outcomes: OUTCOMES, fyi: true }, shipped)
  const hostCheck = (id: number) => cardShippedNothing(db, id, deps)

  it('a loop whose cards shipped nothing is archived as FYI and is not in Ready to close', () => {
    const a = card({ status: 'done' }); transcripts.set(sessionOf(a), READ_ONLY)
    const loop = newLoop([a])
    const after = fyi(loop.id, hostCheck)
    expect(after).toMatchObject({ state: 'closed', completion_kind: 'fyi', closed_by_user_id: null, completion_summary: 'Nothing to change' })
    expect(after.closed_at).toBeTruthy()
    const status = loopDisplayStatus({ state: after.state })
    expect(status).toBe('closed')
    expect(loopNeedsPerson(status)).toBe(false)
    const ev = listLoopEvents(db, loop.id, { limit: 1 })[0]
    expect(ev.kind).toBe('marked_complete')
    expect(JSON.parse(ev.meta!)).toMatchObject({ fyi: true })
    // A person can still reopen it, and that clears the FYI mark.
    expect(reopenLoop(db, loop.id, { actor: person(admin) })).toMatchObject({ state: 'open', completion_kind: null })
  })

  it('is refused when a linked card has a pull request, whatever its state', () => {
    for (const state of ['open', 'merged', 'closed'] as const) {
      const a = card({ status: 'done' }); transcripts.set(sessionOf(a), READ_ONLY); pr(a, state)
      const loop = newLoop([a])
      expect(code(() => fyi(loop.id, hostCheck)), state).toBe('fyi_not_allowed')
      expect(requireLoop(db, loop.id).state).toBe('open')
      expect(fyiRefusals(db, loop.id, hostCheck)).toEqual([{ id: a, reason: 'has a pull request' }])
    }
  })

  it('is refused when a card waits for a sign-off or may have written something', () => {
    const waiting = card({ status: 'review' }); transcripts.set(sessionOf(waiting), READ_ONLY)
    expect(code(() => fyi(newLoop([waiting]).id, hostCheck))).toBe('fyi_not_allowed')
    const wrote = card({ status: 'done' }); transcripts.set(sessionOf(wrote), SENT)
    expect(code(() => fyi(newLoop([wrote]).id, hostCheck))).toBe('fyi_not_allowed')
    const unknown = card({ status: 'done' })
    expect(code(() => fyi(newLoop([unknown]).id, hostCheck))).toBe('fyi_not_allowed')
  })

  it('with no server check wired, FYI is refused (fail closed); a cancelled card does not count', () => {
    const a = card({ status: 'done' }); transcripts.set(sessionOf(a), READ_ONLY)
    const loop = newLoop([a])
    expect(code(() => completeLoop(db, loop.id, { actor: DEV, summary: 's', outcomes: OUTCOMES, fyi: true }))).toBe('fyi_not_allowed')
    const cancelled = card({ status: 'cancelled' }); pr(cancelled, 'closed')
    expect(fyi(newLoop([cancelled]).id, hostCheck).completion_kind).toBe('fyi')
  })

  it('only the owner bot, and the normal completion is unchanged', () => {
    const a = card({ status: 'done' }); transcripts.set(sessionOf(a), READ_ONLY)
    const loop = newLoop([a])
    expect(code(() => completeLoop(db, loop.id, { actor: { type: 'bot', slug: 'someone-else' }, summary: 's', outcomes: OUTCOMES, fyi: true }, hostCheck))).toBe('not_owner')
    expect(code(() => completeLoop(db, loop.id, { actor: DEV, summary: 's', outcomes: OUTCOMES, fyi: 'yes' }, hostCheck))).toBe('invalid_input')
    expect(toReview(loop.id)).toMatchObject({ state: 'review', completion_kind: null })
    // An FYI loop cannot be "un-closed" with Undo: that is for a person's own close.
    const b = card({ status: 'done' }); transcripts.set(sessionOf(b), READ_ONLY)
    const fyiLoop = newLoop([b]); fyi(fyiLoop.id, hostCheck)
    expect(code(() => undoCloseLoop(db, fyiLoop.id, { actor: person(admin) }))).toBe('invalid_transition')
  })
})
