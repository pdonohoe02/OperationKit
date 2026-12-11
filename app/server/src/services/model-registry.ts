// ── Model registry ───────────────────────────────────────────────────────
// DB-backed source of truth for which models are selectable, plus which model
// is the default (new objectives) and the planner (planning sub-sessions).
// Replaces the hardcoded 'claude-fable-5' literals that were scattered across
// the spawn path. Fable 5 + Mythos 5 were disabled by Anthropic on 2026-06-12
// to comply with a US Commerce/BIS export-control directive, which is why the
// registry exists: a model can now be toggled off without a code change.
// Table + first-seed/cutover migration live in db/index.ts.
import { getDb } from '../db/index.js'
import type { ModelRow, ModelEngine } from '@operationkit/shared'

import type Database from 'better-sqlite3'
import { SEED_DEFAULT_MODEL_ID } from '../lib/claude-model-catalog.js'
import { looksLikeAntigravityModel } from './antigravity-engine.js'
import { engineConnected } from './engine-connected.js'

interface ModelDbRow {
  id: string
  label: string
  engine: string
  enabled: number
  is_default: number
  is_planner: number
  sort_order: number
  source?: string | null
  discovered_at?: string | null
  last_seen_at?: string | null
}

/** Registry engine string → ModelEngine. Unknown strings stay 'claude' (legacy rows). */
function engineOf(engine: string): ModelEngine {
  if (engine === 'codex' || engine === 'grok' || engine === 'antigravity') return engine
  return 'claude'
}

// ── Seat-gated engines (obj 901948) ─────────────────────────────────────────
// An Antigravity (Gemini 4 Neon) row is selectable only while a Google AI
// subscription seat is signed in: with no seat, a card on Neon could never run,
// so pickers must not offer it. The account router registers the check in
// engine-connected.ts; unregistered = not connected (fail closed).
export { registerEngineConnectedCheck } from './engine-connected.js'

/** Is the seat-gated engine usable right now (at least one signed-in seat)? */
export function isEngineConnected(engine: ModelEngine): boolean {
  return engine !== 'antigravity' || engineConnected(engine)
}

function mapRow(r: ModelDbRow): ModelRow {
  return {
    id: r.id,
    label: r.label,
    engine: engineOf(r.engine),
    enabled: r.enabled === 1,
    is_default: r.is_default === 1,
    is_planner: r.is_planner === 1,
    sort_order: r.sort_order,
    source: r.source === 'provider' ? 'provider' : 'seed',
    discovered_at: r.discovered_at ?? null,
    last_seen_at: r.last_seen_at ?? null,
  }
}

/** All models, disabled included, ordered for display. */
export function listModels(): ModelRow[] {
  return (getDb().prepare('SELECT * FROM models ORDER BY sort_order, id').all() as ModelDbRow[]).map(mapRow)
}

/**
 * Only models a user may pick for an objective (the card picker, the bot model
 * dropdown, failover targets). Antigravity rows appear only while a Google AI
 * subscription seat is connected (obj 901948).
 */
export function listEnabledModels(): ModelRow[] {
  const rows = (getDb().prepare('SELECT * FROM models WHERE enabled = 1 ORDER BY sort_order, id').all() as ModelDbRow[]).map(mapRow)
  if (!rows.some(r => r.engine === 'antigravity')) return rows
  const agyOk = isEngineConnected('antigravity')
  return agyOk ? rows : rows.filter(r => r.engine !== 'antigravity')
}

/** Model id for new objectives when the caller didn't specify one. */
export function getDefaultModelId(): string {
  return defaultModelIdIn(getDb())
}

/**
 * The registry default read from a given DB handle (obj 900948) — for insert
 * paths that are handed their own `db`. Order: the `is_default` row → the first
 * enabled Claude row (should never be needed: the seed guarantees a default) →
 * the seed's default id when there is no registry at all (very old DB / bare
 * test DB). No retired model id is hard-coded here: the old floor was a
 * literal 'claude-opus-4-8', which is how chat-filed cards ended up on Opus 4.8
 * long after Opus 5.5 became the default.
 */
export function defaultModelIdIn(db: Database.Database): string {
  try {
    const row = db.prepare('SELECT id FROM models WHERE is_default = 1 LIMIT 1').get() as { id: string } | undefined
    if (row) return row.id
    const first = db.prepare("SELECT id FROM models WHERE enabled = 1 AND engine = 'claude' ORDER BY sort_order, id LIMIT 1").get() as { id: string } | undefined
    if (first) return first.id
  } catch {
    /* no models table */
  }
  return SEED_DEFAULT_MODEL_ID
}

/** Cheaper model for grunt workers (tasks/bugs without a PR, not delegators). */
export const GRUNT_WORKER_MODEL_ID = 'claude-sonnet-5'

export function getGruntModelId(): string {
  const row = getDb()
    .prepare('SELECT id FROM models WHERE id = ? AND enabled = 1 LIMIT 1')
    .get(GRUNT_WORKER_MODEL_ID) as { id: string } | undefined
  return row?.id ?? getDefaultModelId()
}

/**
 * obj 901966 — "Prefer a different model than the worker" switch. Off by
 * default (no row = exactly today's choice: the reviewer always runs on the
 * grunt model). Lives with the other model/review settings.
 */
export const REVIEWER_PREFER_DIFFERENT_MODEL_SETTING = 'reviewer_prefer_different_model'

export function reviewerPreferDifferentModelEnabled(): boolean {
  try {
    const row = getDb().prepare('SELECT value FROM settings WHERE key = ?').get(REVIEWER_PREFER_DIFFERENT_MODEL_SETTING) as { value: string } | undefined
    return row?.value === '1'
  } catch {
    return false
  }
}

/**
 * AI reviewer is a fresh-context verifier, not a designer. Prod was spawning
 * it with no `--model`, so the CLI used the account default (Opus 4.8 / Opus 5)
 * and median review took ~3 min. Sonnet 4.6 is the same id as grunt workers.
 *
 * With the setting above OFF this is byte-for-byte the historical behaviour:
 * always the grunt model, `workerModel` ignored. With it ON, and only when
 * today's choice (the grunt model) equals the worker's own model, it picks a
 * DIFFERENT enabled Claude-engine model instead — the board default first,
 * else any other enabled Claude model — so the review gets a second opinion
 * rather than the same model grading its own work. Never a disabled model,
 * never another engine (Codex/Grok/Antigravity reviewers are a follow-up). When
 * no alternative exists, or the worker already ran on a different model than
 * today's choice, nothing changes.
 */
/** The worker model a review should be graded against (obj 901966): the
 *  first model `ran_model` observed actually running, else the objective's
 *  requested `model`. Preferring `ran_model` means a card that fell back
 *  mid-session is compared against what really ran, not just what was asked
 *  for. */
export function workerModelForReview(objective: { model: string; ran_model?: string | null }): string {
  const observed = (objective.ran_model ?? '').split(',').map(s => s.trim()).find(Boolean)
  return observed || objective.model
}

export function getReviewerModelId(workerModel?: string | null): string {
  const base = getGruntModelId()
  if (!reviewerPreferDifferentModelEnabled()) return base
  // No worker model to compare against (legacy call site) ⇒ no evidence the
  // reviewer would be grading its own model, so leave today's choice alone.
  if (workerModel !== base) return base
  const candidates = listEnabledModels().filter(m => m.engine === 'claude' && m.id !== base)
  if (candidates.length === 0) return base
  const def = getDefaultModelId()
  const preferred = candidates.find(m => m.id === def)
  return (preferred ?? candidates[0]).id
}

/**
 * Pick the model for a newly created objective — the ONE source of truth. An
 * explicit `model` always wins.
 *
 * `surface: 'board'` = POST /api/objectives (the app's New card form, the
 * Agent API and MCP `create_objective`): the board default (`GET /api/models`
 * `default`, Opus in prod) for every type. The app's form always pre-selects
 * that default, so a card filed by a bot with no model now gets the same model
 * as the same card made in the app (obj 902606, client issue #11: API cards ran
 * on Sonnet while app cards ran on Opus).
 *
 * Any other caller (internal bulk create, routines, wakes): grunt workers (type
 * task/bug, no PR, not a delegator) get the cheaper grunt model so they don't
 * cook the OAuth pool; projects / PR work / delegators keep the board default.
 */
export function resolveObjectiveModel(opts: {
  model?: string | null
  type?: string | null
  create_pr?: boolean | number | null
  delegate_mode?: boolean | number | null
  surface?: 'board' | 'internal'
}): string {
  if (opts.model) return opts.model
  if (opts.surface === 'board') return getDefaultModelId()
  const type = opts.type || 'task'
  const createPr = !!opts.create_pr
  const delegate = !!opts.delegate_mode
  if (!createPr && !delegate && (type === 'task' || type === 'bug')) {
    return getGruntModelId()
  }
  return getDefaultModelId()
}

/** Model id for planning sub-sessions. Falls back to the default model. */
export function getPlannerModelId(): string {
  const row = getDb().prepare('SELECT id FROM models WHERE is_planner = 1 LIMIT 1').get() as { id: string } | undefined
  return row?.id ?? getDefaultModelId()
}

/** Which CLI/engine a model id runs on. Driven by the registry's `engine`
 *  column so a model id like 'gpt-5.5' routes to the Codex CLI. Falls back to a
 *  heuristic for ids not in the registry (e.g. a follow-up on an old objective
 *  whose row was removed): the legacy 'codex' alias + OpenAI-style ids → codex. */
export function getModelEngine(id: string | null | undefined): ModelEngine {
  if (!id) return 'claude'
  const row = getDb().prepare('SELECT engine FROM models WHERE id = ?').get(id) as { engine: string } | undefined
  if (row) {
    if (row.engine === 'codex') return 'codex'
    if (row.engine === 'grok') return 'grok'
    if (row.engine === 'antigravity') return 'antigravity'
    return 'claude'
  }
  if (id === 'codex' || /^(gpt-|o\d)/i.test(id)) return 'codex'
  if (/^grok/i.test(id)) return 'grok'
  // A Neon card whose registry row was removed must still never run on Claude.
  if (looksLikeAntigravityModel(id)) return 'antigravity'
  return 'claude'
}

/**
 * The board default and planner feed every card that names no model, the
 * planning sub-sessions and several system paths. A Neon row cannot hold either
 * role: it runs only while one Google seat is signed in and never fails over,
 * so making it the default would strand every new card the moment that seat
 * signs out (obj 901948). Pick Neon per card or per bot instead.
 */
function refuseSeatGatedRole(model: ModelRow, role: 'default' | 'planner'): void {
  if (model.engine === 'antigravity') {
    throw new Error(`${model.id} runs on a Google AI subscription seat and cannot be the ${role} model. Pick it on a card or a bot instead.`)
  }
}

function requireModel(id: string): ModelRow {
  const row = getDb().prepare('SELECT * FROM models WHERE id = ?').get(id) as ModelDbRow | undefined
  if (!row) throw new Error(`Unknown model: ${id}`)
  return mapRow(row)
}

/** Enable/disable a model. The active default and planner cannot be disabled —
 *  reassign those roles to another model first. */
export function setModelEnabled(id: string, enabled: boolean): ModelRow {
  const model = requireModel(id)
  if (!enabled && (model.is_default || model.is_planner)) {
    const role = model.is_default ? 'default' : 'planner'
    throw new Error(`Cannot disable ${id}: it is the current ${role} model. Assign another model as ${role} first.`)
  }
  getDb().prepare("UPDATE models SET enabled = ?, updated_at = datetime('now') WHERE id = ?").run(enabled ? 1 : 0, id)
  return requireModel(id)
}

/** Set the default model. Clears the previous default and auto-enables the new
 *  one (you can't default to a model nobody can use). */
export function setDefaultModel(id: string): ModelRow {
  refuseSeatGatedRole(requireModel(id), 'default')
  const db = getDb()
  db.transaction(() => {
    db.prepare('UPDATE models SET is_default = 0 WHERE is_default = 1').run()
    db.prepare("UPDATE models SET is_default = 1, enabled = 1, updated_at = datetime('now') WHERE id = ?").run(id)
  })()
  return requireModel(id)
}

/** Set the planner model. Clears the previous planner and auto-enables it. */
export function setPlannerModel(id: string): ModelRow {
  refuseSeatGatedRole(requireModel(id), 'planner')
  const db = getDb()
  db.transaction(() => {
    db.prepare('UPDATE models SET is_planner = 0 WHERE is_planner = 1').run()
    db.prepare("UPDATE models SET is_planner = 1, enabled = 1, updated_at = datetime('now') WHERE id = ?").run(id)
  })()
  return requireModel(id)
}
