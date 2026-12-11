// ── Golden test runner (obj 902573) ──────────────────────────────────────────
// Runs the golden set (src/golden-set/) on ONE model and records every case:
// pass/fail, score, cost, tokens, latency, the model that answered, the set
// version and the trigger. Then it compares the run with the last PASSING run
// of the same model on the same set version and, on a regression, files ONE
// board card per model version.
//
// Spend: a hard cap per run (`golden_run_max_usd`, default $5) and per Eastern
// day (`golden_day_max_usd`, default $15). The running total is checked BEFORE
// each case, using that case's last known cost as the estimate; a run that
// would go over stops as `capped` and keeps what it has. A single case can
// still cost more than its estimate, so the most a run can overshoot is one
// case.
//
// Model calls go through the same Claude seat pool as chat and the LLM gateway
// (createClaudeCliBackend: pool seats with their own sign-in, cooldowns and
// rate-limit rotation respected, reserve seats left for cards). It never signs
// in anywhere new and never sees a credential. Engines with no direct model-call
// path yet (Codex, Grok, Gemini) are recorded as `skipped` with that reason.
//
// What a run NEVER does: switch a model, disable or enable a model, write a
// setting, or touch loops_enabled / Full Auto. Its writes are its own tables,
// one session_usage_daily row per case (so the spend shows in the cost views,
// tagged `golden:<run>:<case>`) and, on a regression, one held board card.
import type Database from 'better-sqlite3'
import type { ModelEngine, ServerMessage } from '@operationkit/shared'
import { readSetting } from '../../lib/settings.js'
import { easternDayKey } from '../../lib/eastern-day.js'
import { resolvePublicBaseUrl } from '../../lib/public-url.js'
import { defaultModelIdIn } from '../model-registry.js'
import { loadGoldenSet, type GoldenCase, type GoldenSet } from './fixtures.js'
import { scoreCase, nodeCodeFixTestRunner, type CodeFixTestRunner, type CheckOutcome } from './scoring.js'
import { describeFingerprint, fingerprintKey, type Fingerprint } from './models.js'

export type GoldenTrigger = 'auto' | 'manual' | 'weekly' | 'test'
export type GoldenRunStatus = 'running' | 'passed' | 'failed' | 'capped' | 'skipped' | 'error'
export type GoldenCaseStatus = 'passed' | 'failed' | 'skipped' | 'error' | 'not_run'

export interface GoldenModelRequest {
  model: string
  engine: ModelEngine
  system: string
  prompt: string
}

export interface GoldenModelReply {
  text: string
  costUsd: number
  tokens: number
  /** The model name the provider actually answered with, when the stream said. */
  servedModel?: string | null
  cliVersion?: string | null
  /** Seat id that answered (a label, never a credential). */
  seat?: string | null
}

export type GoldenModelCaller = (req: GoldenModelRequest) => Promise<GoldenModelReply>

/** Thrown by a caller for an engine it cannot run; the run is then `skipped`. */
export class GoldenEngineUnsupportedError extends Error {}

export const RUN_CAP_SETTING = 'golden_run_max_usd'
export const DAY_CAP_SETTING = 'golden_day_max_usd'
export const REGRESSION_WORKSPACE_SETTING = 'golden_regression_workspace'
export const DEFAULT_RUN_CAP_USD = 5
export const DEFAULT_DAY_CAP_USD = 15
export const DEFAULT_REGRESSION_WORKSPACE = 'operationkit'
export const REGRESSION_OWNER_BOT = 'Operation Kit'

function numSetting(db: Database.Database, key: string, fallback: number): number {
  const raw = readSetting(db, key)
  const n = raw === null ? NaN : Number(raw)
  return Number.isFinite(n) && n >= 0 ? n : fallback
}

export function goldenCaps(db: Database.Database): { runUsd: number; dayUsd: number } {
  return { runUsd: numSetting(db, RUN_CAP_SETTING, DEFAULT_RUN_CAP_USD), dayUsd: numSetting(db, DAY_CAP_SETTING, DEFAULT_DAY_CAP_USD) }
}

/** Golden spend so far on the Eastern calendar day of `now`. */
export function goldenSpentToday(db: Database.Database, now: Date = new Date()): number {
  const today = easternDayKey(now)
  const rows = db
    .prepare(`SELECT cost_usd, started_at FROM golden_runs WHERE started_at >= datetime(?, '-2 days')`)
    .all(now.toISOString().slice(0, 19).replace('T', ' ')) as Array<{ cost_usd: number; started_at: string }>
  return rows.filter(r => easternDayKey(`${r.started_at.replace(' ', 'T')}Z`) === today).reduce((s, r) => s + (r.cost_usd || 0), 0)
}

/**
 * Default model call: Claude-engine models through the seat pool, the same
 * backend the LLM gateway and flow llm nodes use. Loaded on first use so
 * importing the runner stays light (and tests never load it).
 */
export function seatPoolModelCaller(): GoldenModelCaller {
  let backend: ((req: { model: string; systemPrompt: string; prompt: string }) => Promise<{
    text: string; costUsd: number; usage: { total_tokens: number }; slot: string; servedModel?: string | null; cliVersion?: string | null
  }>) | null = null
  return async req => {
    if (req.engine !== 'claude') {
      throw new GoldenEngineUnsupportedError(`Golden tests can only call Claude-engine models today; ${req.engine} has no direct model-call path yet.`)
    }
    if (!backend) {
      const { createClaudeCliBackend } = await import('../llm-gateway/claude-cli-backend.js')
      backend = createClaudeCliBackend()
    }
    const r = await backend({ model: req.model, systemPrompt: req.system, prompt: req.prompt })
    return { text: r.text, costUsd: r.costUsd, tokens: r.usage.total_tokens, servedModel: r.servedModel ?? null, cliVersion: r.cliVersion ?? null, seat: r.slot }
  }
}

export interface RunGoldenOptions {
  model: string
  engine: ModelEngine
  trigger: GoldenTrigger
  /** Plain words: why this run happened. */
  reason: string
  fingerprint: Fingerprint
  /** Unique key; a second run with the same key is refused as a duplicate. Manual runs pass none. */
  dedupeKey?: string | null
  caller?: GoldenModelCaller
  testRunner?: CodeFixTestRunner
  set?: GoldenSet
  now?: () => Date
  broadcast?: (msg: ServerMessage) => void
}

export interface GoldenCaseRecord {
  case_id: string
  title: string
  kind: string
  status: GoldenCaseStatus
  passed: boolean
  score: number
  cost_usd: number
  tokens: number
  latency_ms: number
  served_model: string | null
  error: string | null
  checks: CheckOutcome[]
}

export interface GoldenDiffCase {
  case_id: string
  before: { passed: boolean; score: number } | null
  after: { status: GoldenCaseStatus; passed: boolean; score: number }
  flipped: 'pass_to_fail' | 'fail_to_pass' | null
  score_delta: number | null
  /** True when this case counts as a regression. */
  regressed: boolean
}

export interface GoldenDiff {
  compare_run_id: number
  compare_fingerprint: string | null
  cases: GoldenDiffCase[]
  cost_delta_usd: number
  latency_delta_ms: number
  score_drop_threshold: number
}

export interface GoldenRunSummary {
  run_id: number | null
  model: string
  status: GoldenRunStatus | 'duplicate' | 'already_running'
  trigger: GoldenTrigger
  reason: string
  cases: GoldenCaseRecord[]
  cost_usd: number
  tokens: number
  latency_ms: number
  capped_reason: string | null
  diff: GoldenDiff | null
  regression: boolean
  regression_card_id: number | null
  error: string | null
}

const inFlight = new Map<string, Promise<GoldenRunSummary>>()

/** Is a run for this model going right now (this process)? */
export function goldenRunInFlight(model: string): boolean {
  return inFlight.has(model)
}

/**
 * Run the golden set on one model. A second call for a model that is already
 * running gets `already_running` and starts nothing, so two runs of the same
 * model never overlap.
 */
export function runGoldenForModel(db: Database.Database, opts: RunGoldenOptions): Promise<GoldenRunSummary> {
  if (inFlight.has(opts.model)) {
    return Promise.resolve(emptySummary(opts, 'already_running', null, 'A golden run for this model is already going.'))
  }
  const p = doRun(db, opts).finally(() => inFlight.delete(opts.model))
  inFlight.set(opts.model, p)
  return p
}

function emptySummary(opts: RunGoldenOptions, status: GoldenRunSummary['status'], runId: number | null, error: string | null): GoldenRunSummary {
  return {
    run_id: runId, model: opts.model, status, trigger: opts.trigger, reason: opts.reason, cases: [], cost_usd: 0, tokens: 0,
    latency_ms: 0, capped_reason: null, diff: null, regression: false, regression_card_id: null, error,
  }
}

function isUniqueViolation(err: unknown): boolean {
  return /UNIQUE constraint failed/i.test(String((err as Error)?.message ?? err))
}

async function doRun(db: Database.Database, opts: RunGoldenOptions): Promise<GoldenRunSummary> {
  const now = opts.now ?? (() => new Date())
  const set = opts.set ?? loadGoldenSet()
  const caller = opts.caller ?? seatPoolModelCaller()
  const testRunner = opts.testRunner ?? nodeCodeFixTestRunner
  const caps = goldenCaps(db)
  const fpKey = fingerprintKey(opts.fingerprint)

  let runId: number
  try {
    runId = Number(db.prepare(
      `INSERT INTO golden_runs (model, engine, golden_set_version, fingerprint, fingerprint_json, trigger, reason, status, dedupe_key,
         cases_total, run_cap_usd, day_cap_usd, started_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'running', ?, ?, ?, ?, ?)`,
    ).run(
      opts.model, opts.engine, set.version, fpKey, JSON.stringify(opts.fingerprint), opts.trigger, opts.reason,
      opts.dedupeKey ?? null, set.cases.length, caps.runUsd, caps.dayUsd, now().toISOString().slice(0, 19).replace('T', ' '),
    ).lastInsertRowid)
  } catch (err) {
    if (isUniqueViolation(err)) {
      const existing = db.prepare('SELECT id FROM golden_runs WHERE dedupe_key = ?').get(opts.dedupeKey ?? null) as { id: number } | undefined
      return emptySummary(opts, 'duplicate', existing?.id ?? null, 'This model version was already tested on this golden set.')
    }
    throw err
  }

  const insCase = db.prepare(
    `INSERT INTO golden_case_results (run_id, case_id, kind, status, passed, score, checks_json, cost_usd, tokens, latency_ms,
       model, served_model, cli_version, seat, golden_set_version, trigger, error, output_excerpt)
     VALUES (@run_id, @case_id, @kind, @status, @passed, @score, @checks_json, @cost_usd, @tokens, @latency_ms,
       @model, @served_model, @cli_version, @seat, @golden_set_version, @trigger, @error, @output_excerpt)`,
  )
  const insUsage = db.prepare(
    'INSERT INTO session_usage_daily (session_id, day, model, account_id, objective_id, cost_usd, tokens) VALUES (?, ?, ?, ?, NULL, ?, ?)',
  )
  const lastCaseCost = db.prepare('SELECT cost_usd FROM golden_case_results WHERE model = ? AND case_id = ? AND status IN (\'passed\',\'failed\') ORDER BY id DESC LIMIT 1')

  const records: GoldenCaseRecord[] = []
  let spent = 0
  let tokens = 0
  let latency = 0
  let cappedReason: string | null = null
  let skippedReason: string | null = null
  let fatal: string | null = null
  const daySpentBefore = goldenSpentToday(db, now())

  const record = (c: GoldenCase, rec: Omit<GoldenCaseRecord, 'case_id' | 'title' | 'kind'>, extra: { cli?: string | null; seat?: string | null; excerpt?: string | null } = {}) => {
    const full: GoldenCaseRecord = { case_id: c.id, title: c.title, kind: c.kind, ...rec }
    records.push(full)
    insCase.run({
      run_id: runId, case_id: c.id, kind: c.kind, status: rec.status, passed: rec.passed ? 1 : 0, score: rec.score,
      checks_json: JSON.stringify(rec.checks), cost_usd: rec.cost_usd, tokens: rec.tokens, latency_ms: rec.latency_ms,
      model: opts.model, served_model: rec.served_model, cli_version: extra.cli ?? null, seat: extra.seat ?? null,
      golden_set_version: set.version, trigger: opts.trigger, error: rec.error, output_excerpt: extra.excerpt ?? null,
    })
  }
  const notRun = (c: GoldenCase, status: GoldenCaseStatus, why: string) =>
    record(c, { status, passed: false, score: 0, cost_usd: 0, tokens: 0, latency_ms: 0, served_model: null, error: why, checks: [] })

  for (const c of set.cases) {
    if (cappedReason || skippedReason || fatal) {
      notRun(c, cappedReason ? 'not_run' : skippedReason ? 'skipped' : 'not_run', cappedReason ?? skippedReason ?? fatal ?? '')
      continue
    }
    // The spend check comes BEFORE the call.
    const prevCost = (lastCaseCost.get(opts.model, c.id) as { cost_usd: number } | undefined)?.cost_usd ?? 0
    const estimate = Math.max(prevCost, ...records.map(r => r.cost_usd), 0)
    if (spent >= caps.runUsd || spent + estimate > caps.runUsd) {
      cappedReason = `Stopped before "${c.title}": this run has spent $${spent.toFixed(2)} and the next case is expected to cost about $${estimate.toFixed(2)}, which would pass the $${caps.runUsd.toFixed(2)} per-run limit.`
      notRun(c, 'not_run', cappedReason)
      continue
    }
    if (daySpentBefore + spent >= caps.dayUsd || daySpentBefore + spent + estimate > caps.dayUsd) {
      cappedReason = `Stopped before "${c.title}": golden tests have spent $${(daySpentBefore + spent).toFixed(2)} today and the $${caps.dayUsd.toFixed(2)} daily limit would be passed.`
      notRun(c, 'not_run', cappedReason)
      continue
    }

    const started = Date.now()
    let reply: GoldenModelReply
    try {
      reply = await caller({ model: opts.model, engine: opts.engine, system: c.system, prompt: c.prompt })
    } catch (err) {
      const msg = (err as Error)?.message ?? String(err)
      if (err instanceof GoldenEngineUnsupportedError) {
        skippedReason = msg
        notRun(c, 'skipped', msg)
        continue
      }
      const elapsed = Date.now() - started
      latency += elapsed
      record(c, { status: 'error', passed: false, score: 0, cost_usd: 0, tokens: 0, latency_ms: elapsed, served_model: null, error: msg.slice(0, 500), checks: [] })
      // No seat at all: every later case would fail the same way.
      if ((err as { kind?: string })?.kind === 'no_account') fatal = `No Claude account was available: ${msg.slice(0, 200)}`
      continue
    }
    const elapsed = Date.now() - started
    const cost = Number.isFinite(reply.costUsd) ? Math.max(0, reply.costUsd) : 0
    const tok = Number.isFinite(reply.tokens) ? Math.max(0, Math.round(reply.tokens)) : 0
    spent += cost
    tokens += tok
    latency += elapsed
    const score = scoreCase(c, reply.text ?? '', testRunner)
    record(c, {
      status: score.passed ? 'passed' : 'failed', passed: score.passed, score: score.score, cost_usd: cost, tokens: tok,
      latency_ms: elapsed, served_model: reply.servedModel ?? null, error: null, checks: score.checks,
    }, { cli: reply.cliVersion ?? null, seat: reply.seat ?? null, excerpt: (reply.text ?? '').slice(0, 2000) })
    // Spend shows in the cost views, tagged so it is never mixed with card work.
    try {
      insUsage.run(`golden:${runId}:${c.id}`, easternDayKey(now()), reply.servedModel || opts.model, reply.seat ?? null, cost, tok)
    } catch (err) {
      console.warn('[golden-eval] could not record usage:', (err as Error).message)
    }
  }

  const ran = records.filter(r => r.status === 'passed' || r.status === 'failed')
  let status: GoldenRunStatus
  if (cappedReason) status = 'capped'
  else if (skippedReason && ran.length === 0) status = 'skipped'
  else if (ran.length === 0) status = 'error'
  else status = records.every(r => r.status === 'passed') ? 'passed' : 'failed'

  const diff = computeDiff(db, runId, opts.model, set, records, spent, latency)
  const regression = !!diff && diff.cases.some(c => c.regressed)
  let cardId: number | null = null
  if (regression && diff) {
    cardId = fileRegressionCard(db, {
      runId, model: opts.model, fingerprint: opts.fingerprint, fingerprintKey: fpKey, setVersion: set.version, diff, records,
      broadcast: opts.broadcast,
    })
  }

  const errorText = fatal ?? (status === 'error' ? records.find(r => r.error)?.error ?? 'No case could run.' : null)
  db.prepare(
    `UPDATE golden_runs SET status = ?, cases_run = ?, cases_passed = ?, cost_usd = ?, tokens = ?, latency_ms = ?, capped_reason = ?,
       compare_run_id = ?, diff_json = ?, regression = ?, regression_card_id = COALESCE(?, regression_card_id), error = ?,
       finished_at = ? WHERE id = ?`,
  ).run(
    status, ran.length, ran.filter(r => r.passed).length, spent, tokens, latency, cappedReason ?? (skippedReason && status === 'skipped' ? skippedReason : null),
    diff?.compare_run_id ?? null, diff ? JSON.stringify(diff) : null, regression ? 1 : 0, cardId, errorText,
    now().toISOString().slice(0, 19).replace('T', ' '), runId,
  )
  console.log(`[golden-eval] ${opts.model} (${opts.trigger}): ${status}, ${ran.filter(r => r.passed).length}/${set.cases.length} passed, $${spent.toFixed(3)}${regression ? ' — REGRESSION' : ''}`)

  return {
    run_id: runId, model: opts.model, status, trigger: opts.trigger, reason: opts.reason, cases: records, cost_usd: spent, tokens,
    latency_ms: latency, capped_reason: cappedReason, diff, regression, regression_card_id: cardId, error: errorText,
  }
}

/**
 * Compare this run with the last PASSING run of the same model on the same set
 * version. A case regressed when it passed there and failed now, or when its
 * score dropped by more than the set's threshold. Cases that did not run now
 * (cap, error, skipped) never count as a regression: they are not evidence
 * about the model.
 */
export function computeDiff(
  db: Database.Database,
  runId: number,
  model: string,
  set: Pick<GoldenSet, 'version' | 'scoreDropThreshold'>,
  records: GoldenCaseRecord[],
  costUsd: number,
  latencyMs: number,
): GoldenDiff | null {
  const base = db
    .prepare(`SELECT id, fingerprint_json, cost_usd, latency_ms FROM golden_runs
              WHERE model = ? AND golden_set_version = ? AND status = 'passed' AND id < ? ORDER BY id DESC LIMIT 1`)
    .get(model, set.version, runId) as { id: number; fingerprint_json: string | null; cost_usd: number; latency_ms: number } | undefined
  if (!base) return null
  const before = new Map(
    (db.prepare('SELECT case_id, passed, score FROM golden_case_results WHERE run_id = ?').all(base.id) as Array<{ case_id: string; passed: number; score: number }>)
      .map(r => [r.case_id, { passed: r.passed === 1, score: r.score }]),
  )
  const cases: GoldenDiffCase[] = records.map(r => {
    const b = before.get(r.case_id) ?? null
    const ran = r.status === 'passed' || r.status === 'failed'
    const flipped = !b || !ran ? null : b.passed && !r.passed ? 'pass_to_fail' : !b.passed && r.passed ? 'fail_to_pass' : null
    const delta = b && ran ? Math.round((r.score - b.score) * 1000) / 1000 : null
    const regressed = ran && !!b && (flipped === 'pass_to_fail' || (delta !== null && -delta > set.scoreDropThreshold))
    return { case_id: r.case_id, before: b, after: { status: r.status, passed: r.passed, score: r.score }, flipped, score_delta: delta, regressed }
  })
  let compareFp: string | null = null
  try { compareFp = base.fingerprint_json ? describeFingerprint(JSON.parse(base.fingerprint_json) as Fingerprint) : null } catch { compareFp = null }
  return {
    compare_run_id: base.id,
    compare_fingerprint: compareFp,
    cases,
    cost_delta_usd: Math.round((costUsd - base.cost_usd) * 10000) / 10000,
    latency_delta_ms: latencyMs - base.latency_ms,
    score_drop_threshold: set.scoreDropThreshold,
  }
}

function regressionWorkspace(db: Database.Database): string | null {
  const want = readSetting(db, REGRESSION_WORKSPACE_SETTING)?.trim() || DEFAULT_REGRESSION_WORKSPACE
  try {
    if (db.prepare('SELECT 1 FROM workspaces WHERE slug = ?').get(want)) return want
    const first = db.prepare('SELECT slug FROM workspaces ORDER BY rowid LIMIT 1').get() as { slug: string } | undefined
    return first?.slug ?? null
  } catch {
    return want
  }
}

interface RegressionInput {
  runId: number
  model: string
  fingerprint: Fingerprint
  fingerprintKey: string
  setVersion: number
  diff: GoldenDiff
  records: GoldenCaseRecord[]
  broadcast?: (msg: ServerMessage) => void
}

/**
 * File ONE board card for a regressed model version. The (model, fingerprint)
 * row in golden_regressions is the dedupe: inserted first, in the same
 * transaction as the card, so the same model version never files twice, across
 * repeated runs and restarts. The card lands in `queue` WITH a hold, so nothing
 * starts on its own; a person decides who looks at it. Nothing else changes:
 * no model, setting, loops_enabled or Full Auto write anywhere on this path.
 */
export function fileRegressionCard(db: Database.Database, input: RegressionInput): number | null {
  const regressed = input.diff.cases.filter(c => c.regressed)
  const titleOf = new Map(input.records.map(r => [r.case_id, r.title]))
  const lines = regressed.map(c => {
    const b = c.before ? `${c.before.passed ? 'passed' : 'failed'} (score ${c.before.score})` : 'not run'
    const a = `${c.after.passed ? 'passed' : 'failed'} (score ${c.after.score})`
    return `- ${titleOf.get(c.case_id) ?? c.case_id} (\`${c.case_id}\`): ${b} → ${a}`
  })
  const runLink = `${resolvePublicBaseUrl(process.env, db)}/system?golden_run=${input.runId}#golden-tests`
  const title = `Golden tests: ${input.model} got worse on ${regressed.length} case${regressed.length === 1 ? '' : 's'}`
  const description = [
    `The golden tests found a regression on **${input.model}**.`,
    '',
    `- Model version now: ${describeFingerprint(input.fingerprint)}`,
    `- Last passing run (#${input.diff.compare_run_id}): ${input.diff.compare_fingerprint ?? 'unknown'}`,
    `- Golden set version: ${input.setVersion}`,
    `- Results: ${runLink}`,
    '',
    'Cases that got worse:',
    ...lines,
    '',
    'Nothing was changed automatically: no model was switched, disabled or turned on, and no setting was touched.',
    'Look at the run, decide whether the model, the prompt or the golden case is at fault, and act on that.',
  ].join('\n')
  const workspace = regressionWorkspace(db)
  let cardId: number | null = null
  const tx = db.transaction(() => {
    const claim = db
      .prepare(
        `INSERT INTO golden_regressions (model, fingerprint, golden_set_version, run_id, failing_cases)
         VALUES (?, ?, ?, ?, ?) ON CONFLICT(model, fingerprint) DO NOTHING`,
      )
      .run(input.model, input.fingerprintKey, input.setVersion, input.runId, JSON.stringify(regressed.map(c => c.case_id)))
    if (claim.changes === 0) return // already filed for this model version
    if (!workspace) return
    cardId = Number(db.prepare(
      `INSERT INTO objectives (model, title, description, agent_context, workspace, category, type, status, origin, owner_bot, dedupe_key, queue_hold)
       VALUES (?, ?, ?, 'general', ?, 'general', 'bug', 'queue', 'golden-eval', ?, ?, ?)`,
    ).run(
      defaultModelIdIn(db), title, description, workspace, REGRESSION_OWNER_BOT, `golden-regression:${input.model}:${input.fingerprintKey}`,
      'Golden test regression: a person decides who looks at it and when.',
    ).lastInsertRowid)
    db.prepare('UPDATE golden_regressions SET card_id = ? WHERE model = ? AND fingerprint = ?').run(cardId, input.model, input.fingerprintKey)
  })
  try {
    tx()
  } catch (err) {
    console.error('[golden-eval] regression card failed:', (err as Error).message)
    return null
  }
  if (cardId !== null && input.broadcast) {
    try {
      const obj = db.prepare('SELECT * FROM objectives WHERE id = ?').get(cardId)
      if (obj) input.broadcast({ type: 'objective_updated', payload: obj } as ServerMessage)
    } catch { /* best effort */ }
  }
  return cardId
}
