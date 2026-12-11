// obj 902224: the loop sweep on a real initDb() database (docs/design/LOOPS.md §8.6, §8.3, §11).
// The outward calls (wake outbox, bell, High Agency bot list, decision withdrawal) are
// injected and recorded, so every rule is checked without bot files or a WebSocket.
import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

vi.mock('node-pty', () => ({ spawn: () => { throw new Error('node-pty is not available in sweep tests') } }))

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-loop-sweep-'))
process.env.DB_PATH = path.join(TMP, 'db.sqlite')
process.env.JWT_SECRET = 'test-secret-loop-sweep'
process.env.TRANSCRIPT_DIR = TMP

const { getDb, initDb } = await import('../../db/index.js')
const { createLoop, linkCards, postLoopUpdate, completeLoop, closeLoop, handoffLoop, listLoopEvents, requireLoop } = await import('./index.js')
const { runLoopSweep, mirrorLine, CARD_EVENT_CURSOR, NOTIFY_EVENT_CURSOR, reviewAlertKey, stuckAlertKey } = await import('./sweep.js')
const { raiseDecision } = await import('../decisions.js')

type Db = ReturnType<typeof getDb>
let db: Db
const WS = 'ws-sweep'
const DEV = { type: 'bot' as const, slug: 'operation-kit-dev' }
const HOUR = 3_600_000

interface Recorded {
  wakes: Array<{ loopId: number; kind: string; why: string; sourceId: number }>
  notes: Array<{ kind: string; dedup_key: string; url: string; title: string }>
  resolved: string[]
  cleared: number[]
  awake: Set<string>
}
let rec: Recorded
const deps = {
  wake: (_db: Db, w: { loopId: number; kind: 'stuck' | 'idle'; why: string; sourceId: number }) => { rec.wakes.push(w); return true },
  // obj 902669: the stuck wake goes through the unstick path. Here the owner can always be
  // woken and its wake stays queued; unstick.test.ts covers refusals, fallback and the person.
  unstick: {
    wakeRefusal: () => null,
    wake: (_db: Db, w: { loopId: number; why: string; sourceId: number }) => { rec.wakes.push({ loopId: w.loopId, kind: 'stuck', why: w.why, sourceId: w.sourceId }); return { ok: true as const, wakeId: rec.wakes.length } },
    wakeState: () => ({ status: 'pending', error: null }),
    fallbackBots: () => [],
  },
  notify: (a: { kind: string; dedup_key: string; url: string; title: string }) => { rec.notes.push(a) },
  resolveAlert: (k: string) => { rec.resolved.push(k) },
  awakeHighAgencyBots: () => rec.awake,
  clearLoopDecisions: (_db: Db, id: number) => { rec.cleared.push(id); return 1 },
  loopUrl: (id: number) => `https://ok.example/loops/${id}`,
}

function setting(key: string, value: string | null): void {
  if (value == null) db.prepare('DELETE FROM settings WHERE key = ?').run(key)
  else db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value)
}
function card(title: string, status = 'working', extra: Record<string, unknown> = {}): number {
  const cols = ['title', 'status', 'type', 'workspace', ...Object.keys(extra)]
  return Number(db.prepare(`INSERT INTO objectives (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`)
    .run(title, status, 'task', WS, ...Object.values(extra)).lastInsertRowid)
}
function newLoop(title = 'Knowledge base update', cardIds?: number[]) {
  return createLoop(db, { actor: DEV, workspace: WS, title, goal: 'The KB is rebuilt', originKind: 'chat', cardIds }).loop
}
function events(loopId: number, kind?: string) {
  return listLoopEvents(db, loopId, { limit: 200 }).filter(e => !kind || e.kind === kind)
}
const later = (h: number) => new Date(Date.now() + h * HOUR)
/** Pretend the sweep already ran once: both cursors at the current end, so only new rows count. */
function primeCursors(): void {
  const oe = (db.prepare('SELECT MAX(id) AS m FROM objective_events').get() as { m: number | null }).m ?? 0
  const le = (db.prepare('SELECT MAX(id) AS m FROM loop_events').get() as { m: number | null }).m ?? 0
  setting(CARD_EVENT_CURSOR, String(oe))
  setting(NOTIFY_EVENT_CURSOR, String(le))
}

beforeAll(() => {
  initDb()
  db = getDb()
  db.prepare("INSERT OR IGNORE INTO workspaces (slug, name) VALUES (?, 'Sweep')").run(WS)
})

beforeEach(() => {
  rec = { wakes: [], notes: [], resolved: [], cleared: [], awake: new Set() }
  setting('loops_enabled', '1')
  setting('accountability_stalled_after_minutes', null)
  db.prepare("UPDATE loops SET state = 'dropped' WHERE state IN ('open', 'review')").run() // each test starts from its own loops
  db.prepare("UPDATE loops SET health = 'ok', stuck_reason = NULL, stuck_since = NULL").run()
  primeCursors()
})

describe('off switch', () => {
  it('does nothing while loops_enabled is not 1', () => {
    setting('loops_enabled', '0')
    const l = newLoop('Off loop')
    const before = events(l.id).length
    const r = runLoopSweep(db, deps, later(100))
    expect(r.ran).toBe(false)
    expect(events(l.id).length).toBe(before)
    expect(requireLoop(db, l.id).health).toBe('ok')
    expect(rec.wakes).toEqual([])
  })
})

describe('1. mirror card moves', () => {
  it('writes card_status for a linked card moving to working / done and its PR opening and merging, once', () => {
    const c = card('Rebuild index', 'queue')
    const l = newLoop('Mirror loop', [c])
    db.prepare("UPDATE objectives SET status = 'working' WHERE id = ?").run(c)
    db.prepare("INSERT INTO objective_prs (objective_id, repo, pr_number, pr_url, state) VALUES (?, 'o/r', 9, 'https://github.com/o/r/pull/9', 'open')").run(c)
    db.prepare("UPDATE objective_prs SET state = 'merged' WHERE objective_id = ?").run(c)
    db.prepare("UPDATE objectives SET status = 'done' WHERE id = ?").run(c)
    const r = runLoopSweep(db, deps)
    expect(r.mirrored).toBe(4)
    const mirrored = events(l.id, 'card_status').reverse()
    expect(mirrored.map(e => e.body)).toEqual([
      `Card #${c} "Rebuild index" moved to working (was queue).`,
      `Card #${c} "Rebuild index": pull request opened.`,
      `Card #${c} "Rebuild index": pull request merged.`,
      `Card #${c} "Rebuild index" moved to done (was working).`,
    ])
    expect(mirrored.every(e => e.objective_id === c && e.actor_type === 'system')).toBe(true)
    expect(mirrored[1].pr_url).toBe('https://github.com/o/r/pull/9')
    // Forward-only: a second pass mirrors nothing.
    expect(runLoopSweep(db, deps).mirrored).toBe(0)
    expect(events(l.id, 'card_status').length).toBe(4)
  })

  it('skips cards in no loop, statuses that are not mirrored, and loops that are closed or dropped', () => {
    const free = card('Not in a loop', 'queue')
    const c = card('In a dropped loop', 'queue')
    const l = newLoop('Dropped loop', [c])
    db.prepare("UPDATE loops SET state = 'dropped' WHERE id = ?").run(l.id)
    db.prepare("UPDATE objectives SET status = 'working' WHERE id IN (?, ?)").run(free, c)
    const c2 = card('Planning only', 'queue')
    const l2 = newLoop('Open loop', [c2])
    db.prepare("UPDATE objectives SET status = 'planning' WHERE id = ?").run(c2)
    expect(runLoopSweep(db, deps).mirrored).toBe(0)
    expect(events(l.id, 'card_status')).toEqual([])
    expect(events(l2.id, 'card_status')).toEqual([])
  })

  it('a move from before the card joined the loop is not loop history', () => {
    const c = card('Older card', 'queue')
    db.prepare("UPDATE objectives SET status = 'working' WHERE id = ?").run(c)
    // Backdate that move a day, then link the card.
    db.prepare("UPDATE objective_events SET created_at = datetime('now', '-1 day') WHERE objective_id = ? AND kind = 'status'").run(c)
    const l = newLoop('Late link')
    linkCards(db, l.id, [c], { actor: DEV })
    expect(runLoopSweep(db, deps).mirrored).toBe(0)
  })

  it('mirrorLine only knows the design moves', () => {
    const base = { objective_id: 7, title: 't', detail: null }
    expect(mirrorLine({ ...base, kind: 'status', from_value: 'queue', to_value: 'review' })?.body).toContain('moved to review')
    expect(mirrorLine({ ...base, kind: 'status', from_value: 'queue', to_value: 'planning' })).toBeNull()
    expect(mirrorLine({ ...base, kind: 'pr', from_value: 'open', to_value: 'closed' })).toBeNull()
    expect(mirrorLine({ ...base, kind: 'verdict', from_value: null, to_value: 'pass' })).toBeNull()
  })

  it('first run with no cursor starts at the first event after the earliest link', () => {
    const c = card('Linked before the first pass', 'queue')
    newLoop('First pass', [c])
    db.prepare("UPDATE objectives SET status = 'working' WHERE id = ?").run(c)
    setting(CARD_EVENT_CURSOR, null)
    expect(runLoopSweep(db, deps).mirrored).toBeGreaterThanOrEqual(1)
  })
})

describe('2. health', () => {
  it('b: no update, card move or new card for 48 hours → stuck once, with a wake; an update → unstuck', () => {
    const l = newLoop('Quiet loop', [card('Long job', 'working', { session_id: 'live' })])
    expect(runLoopSweep(db, deps, later(47)).stuck).toEqual([])
    const r = runLoopSweep(db, deps, later(49))
    expect(r.stuck).toEqual([l.id])
    const row = requireLoop(db, l.id)
    expect(row.health).toBe('stuck')
    expect(row.stuck_reason).toMatch(/no update, card move or new card for 49 hours \(limit 48\)/)
    expect(row.stuck_since).toBeTruthy()
    const stuck = events(l.id, 'stuck')
    expect(stuck).toHaveLength(1)
    expect(stuck[0].actor).toBe('loop-sweep')
    expect(rec.wakes).toEqual([expect.objectContaining({ loopId: l.id, kind: 'stuck', sourceId: stuck[0].id })])

    // Still stuck: no second event, no second wake.
    runLoopSweep(db, deps, later(50))
    expect(events(l.id, 'stuck')).toHaveLength(1)
    expect(rec.wakes).toHaveLength(1)

    postLoopUpdate(db, l.id, { actor: DEV, body: 'Done: index. Next: notes.' })
    const back = runLoopSweep(db, deps)
    expect(back.unstuck).toEqual([l.id])
    expect(requireLoop(db, l.id).health).toBe('ok')
    expect(requireLoop(db, l.id).stuck_reason).toBeNull()
    expect(events(l.id, 'unstuck')).toHaveLength(1)
  })

  it('the threshold is loops_stuck_after_hours', () => {
    setting('loops_stuck_after_hours', '6')
    try {
      const l = newLoop('Short fuse', [card('Job', 'working', { session_id: 'live' })])
      expect(runLoopSweep(db, deps, later(7)).stuck).toEqual([l.id])
    } finally {
      setting('loops_stuck_after_hours', '48')
    }
  })

  it('a: a blocked card nobody asked about → stuck at once; an open decision on it → not stuck', () => {
    const blocked = card('Blocked job', 'working', { has_blockers: 1, blocked_reason: 'no API key' })
    const l = newLoop('Blocked loop', [blocked])
    const r = runLoopSweep(db, deps)
    expect(r.stuck).toEqual([l.id])
    expect(requireLoop(db, l.id).stuck_reason).toMatch(new RegExp(`card #${blocked} "Blocked job" is blocked and no decision is open about it`))

    const d = raiseDecision(db, { objective_id: blocked, workspace: WS, source: 'worker', briefing: null, raw_note: 'Need a key', allowIncomplete: true })
    expect(d.ok).toBe(true)
    expect(runLoopSweep(db, deps).unstuck).toEqual([l.id])
  })

  it('a: a stalled card counts only with a configured window; a card waiting only on a secret does not count', () => {
    const idle = card('Idle job', 'working', { last_meaningful_progress_at: new Date(Date.now() - 5 * HOUR).toISOString() })
    const l = newLoop('Stall loop', [idle, card('Needs a key', 'working', { needs_secret: '[{"name":"X_KEY","reason":"r"}]', session_id: 'live' })])
    expect(runLoopSweep(db, deps).stuck).toEqual([])
    setting('accountability_stalled_after_minutes', '60')
    expect(runLoopSweep(db, deps).stuck).toEqual([l.id])
    expect(requireLoop(db, l.id).stuck_reason).toMatch(/is stalled/)
  })

  it('c: nothing running and the owner idle for 24 hours → stuck', () => {
    const l = newLoop('Finished cards', [card('Done job', 'done')])
    expect(runLoopSweep(db, deps, later(23)).stuck).toEqual([])
    expect(runLoopSweep(db, deps, later(25)).stuck).toEqual([l.id])
    expect(requireLoop(db, l.id).stuck_reason).toMatch(/no card is open and operation-kit-dev has done nothing on it for 25 hours/)
  })

  it('a stuck loop that went to review is set back to ok without a wake', () => {
    const done = card('Done job', 'done')
    const l = newLoop('Will be completed', [done])
    runLoopSweep(db, deps, later(25))
    expect(requireLoop(db, l.id).health).toBe('stuck')
    rec.wakes = []
    completeLoop(db, l.id, { actor: DEV, summary: 'All done', outcomes: [{ criterion: 'KB rebuilt', evidence: `card #${done}` }] })
    expect(runLoopSweep(db, deps).unstuck).toEqual([l.id])
    expect(events(l.id, 'unstuck')[0].body).toContain('the loop is review')
    expect(rec.wakes).toEqual([])
  })
})

describe('3. idle nudges', () => {
  it('only for an awake High Agency owner, after loops_idle_nudge_hours, keyed on the quiet stretch', () => {
    const l = newLoop('Quiet HA loop', [card('Running', 'working', { session_id: 'live' })])
    expect(runLoopSweep(db, deps, later(13)).nudged).toEqual([])
    rec.awake = new Set(['operation-kit-dev'])
    expect(runLoopSweep(db, deps, later(11)).nudged).toEqual([])
    const r = runLoopSweep(db, deps, later(13))
    expect(r.nudged).toEqual([l.id])
    const w = rec.wakes.find(x => x.kind === 'idle')!
    expect(w.loopId).toBe(l.id)
    runLoopSweep(db, deps, later(14))
    const again = rec.wakes.filter(x => x.kind === 'idle')
    expect(again).toHaveLength(2)
    expect(again[1].sourceId).toBe(again[0].sourceId) // the outbox dedups on this: one nudge per stretch
  })

  it('a stuck loop gets the stuck wake, not an idle nudge', () => {
    rec.awake = new Set(['operation-kit-dev'])
    const l = newLoop('Stuck HA loop', [card('Running', 'working', { session_id: 'live' })])
    runLoopSweep(db, deps, later(49))
    expect(rec.wakes.filter(w => w.loopId === l.id).map(w => w.kind)).toEqual(['stuck'])
  })
})

describe('4. loop-only decisions on a closed loop', () => {
  it('are withdrawn', () => {
    const l = newLoop('Closed with an ask')
    const d = raiseDecision(db, { loop_id: l.id, workspace: WS, source: 'bot', briefing: null, raw_note: 'Migrate old notes?', allowIncomplete: true })
    expect(d.ok).toBe(true)
    db.prepare("UPDATE loops SET state = 'closed' WHERE id = ?").run(l.id)
    runLoopSweep(db, deps)
    expect(rec.cleared).toContain(l.id)
  })
})

describe('5. notifications (§11)', () => {
  it('first run never announces history', () => {
    const done = card('Done', 'done')
    const l = newLoop('Old review', [done])
    completeLoop(db, l.id, { actor: DEV, summary: 's', outcomes: [{ criterion: 'c', evidence: 'e' }] })
    setting(NOTIFY_EVENT_CURSOR, null)
    runLoopSweep(db, deps)
    expect(rec.notes).toEqual([])
  })

  it('review: one alert per review round, cleared when a person closes it', () => {
    const done = card('Done', 'done')
    const l = newLoop('Review me', [done])
    completeLoop(db, l.id, { actor: DEV, summary: 'All done', outcomes: [{ criterion: 'KB rebuilt', evidence: `card #${done}` }] })
    runLoopSweep(db, deps)
    expect(rec.notes).toEqual([expect.objectContaining({ kind: 'review', dedup_key: reviewAlertKey(l.id), url: `https://ok.example/loops/${l.id}` })])
    expect(rec.notes[0].title).toContain(`L-${l.id}`)
    const admin = Number(db.prepare("INSERT INTO users (username, password_hash, role) VALUES ('sweep-admin', 'x', 'admin')").run().lastInsertRowid)
    closeLoop(db, l.id, { actor: { type: 'person', userId: admin }, note: 'Good' })
    runLoopSweep(db, deps)
    expect(rec.resolved).toContain(reviewAlertKey(l.id))
    expect(rec.notes).toHaveLength(1)
  })

  it('stuck raises loops:stuck and unstuck clears it; handoff raises loops:handoff', () => {
    const l = newLoop('Stuck alert', [card('Running', 'working', { session_id: 'live' })])
    runLoopSweep(db, deps, later(49))
    runLoopSweep(db, deps, later(49)) // the stuck event is read on the next pass
    expect(rec.notes.filter(n => n.kind === 'stuck').map(n => n.dedup_key)).toEqual([stuckAlertKey(l.id)])
    postLoopUpdate(db, l.id, { actor: DEV, body: 'Moving' })
    runLoopSweep(db, deps)
    runLoopSweep(db, deps)
    expect(rec.resolved).toContain(stuckAlertKey(l.id))

    handoffLoop(db, l.id, { actor: DEV, toBot: 'legal-bot', note: 'This is legal work', checkBot: () => null })
    runLoopSweep(db, deps)
    expect(rec.notes.filter(n => n.kind === 'handoff')).toEqual([expect.objectContaining({ dedup_key: expect.stringMatching(new RegExp(`^loops:handoff:${l.id}:\\d+$`)) })])
  })
})

describe('F7: notify cursor and decision withdrawal errors', () => {
  it('a notify throw mid-batch resumes at the failed event, never re-sending earlier ones', () => {
    const a = newLoop('Notify A', [card('Done A', 'done')])
    const b = newLoop('Notify B', [card('Done B', 'done')])
    completeLoop(db, a.id, { actor: DEV, summary: 's', outcomes: [{ criterion: 'c', evidence: 'e' }] })
    completeLoop(db, b.id, { actor: DEV, summary: 's', outcomes: [{ criterion: 'c', evidence: 'e' }] })
    const aEvent = events(a.id, 'marked_complete')[0].id
    const bEvent = events(b.id, 'marked_complete')[0].id
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      let fail = true
      const flaky = { ...deps, notify: (n: { kind: string; dedup_key: string; url: string; title: string }) => {
        if (fail && n.dedup_key === reviewAlertKey(b.id)) throw new Error('bell down')
        rec.notes.push(n)
      } }
      runLoopSweep(db, flaky)
      expect(rec.notes.map(n => n.dedup_key)).toEqual([reviewAlertKey(a.id)])
      const stored = (db.prepare('SELECT value FROM settings WHERE key = ?').get(NOTIFY_EVENT_CURSOR) as { value: string }).value
      expect(Number(stored)).toBe(aEvent)
      expect(Number(stored)).toBeLessThan(bEvent)
      fail = false
      runLoopSweep(db, flaky)
      expect(rec.notes.map(n => n.dedup_key)).toEqual([reviewAlertKey(a.id), reviewAlertKey(b.id)])
    } finally {
      warn.mockRestore()
    }
  })

  it('logs a real decision-withdrawal failure; a missing table stays quiet', () => {
    const l = newLoop('Withdraw fails')
    raiseDecision(db, { loop_id: l.id, workspace: WS, source: 'bot', briefing: null, raw_note: 'Ask?', allowIncomplete: true })
    db.prepare("UPDATE loops SET state = 'closed' WHERE id = ?").run(l.id)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      runLoopSweep(db, { ...deps, clearLoopDecisions: () => { throw new Error('database is locked') } })
      expect(warn.mock.calls.some(c => String(c[0]).includes('decision withdrawal failed') && String(c[1]).includes('database is locked'))).toBe(true)
      warn.mockClear()
      runLoopSweep(db, { ...deps, clearLoopDecisions: () => { throw new Error('no such table: decisions') } })
      expect(warn.mock.calls.some(c => String(c[0]).includes('decision withdrawal failed'))).toBe(false)
    } finally {
      warn.mockRestore()
    }
  })
})

describe('notification types', () => {
  it('loops:review, loops:stuck and loops:handoff are all on by default (obj 902818)', async () => {
    const { isNotificationTypeEnabled, NOTIFICATION_TYPES } = await import('../notifier.js')
    expect(isNotificationTypeEnabled('loops:review')).toBe(true)
    expect(isNotificationTypeEnabled('loops:stuck')).toBe(true)
    expect(isNotificationTypeEnabled('loops:handoff')).toBe(true)
    for (const k of ['loops:review', 'loops:stuck', 'loops:handoff']) {
      expect(NOTIFICATION_TYPES.find(t => t.key === k)?.reason.length).toBeGreaterThan(10)
    }
  })

  it('an install may still mute loops:stuck or loops:handoff explicitly', async () => {
    const { isNotificationTypeEnabled } = await import('../notifier.js')
    db.prepare("INSERT INTO settings (key, value) VALUES ('notify:loops:stuck', '0')").run()
    expect(isNotificationTypeEnabled('loops:stuck')).toBe(false)
    expect(isNotificationTypeEnabled('loops:handoff')).toBe(true)
  })
})
