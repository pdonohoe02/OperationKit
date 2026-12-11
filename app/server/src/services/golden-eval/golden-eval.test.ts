// Golden runner, triggers, dedupe, spend caps, diff and the regression card (obj 902573).
// The model is always a fake (CI spends nothing); the code-fix test runner is the
// real locked-down Node run.
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import type { ModelEngine } from '@operationkit/shared'

const TMP_DB = path.join(os.tmpdir(), `cc-golden-eval-test-${process.pid}-${Date.now()}.db`)
process.env.DB_PATH = TMP_DB
delete process.env.CC_GOLDEN_AUTO_ENABLED
delete process.env.CC_GOLDEN_KILLED

const { initDb, getDb } = await import('../../db/index.js')
const { loadGoldenSet } = await import('./fixtures.js')
const { detectModelChanges, listModelsInUse, fingerprintKey } = await import('./models.js')
const { runGoldenForModel, goldenSpentToday, GoldenEngineUnsupportedError } = await import('./runner.js')
const { goldenTick, runGoldenNow, isGoldenAutoEnabled, closeInterruptedRuns, isoWeekKey } = await import('./scheduler.js')
const { GOOD_ANSWERS, BAD_ANSWERS } = await import('./golden-answers.fixture.js')

type Reply = { text: string; costUsd: number; tokens: number; servedModel?: string | null; seat?: string | null }

const MODEL = 'claude-golden-test'
const OTHER = 'claude-golden-other'
const SET = loadGoldenSet()

function db() { return getDb() }

/** Fake model: good answers unless a case id is listed as bad. */
function fakeCaller(opts: { bad?: string[]; cost?: number; served?: string } = {}) {
  const calls: Array<{ model: string; prompt: string }> = []
  const caller = async (req: { model: string; prompt: string; system: string; engine: ModelEngine }): Promise<Reply> => {
    calls.push({ model: req.model, prompt: req.prompt })
    const c = SET.cases.find(x => x.prompt === req.prompt)!
    const text = opts.bad?.includes(c.id) ? BAD_ANSWERS[c.id] : GOOD_ANSWERS[c.id]
    return { text, costUsd: opts.cost ?? 0.1, tokens: 1000, servedModel: opts.served ?? `${req.model}-20991201`, seat: 'seat-a' }
  }
  return { caller, calls }
}

let botModels: Array<[string, string]> = []
let cli = '2.0.0'
const inUse = {
  defaultModel: () => MODEL,
  plannerModel: () => MODEL,
  gruntModel: () => MODEL,
  reviewerModel: () => MODEL,
  botModels: () => botModels,
}
const fp = (served: string | null = null, c: string | null = '2.0.0') => ({ served, cli: c, label: 'Golden Test', relisted_at: null })

function setSetting(key: string, value: string | null) {
  if (value === null) db().prepare('DELETE FROM settings WHERE key = ?').run(key)
  else db().prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value)
}

function refreshReport(at: string, p: { added?: string[]; updated?: string[]; missing?: string[] }) {
  setSetting('model_refresh_last', JSON.stringify({
    trigger: 'scheduled', started_at: at, finished_at: at,
    providers: [{ provider: 'anthropic', engine: 'claude', status: 'ok', added: p.added ?? [], updated: p.updated ?? [], missing: p.missing ?? [] }],
  }))
}

beforeAll(() => {
  if (fs.existsSync(TMP_DB)) fs.unlinkSync(TMP_DB)
  initDb()
  db().prepare("INSERT OR IGNORE INTO workspaces (slug, name) VALUES ('operationkit', 'Operation Kit')").run()
})
afterAll(() => {
  try { getDb().close() } catch {}
  for (const s of ['', '-wal', '-shm']) {
    const f = `${TMP_DB}${s}`
    if (fs.existsSync(f)) fs.unlinkSync(f)
  }
})
beforeEach(() => {
  for (const t of ['golden_runs', 'golden_case_results', 'golden_model_fingerprints', 'golden_regressions', 'golden_state']) db().exec(`DELETE FROM ${t}`)
  db().exec("DELETE FROM objectives WHERE origin = 'golden-eval'")
  db().exec("DELETE FROM session_usage_daily WHERE session_id LIKE 'golden:%' OR session_id LIKE 'card-%'")
  db().exec(`DELETE FROM models WHERE id IN ('${MODEL}', '${OTHER}')`)
  db().prepare("INSERT INTO models (id, label, engine, enabled, is_default, is_planner, sort_order) VALUES (?, 'Golden Test', 'claude', 1, 0, 0, 1)").run(MODEL)
  for (const k of ['golden_auto_enabled', 'golden_killed', 'golden_run_max_usd', 'golden_day_max_usd', 'model_refresh_last']) setSetting(k, null)
  botModels = []
  cli = '2.0.0'
})

const detect = () => detectModelChanges(db(), { ...inUse, cliVersion: () => cli })

describe('which models are covered', () => {
  it('lists enabled models in use with their roles, never a disabled or unused one', () => {
    db().prepare("INSERT INTO models (id, label, engine, enabled, sort_order) VALUES (?, 'Other', 'codex', 0, 2)").run(OTHER)
    botModels = [['helper-bot', OTHER], ['cto-bot', MODEL]]
    let list = listModelsInUse(db(), inUse)
    expect(list.map(m => m.id)).toEqual([MODEL]) // OTHER is disabled
    expect(list[0].roles).toEqual(['default', 'planner', 'grunt', 'reviewer', 'bot:cto-bot'])
    db().prepare('UPDATE models SET enabled = 1 WHERE id = ?').run(OTHER)
    list = listModelsInUse(db(), inUse)
    expect(list.find(m => m.id === OTHER)).toMatchObject({ engine: 'codex', roles: ['bot:helper-bot'] })
  })
})

describe('trigger detection', () => {
  it('first tick is a baseline: nothing triggers; no change after that = no trigger', () => {
    expect(detect()).toEqual([])
    expect(detect()).toEqual([])
  })

  it('a new dated snapshot served behind the same id is a change (served unknown → known is not)', () => {
    detect()
    db().prepare("INSERT INTO session_usage_daily (session_id, day, model, cost_usd, tokens) VALUES ('card-1', '2099-01-01', ?, 0, 0)").run(`${MODEL}-20990101`)
    expect(detect()).toEqual([]) // learning, not a change
    db().prepare("INSERT INTO session_usage_daily (session_id, day, model, cost_usd, tokens) VALUES ('card-2', '2099-02-01', ?, 0, 0)").run(`${MODEL}-20990201`)
    const ch = detect()
    expect(ch).toHaveLength(1)
    expect(ch[0].reasons.join()).toMatch(/now serves claude-golden-test-20990201 \(was claude-golden-test-20990101\)/)
  })

  it('a different model id that only shares a prefix is not mistaken for a snapshot', () => {
    detect()
    db().prepare("INSERT INTO session_usage_daily (session_id, day, model, cost_usd, tokens) VALUES ('card-3', '2099-03-01', ?, 0, 0)").run(`${MODEL}-5`)
    detect()
    const row = db().prepare('SELECT served_model FROM golden_model_fingerprints WHERE model = ?').get(MODEL) as { served_model: string | null }
    expect(row.served_model).toBeNull()
  })

  it('a newer CLI version is a change', () => {
    detect()
    cli = '2.1.0'
    const ch = detect()
    expect(ch).toHaveLength(1)
    expect(ch[0].reasons.join()).toMatch(/CLI changed from 2.0.0 to 2.1.0/)
    expect(detect()).toEqual([])
  })

  it('a provider relabel (model-refresh updated[]) is a change', () => {
    detect()
    db().prepare("UPDATE models SET label = 'Golden Test v2' WHERE id = ?").run(MODEL)
    refreshReport('2099-01-01T00:00:00Z', { updated: [MODEL] })
    const ch = detect()
    expect(ch).toHaveLength(1)
    expect(ch[0].reasons.join(' | ')).toMatch(/changed its display name/)
    expect(ch[0].reasons.join(' | ')).toMatch(/"Golden Test" to "Golden Test v2"/)
  })

  it('a new id from model-refresh (added[]) that is in use is a change; the same report is read once', () => {
    detect()
    refreshReport('2099-01-02T00:00:00Z', { added: [MODEL] })
    expect(detect().map(c => c.model.id)).toEqual([MODEL])
    expect(detect()).toEqual([])
  })

  it('an id that comes back after going missing is a change', () => {
    detect()
    refreshReport('2099-01-03T00:00:00Z', { missing: [MODEL] })
    expect(detect()).toEqual([])
    refreshReport('2099-01-04T00:00:00Z', { missing: [] })
    const ch = detect()
    expect(ch).toHaveLength(1)
    expect(ch[0].reasons.join()).toMatch(/listed it again/)
    expect(ch[0].fingerprint.relisted_at).toBe('2099-01-04T00:00:00Z')
  })

  it('a model newly put in use that was never tested is a change', () => {
    detect()
    db().prepare("INSERT INTO models (id, label, engine, enabled, sort_order) VALUES (?, 'Other', 'claude', 1, 2)").run(OTHER)
    botModels = [['helper-bot', OTHER]]
    const ch = detect()
    expect(ch.map(c => c.model.id)).toEqual([OTHER])
    expect(ch[0].reasons.join()).toMatch(/newly in use and has never been tested/)
  })
})

describe('scheduler switch, auto runs and dedupe', () => {
  it('does nothing while the switch is off (the default), even when a model changed', async () => {
    expect(isGoldenAutoEnabled(db(), {})).toBe(false)
    detect()
    cli = '9.9.9'
    const { caller, calls } = fakeCaller()
    expect(await goldenTick(db(), { inUse, caller, cliVersion: () => cli }, {})).toEqual([])
    expect(calls).toHaveLength(0)
  })

  it('the kill switch wins over the switch', async () => {
    setSetting('golden_auto_enabled', '1')
    setSetting('golden_killed', '1')
    const { caller, calls } = fakeCaller()
    expect(await goldenTick(db(), { inUse, caller, cliVersion: () => cli }, {})).toEqual([])
    expect(calls).toHaveLength(0)
  })

  it('with the switch on: a model change runs once, and the next ticks do not re-run the same version', async () => {
    setSetting('golden_auto_enabled', '1')
    const { caller, calls } = fakeCaller()
    const deps = { inUse, caller, cliVersion: () => cli }
    // A recent run so the weekly safety net stays quiet in this test.
    await runGoldenNow(db(), deps)
    calls.length = 0
    await goldenTick(db(), deps, {}) // baseline
    expect(calls).toHaveLength(0)
    cli = '2.5.0'
    const out = await goldenTick(db(), deps, {})
    expect(out).toHaveLength(1)
    expect(out[0]).toMatchObject({ trigger: 'auto', status: 'passed' })
    expect(out[0].reason).toMatch(/CLI changed from 2.0.0 to 2.5.0/)
    expect(calls).toHaveLength(SET.cases.length)
    await goldenTick(db(), deps, {})
    await goldenTick(db(), deps, {})
    expect(calls).toHaveLength(SET.cases.length)
    const autoRuns = db().prepare("SELECT dedupe_key FROM golden_runs WHERE trigger = 'auto'").all() as Array<{ dedupe_key: string }>
    expect(autoRuns).toHaveLength(1)
    expect(autoRuns[0].dedupe_key).toMatch(new RegExp(`^auto:${MODEL}:[0-9a-f]{16}:${SET.version}$`))
  })

  it('the same model + version + set version runs once even when asked twice (survives a restart: the key is in the DB)', async () => {
    const { caller, calls } = fakeCaller()
    const key = `auto:${MODEL}:${fingerprintKey(fp())}:${SET.version}`
    const first = await runGoldenForModel(db(), { model: MODEL, engine: 'claude', trigger: 'auto', reason: 'x', fingerprint: fp(), dedupeKey: key, caller, set: SET })
    const second = await runGoldenForModel(db(), { model: MODEL, engine: 'claude', trigger: 'auto', reason: 'x', fingerprint: fp(), dedupeKey: key, caller, set: SET })
    expect(first.status).toBe('passed')
    expect(second.status).toBe('duplicate')
    expect(second.run_id).toBe(first.run_id)
    expect(calls).toHaveLength(SET.cases.length)
  })

  it('never runs the same model twice at once', async () => {
    let release!: () => void
    const gate = new Promise<void>(r => { release = r })
    const { caller } = fakeCaller()
    const slow = async (req: Parameters<typeof caller>[0]) => { await gate; return caller(req) }
    const a = runGoldenForModel(db(), { model: MODEL, engine: 'claude', trigger: 'manual', reason: 'a', fingerprint: fp(), caller: slow, set: SET })
    const b = await runGoldenForModel(db(), { model: MODEL, engine: 'claude', trigger: 'manual', reason: 'b', fingerprint: fp(), caller: slow, set: SET })
    expect(b.status).toBe('already_running')
    release()
    expect((await a).status).toBe('passed')
    expect((db().prepare('SELECT COUNT(*) AS n FROM golden_runs').get() as { n: number }).n).toBe(1)
  })

  it('weekly runs a model once per ISO week and skips one tested in the last 7 days', async () => {
    setSetting('golden_auto_enabled', '1')
    const { caller, calls } = fakeCaller()
    const now = () => new Date('2099-06-10T12:00:00Z')
    const deps = { inUse, caller, cliVersion: () => cli, now }
    const out = await goldenTick(db(), deps, {})
    expect(out.map(r => r.trigger)).toEqual(['weekly'])
    expect(calls).toHaveLength(SET.cases.length)
    await goldenTick(db(), deps, {})
    expect(calls).toHaveLength(SET.cases.length)
    expect(isoWeekKey(new Date('2099-06-10T12:00:00Z'))).toMatch(/^2099-W\d\d$/)
  })

  it('a run left "running" by a restart is closed as interrupted', () => {
    db().prepare(`INSERT INTO golden_runs (model, golden_set_version, fingerprint, trigger, status) VALUES (?, 1, 'x', 'manual', 'running')`).run(MODEL)
    expect(closeInterruptedRuns(db())).toBe(1)
    expect(db().prepare('SELECT status, error FROM golden_runs').get()).toMatchObject({ status: 'error', error: expect.stringMatching(/restart/) })
  })
})

describe('recording and spend caps', () => {
  it('records pass/fail, score, cost, tokens, latency, model, set version and trigger per case, and the spend in the cost table', async () => {
    const { caller } = fakeCaller({ cost: 0.25 })
    const r = await runGoldenForModel(db(), { model: MODEL, engine: 'claude', trigger: 'manual', reason: 'Run now', fingerprint: fp(), caller, set: SET })
    expect(r.status).toBe('passed')
    const rows = db().prepare('SELECT * FROM golden_case_results WHERE run_id = ? ORDER BY id').all(r.run_id) as Array<Record<string, unknown>>
    expect(rows).toHaveLength(SET.cases.length)
    for (const row of rows) {
      expect(row).toMatchObject({ status: 'passed', passed: 1, score: 1, cost_usd: 0.25, tokens: 1000, model: MODEL, golden_set_version: SET.version, trigger: 'manual', served_model: `${MODEL}-20991201`, seat: 'seat-a' })
      expect(typeof row.latency_ms).toBe('number')
    }
    const run = db().prepare('SELECT * FROM golden_runs WHERE id = ?').get(r.run_id) as Record<string, number>
    expect(run.cost_usd).toBeCloseTo(0.25 * SET.cases.length)
    expect(run.tokens).toBe(1000 * SET.cases.length)
    const usage = db().prepare("SELECT session_id, objective_id, account_id, cost_usd FROM session_usage_daily WHERE session_id LIKE 'golden:%'").all() as Array<{ session_id: string; objective_id: null; account_id: string }>
    expect(usage).toHaveLength(SET.cases.length)
    expect(usage.every(u => u.session_id.startsWith(`golden:${r.run_id}:`) && u.objective_id === null && u.account_id === 'seat-a')).toBe(true)
  })

  it('stops BEFORE a case that would pass the per-run cap and keeps the partial results as capped', async () => {
    setSetting('golden_run_max_usd', '5')
    const { caller, calls } = fakeCaller({ cost: 2 })
    const r = await runGoldenForModel(db(), { model: MODEL, engine: 'claude', trigger: 'manual', reason: 'x', fingerprint: fp(), caller, set: SET })
    expect(r.status).toBe('capped')
    expect(calls).toHaveLength(2) // $2 + $2; a third would make $6 > $5
    expect(r.cost_usd).toBe(4)
    expect(r.cases.map(c => c.status)).toEqual(['passed', 'passed', 'not_run', 'not_run', 'not_run'])
    expect(r.capped_reason).toMatch(/\$5\.00 per-run limit/)
    expect((db().prepare('SELECT status, cases_run, capped_reason FROM golden_runs WHERE id = ?').get(r.run_id) as Record<string, unknown>)).toMatchObject({ status: 'capped', cases_run: 2 })
  })

  it('uses the last known cost of a case as the estimate, so even the first case is not started over the cap', async () => {
    const { caller } = fakeCaller({ cost: 3 })
    await runGoldenForModel(db(), { model: MODEL, engine: 'claude', trigger: 'manual', reason: 'x', fingerprint: fp(), caller, set: SET.cases.length ? { ...SET, cases: SET.cases.slice(0, 1) } : SET })
    setSetting('golden_run_max_usd', '2')
    const { caller: c2, calls } = fakeCaller({ cost: 3 })
    const r = await runGoldenForModel(db(), { model: MODEL, engine: 'claude', trigger: 'manual', reason: 'x', fingerprint: fp(), caller: c2, set: SET })
    expect(calls).toHaveLength(0)
    expect(r.status).toBe('capped')
  })

  it('stops at the per-day cap, counting every golden run today', async () => {
    setSetting('golden_day_max_usd', '3')
    const { caller } = fakeCaller({ cost: 1 })
    const first = await runGoldenForModel(db(), { model: MODEL, engine: 'claude', trigger: 'manual', reason: 'x', fingerprint: fp(), caller, set: { ...SET, cases: SET.cases.slice(0, 2) } })
    expect(first.status).toBe('passed')
    expect(goldenSpentToday(db())).toBeCloseTo(2)
    const { caller: c2, calls } = fakeCaller({ cost: 1 })
    const second = await runGoldenForModel(db(), { model: MODEL, engine: 'claude', trigger: 'manual', reason: 'x', fingerprint: fp(), caller: c2, set: SET })
    expect(second.status).toBe('capped')
    expect(calls).toHaveLength(1) // $2 today + $1 = $3; the next would pass $3
    expect(second.capped_reason).toMatch(/daily limit/)
  })

  it('an engine with no model-call path is recorded as skipped, not failed', async () => {
    const caller = async () => { throw new GoldenEngineUnsupportedError('Codex has no direct model-call path yet.') }
    const r = await runGoldenForModel(db(), { model: MODEL, engine: 'codex', trigger: 'manual', reason: 'x', fingerprint: fp(), caller, set: SET })
    expect(r.status).toBe('skipped')
    expect(r.cases.every(c => c.status === 'skipped')).toBe(true)
  })
})

describe('diff against the last passing run, and the one regression card', () => {
  function snapshot() {
    const d = db()
    return {
      models: d.prepare('SELECT * FROM models ORDER BY id').all(),
      settings: d.prepare('SELECT key, value FROM settings ORDER BY key').all(),
      loopsEnabled: d.prepare("SELECT value FROM settings WHERE key = 'loops_enabled'").get(),
      fullAuto: d.prepare('SELECT * FROM bot_full_auto ORDER BY workspace, slug').all(),
    }
  }

  it('flags a case that flipped from pass to fail, files ONE card per model version, and changes nothing else', async () => {
    const good = fakeCaller({ cost: 0.1 })
    const base = await runGoldenForModel(db(), { model: MODEL, engine: 'claude', trigger: 'manual', reason: 'baseline', fingerprint: fp('a-1'), caller: good.caller, set: SET })
    expect(base.status).toBe('passed')
    expect(base.diff).toBeNull() // nothing to compare against yet

    const before = snapshot()
    const bad = fakeCaller({ cost: 0.2, bad: ['plan-card', 'code-fix'] })
    const r = await runGoldenForModel(db(), { model: MODEL, engine: 'claude', trigger: 'auto', reason: 'Model changed', fingerprint: fp('a-2'), caller: bad.caller, set: SET })
    expect(r.status).toBe('failed')
    expect(r.regression).toBe(true)
    expect(r.diff!.compare_run_id).toBe(base.run_id)
    expect(r.diff!.cases.filter(c => c.flipped === 'pass_to_fail').map(c => c.case_id)).toEqual(['plan-card', 'code-fix'])
    expect(r.diff!.cost_delta_usd).toBeCloseTo(0.5)
    expect(r.regression_card_id).toBeGreaterThan(0)

    const card = db().prepare('SELECT * FROM objectives WHERE id = ?').get(r.regression_card_id) as Record<string, unknown>
    expect(card).toMatchObject({ workspace: 'operationkit', owner_bot: 'Operation Kit', origin: 'golden-eval', status: 'queue' })
    expect(String(card.queue_hold)).toMatch(/person decides/)
    expect(String(card.title)).toContain(MODEL)
    expect(String(card.description)).toMatch(/plan-card/)
    expect(String(card.description)).toMatch(/code-fix/)
    expect(String(card.description)).toMatch(/served a-2/)
    expect(String(card.description)).toMatch(/served a-1/)
    expect(String(card.description)).toMatch(new RegExp(`golden_run=${r.run_id}`))

    // Same model version again (another run, or after a restart): no second card.
    const again = await runGoldenForModel(db(), { model: MODEL, engine: 'claude', trigger: 'manual', reason: 'again', fingerprint: fp('a-2'), caller: bad.caller, set: SET })
    expect(again.regression).toBe(true)
    expect(again.regression_card_id).toBeNull()
    expect((db().prepare("SELECT COUNT(*) AS n FROM objectives WHERE origin = 'golden-eval'").get() as { n: number }).n).toBe(1)
    expect((db().prepare('SELECT COUNT(*) AS n FROM golden_regressions').get() as { n: number }).n).toBe(1)

    // A regression never switches, disables or enables a model, writes a setting,
    // or touches loops_enabled / Full Auto.
    expect(snapshot()).toEqual(before)
  })

  it('a new model version that regresses again files its own card', async () => {
    const good = fakeCaller()
    await runGoldenForModel(db(), { model: MODEL, engine: 'claude', trigger: 'manual', reason: 'b', fingerprint: fp('v1'), caller: good.caller, set: SET })
    const bad = fakeCaller({ bad: ['decision-summary'] })
    const r1 = await runGoldenForModel(db(), { model: MODEL, engine: 'claude', trigger: 'auto', reason: 'c', fingerprint: fp('v2'), caller: bad.caller, set: SET })
    const r2 = await runGoldenForModel(db(), { model: MODEL, engine: 'claude', trigger: 'auto', reason: 'c', fingerprint: fp('v3'), caller: bad.caller, set: SET })
    expect(r1.regression_card_id).toBeGreaterThan(0)
    expect(r2.regression_card_id).toBeGreaterThan(0)
    expect(r2.regression_card_id).not.toBe(r1.regression_card_id)
  })

  it('a score drop past the threshold counts as a regression even when the case still passes', async () => {
    const strict = { ...SET, scoreDropThreshold: 0.1 }
    const good = fakeCaller()
    await runGoldenForModel(db(), { model: MODEL, engine: 'claude', trigger: 'manual', reason: 'b', fingerprint: fp('s1'), caller: good.caller, set: strict })
    // Drop the optional Risks section: plan-card still passes (score 7/8 >= 0.8) but lost 0.125.
    const noRisks = async (req: { prompt: string; model: string; system: string; engine: ModelEngine }) => {
      const r = await good.caller(req)
      return req.prompt.includes('Last contacted') ? { ...r, text: r.text.replace(/## Risks[\s\S]*$/, '') } : r
    }
    const r = await runGoldenForModel(db(), { model: MODEL, engine: 'claude', trigger: 'manual', reason: 'c', fingerprint: fp('s2'), caller: noRisks, set: strict })
    const plan = r.diff!.cases.find(c => c.case_id === 'plan-card')!
    expect(plan.after.passed).toBe(true)
    expect(plan.flipped).toBeNull()
    expect(plan.score_delta).toBeCloseTo(-0.125)
    expect(plan.regressed).toBe(true)
    expect(r.regression).toBe(true)
  })

  it('compares with the last PASSING run, not just the last run; cases that did not run are never a regression', async () => {
    const good = fakeCaller()
    const pass = await runGoldenForModel(db(), { model: MODEL, engine: 'claude', trigger: 'manual', reason: 'b', fingerprint: fp('p1'), caller: good.caller, set: SET })
    const bad = fakeCaller({ bad: ['plan-card'] })
    await runGoldenForModel(db(), { model: MODEL, engine: 'claude', trigger: 'manual', reason: 'f', fingerprint: fp('p2'), caller: bad.caller, set: SET })
    setSetting('golden_run_max_usd', '0.15')
    const capped = await runGoldenForModel(db(), { model: MODEL, engine: 'claude', trigger: 'manual', reason: 'c', fingerprint: fp('p3'), caller: good.caller, set: SET })
    expect(capped.status).toBe('capped')
    expect(capped.diff!.compare_run_id).toBe(pass.run_id)
    expect(capped.diff!.cases.filter(c => c.after.status === 'not_run').every(c => !c.regressed)).toBe(true)
    expect(capped.regression).toBe(false)
  })
})
