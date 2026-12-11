// ── Golden tests: triggers and the host scheduler (obj 902573) ───────────────
// Same switch pattern as the canary harness:
//   golden_auto_enabled  '1' = automatic runs (a model changed) and the weekly
//                        safety net. OFF by default: no row = off.
//   golden_killed        '1' = kill switch, stops automatic and weekly runs even
//                        when the switch above is on.
// "Run now" (manual) always works, whatever the two say.
//
// Triggers, each recorded with a plain reason on the run:
//   auto    a model in use changed: model-refresh listed a new or renamed id, the
//           id came back after going missing, the served model or the CLI version
//           changed, or a newly used model was never tested. Deduped by model +
//           fingerprint + golden set version, so a tick never re-runs the same thing.
//   weekly  once per ISO week per model, skipped when the model already had a
//           finished run in the last 7 days.
//   manual  an admin pressed Run now (all models in use, or one), or pressed
//           "Mark model updated" for provider news the API cannot show.
import type Database from 'better-sqlite3'
import type { ModelEngine, ServerMessage } from '@operationkit/shared'
import { readSetting } from '../../lib/settings.js'
import { loadGoldenSet, type GoldenSet } from './fixtures.js'
import {
  currentFingerprint,
  detectModelChanges,
  detectCliVersion,
  fingerprintKey,
  listModelsInUse,
  writeState,
  type InUseDeps,
  type ModelInUse,
} from './models.js'
import { runGoldenForModel, type GoldenModelCaller, type GoldenRunSummary, type GoldenTrigger } from './runner.js'
import type { CodeFixTestRunner } from './scoring.js'

export const AUTO_SETTING = 'golden_auto_enabled'
export const KILL_SETTING = 'golden_killed'

function on(v: string | null | undefined): boolean {
  const s = (v ?? '').trim().toLowerCase()
  return s === '1' || s === 'true' || s === 'yes' || s === 'on'
}

/** Automatic + weekly runs on? OFF by default (no row = off). */
export function isGoldenAutoEnabled(db: Database.Database, env: NodeJS.ProcessEnv = process.env): boolean {
  if (on(env.CC_GOLDEN_AUTO_ENABLED)) return true
  return on(readSetting(db, AUTO_SETTING))
}

/** Kill switch: blocks automatic and weekly runs regardless of the switch. */
export function isGoldenKilled(db: Database.Database, env: NodeJS.ProcessEnv = process.env): boolean {
  if (on(env.CC_GOLDEN_KILLED)) return true
  return on(readSetting(db, KILL_SETTING))
}

export interface GoldenDeps {
  inUse: InUseDeps
  caller?: GoldenModelCaller
  testRunner?: CodeFixTestRunner
  cliVersion?: (engine: ModelEngine) => string | null
  set?: GoldenSet
  now?: () => Date
  broadcast?: (msg: ServerMessage) => void
}

/** ISO week key, e.g. 2026-W49. */
export function isoWeekKey(d: Date): string {
  const t = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()))
  const day = t.getUTCDay() || 7
  t.setUTCDate(t.getUTCDate() + 4 - day)
  const yearStart = new Date(Date.UTC(t.getUTCFullYear(), 0, 1))
  const week = Math.ceil(((t.getTime() - yearStart.getTime()) / 86400000 + 1) / 7)
  return `${t.getUTCFullYear()}-W${String(week).padStart(2, '0')}`
}

async function runOne(db: Database.Database, m: ModelInUse, trigger: GoldenTrigger, reason: string, dedupeKey: string | null, deps: GoldenDeps, set: GoldenSet) {
  const fp = currentFingerprint(db, m, deps.cliVersion ?? (e => detectCliVersion(e)))
  return runGoldenForModel(db, {
    model: m.id, engine: m.engine, trigger, reason, fingerprint: fp, dedupeKey,
    caller: deps.caller, testRunner: deps.testRunner, set, now: deps.now, broadcast: deps.broadcast,
  })
}

/**
 * Run now: every model in use, one after the other (or just `onlyModel`). Always
 * allowed, switch or not. A "Mark model updated" press passes `reason`.
 */
export async function runGoldenNow(
  db: Database.Database,
  deps: GoldenDeps,
  opts: { onlyModel?: string; reason?: string; trigger?: GoldenTrigger } = {},
): Promise<GoldenRunSummary[]> {
  const set = deps.set ?? loadGoldenSet()
  let models = listModelsInUse(db, deps.inUse)
  if (opts.onlyModel) models = models.filter(m => m.id === opts.onlyModel)
  const out: GoldenRunSummary[] = []
  for (const m of models) {
    out.push(await runOne(db, m, opts.trigger ?? 'manual', opts.reason ?? 'An admin pressed Run now.', null, deps, set))
  }
  return out
}

/**
 * One scheduler tick: notice model changes and run those models, then the
 * weekly safety net. A no-op unless the switch is on and the kill switch off.
 */
export async function goldenTick(db: Database.Database, deps: GoldenDeps, env: NodeJS.ProcessEnv = process.env): Promise<GoldenRunSummary[]> {
  if (isGoldenKilled(db, env) || !isGoldenAutoEnabled(db, env)) return []
  const set = deps.set ?? loadGoldenSet()
  const now = (deps.now ?? (() => new Date()))()
  const out: GoldenRunSummary[] = []
  const changes = detectModelChanges(db, { ...deps.inUse, cliVersion: deps.cliVersion, now: deps.now })
  for (const ch of changes) {
    const key = `auto:${ch.model.id}:${fingerprintKey(ch.fingerprint)}:${set.version}`
    out.push(await runGoldenForModel(db, {
      model: ch.model.id, engine: ch.model.engine, trigger: 'auto', reason: `Model changed: ${ch.reasons.join('; ')}.`,
      fingerprint: ch.fingerprint, dedupeKey: key, caller: deps.caller, testRunner: deps.testRunner, set, now: deps.now,
      broadcast: deps.broadcast,
    }))
  }
  const week = isoWeekKey(now)
  const recent = db.prepare(
    `SELECT 1 FROM golden_runs WHERE model = ? AND status IN ('passed','failed','capped') AND started_at >= datetime(?, '-7 days') LIMIT 1`,
  )
  for (const m of listModelsInUse(db, deps.inUse)) {
    if (recent.get(m.id, now.toISOString().slice(0, 19).replace('T', ' '))) continue
    out.push(await runOne(db, m, 'weekly', 'Weekly safety-net run.', `weekly:${m.id}:${week}:${set.version}`, deps, set))
  }
  writeState(db, 'last_tick_at', now.toISOString())
  return out
}

/** A restart can leave a run marked `running`; mark it as interrupted. */
export function closeInterruptedRuns(db: Database.Database): number {
  return db.prepare(
    `UPDATE golden_runs SET status = 'error', error = 'Interrupted by a server restart.', finished_at = datetime('now') WHERE status = 'running'`,
  ).run().changes
}

let timer: ReturnType<typeof setInterval> | null = null
const TICK_MS = 15 * 60 * 1000

/**
 * Host-only scheduler (index.ts never calls it on a scratch instance). Every
 * tick re-reads the switch and kill switch, so they work without a restart.
 */
export function startGoldenScheduler(db: Database.Database, deps: GoldenDeps): void {
  if (timer) return
  try {
    const n = closeInterruptedRuns(db)
    if (n) console.log(`[golden-eval] marked ${n} interrupted run(s) from before the restart`)
  } catch (err) {
    console.warn('[golden-eval] could not close interrupted runs:', (err as Error).message)
  }
  let busy = false
  timer = setInterval(() => {
    if (busy) return
    busy = true
    goldenTick(db, deps)
      .catch(err => console.error('[golden-eval] tick failed:', (err as Error).message))
      .finally(() => { busy = false })
  }, TICK_MS)
  if (typeof timer.unref === 'function') timer.unref()
  console.log('[golden-eval] scheduler armed (ticks do nothing until golden_auto_enabled=1)')
}

export function stopGoldenScheduler(): void {
  if (timer) clearInterval(timer)
  timer = null
}
