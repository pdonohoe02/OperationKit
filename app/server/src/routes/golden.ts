// ── Golden tests admin API (obj 902573, docs/testing/golden-tests.md) ────────
// Read: the switch, the caps, today's spend, the golden set, and per model the
// latest run with every case and the diff against the last passing run.
// Write (an admin signed in in the browser; agent keys never reach /api/admin):
// Run now, Mark model updated, and the settings (auto switch, the two caps).
// A run takes minutes, so the write routes start it and return; the page polls.
import { Router } from 'express'
import { requireAuth, requireAdmin, type AuthRequest } from '../middleware/auth.js'
import { getDb } from '../db/index.js'
import { readSetting } from '../lib/settings.js'
import { recordSettingChange } from '../lib/setting-changes.js'
import { isBrowserAdmin } from '../lib/message-provenance.js'
import { loadGoldenSet } from '../services/golden-eval/fixtures.js'
import { describeFingerprint, listModelsInUse, readState, type Fingerprint } from '../services/golden-eval/models.js'
import {
  goldenCaps,
  goldenRunInFlight,
  goldenSpentToday,
  RUN_CAP_SETTING,
  DAY_CAP_SETTING,
} from '../services/golden-eval/runner.js'
import { AUTO_SETTING, isGoldenAutoEnabled, isGoldenKilled, runGoldenNow } from '../services/golden-eval/scheduler.js'
import { hostGoldenDeps } from '../services/golden-eval/host-deps.js'

const router = Router()

interface RunRow {
  id: number
  model: string
  engine: string | null
  golden_set_version: number
  fingerprint_json: string | null
  trigger: string
  reason: string | null
  status: string
  cases_total: number
  cases_run: number
  cases_passed: number
  cost_usd: number
  tokens: number
  latency_ms: number
  run_cap_usd: number | null
  capped_reason: string | null
  compare_run_id: number | null
  diff_json: string | null
  regression: number
  regression_card_id: number | null
  error: string | null
  started_at: string
  finished_at: string | null
}

function parseJson<T>(raw: string | null): T | null {
  if (!raw) return null
  try { return JSON.parse(raw) as T } catch { return null }
}

function runView(row: RunRow, withCases: boolean) {
  const db = getDb()
  const fp = parseJson<Fingerprint>(row.fingerprint_json)
  return {
    id: row.id,
    model: row.model,
    engine: row.engine,
    golden_set_version: row.golden_set_version,
    version: describeFingerprint(fp),
    trigger: row.trigger,
    reason: row.reason,
    status: row.status,
    cases_total: row.cases_total,
    cases_run: row.cases_run,
    cases_passed: row.cases_passed,
    cost_usd: row.cost_usd,
    tokens: row.tokens,
    latency_ms: row.latency_ms,
    run_cap_usd: row.run_cap_usd,
    capped_reason: row.capped_reason,
    compare_run_id: row.compare_run_id,
    diff: parseJson(row.diff_json),
    regression: row.regression === 1,
    regression_card_id: row.regression_card_id,
    error: row.error,
    started_at: row.started_at,
    finished_at: row.finished_at,
    cases: withCases
      ? (db.prepare(
          `SELECT case_id, kind, status, passed, score, checks_json, cost_usd, tokens, latency_ms, served_model, error
           FROM golden_case_results WHERE run_id = ? ORDER BY id`,
        ).all(row.id) as Array<Record<string, unknown> & { checks_json: string | null; passed: number }>).map(c => ({
          ...c, passed: c.passed === 1, checks: parseJson(c.checks_json) ?? [], checks_json: undefined,
        }))
      : undefined,
  }
}

router.get('/', requireAuth, requireAdmin, (_req: AuthRequest, res) => {
  const db = getDb()
  let set: { version: number; cases: Array<{ id: string; title: string; kind: string; what_it_checks: string }> } | null = null
  let setError: string | null = null
  try {
    const s = loadGoldenSet()
    set = { version: s.version, cases: s.cases.map(c => ({ id: c.id, title: c.title, kind: c.kind, what_it_checks: c.what_it_checks })) }
  } catch (err) {
    setError = (err as Error).message
  }
  const deps = hostGoldenDeps()
  let inUse: ReturnType<typeof listModelsInUse> = []
  try { inUse = listModelsInUse(db, deps.inUse) } catch { inUse = [] }
  const latest = db.prepare('SELECT * FROM golden_runs WHERE model = ? ORDER BY id DESC LIMIT 1')
  const lastPass = db.prepare("SELECT id, started_at FROM golden_runs WHERE model = ? AND status = 'passed' ORDER BY id DESC LIMIT 1")
  const fpRow = db.prepare('SELECT served_model, cli_version, label, relisted_at, last_change_reason, updated_at FROM golden_model_fingerprints WHERE model = ?')
  const models = inUse.map(m => {
    const row = latest.get(m.id) as RunRow | undefined
    const pass = lastPass.get(m.id) as { id: number; started_at: string } | undefined
    const f = fpRow.get(m.id) as { served_model: string | null; cli_version: string | null; label: string | null; relisted_at: string | null; last_change_reason: string | null } | undefined
    return {
      id: m.id,
      label: m.label,
      engine: m.engine,
      roles: m.roles,
      running: goldenRunInFlight(m.id),
      version: f ? describeFingerprint({ served: f.served_model, cli: f.cli_version, label: f.label, relisted_at: f.relisted_at }) : null,
      last_change_reason: f?.last_change_reason ?? null,
      latest_run: row ? runView(row, true) : null,
      last_passing_run: pass ?? null,
    }
  })
  const caps = goldenCaps(db)
  res.json({
    auto_enabled: isGoldenAutoEnabled(db),
    killed: isGoldenKilled(db),
    caps: { run_usd: caps.runUsd, day_usd: caps.dayUsd },
    spent_today_usd: Math.round(goldenSpentToday(db) * 10000) / 10000,
    set,
    set_error: setError,
    models,
    last_tick_at: readState(db, 'last_tick_at'),
    can_manage: true,
  })
})

router.get('/runs/:id', requireAuth, requireAdmin, (req: AuthRequest, res) => {
  const row = getDb().prepare('SELECT * FROM golden_runs WHERE id = ?').get(Number(req.params.id)) as RunRow | undefined
  if (!row) return res.status(404).json({ error: 'No such golden run' })
  res.json({ run: runView(row, true) })
})

router.get('/models/:model/runs', requireAuth, requireAdmin, (req: AuthRequest, res) => {
  const rows = getDb().prepare('SELECT * FROM golden_runs WHERE model = ? ORDER BY id DESC LIMIT 20').all(String(req.params.model)) as RunRow[]
  res.json({ runs: rows.map(r => runView(r, false)) })
})

function requireBrowserAdmin(req: AuthRequest, res: import('express').Response): boolean {
  if (isBrowserAdmin(req)) return true
  res.status(403).json({ error: 'Only an admin signed in in the browser can do this.' })
  return false
}

function startRuns(req: AuthRequest, res: import('express').Response, opts: { onlyModel?: string; reason?: string }) {
  const db = getDb()
  const deps = hostGoldenDeps()
  const models = listModelsInUse(db, deps.inUse).filter(m => !opts.onlyModel || m.id === opts.onlyModel)
  if (opts.onlyModel && models.length === 0) return res.status(404).json({ error: 'That model is not enabled and in use.' })
  const busy = models.filter(m => goldenRunInFlight(m.id)).map(m => m.id)
  runGoldenNow(db, deps, opts).catch(err => console.error('[golden-eval] manual run failed:', (err as Error).message))
  res.status(202).json({ started: models.map(m => m.id).filter(id => !busy.includes(id)), already_running: busy })
}

router.post('/run', requireAuth, requireAdmin, (req: AuthRequest, res) => {
  if (!requireBrowserAdmin(req, res)) return
  const model = typeof req.body?.model === 'string' && req.body.model.trim() ? req.body.model.trim() : undefined
  startRuns(req, res, { onlyModel: model, reason: `${req.user?.username ?? 'An admin'} pressed Run now.` })
})

// For provider news the API cannot show (a changelog entry, an announcement):
// records the reason and runs that model now.
router.post('/mark-updated', requireAuth, requireAdmin, (req: AuthRequest, res) => {
  if (!requireBrowserAdmin(req, res)) return
  const model = typeof req.body?.model === 'string' ? req.body.model.trim() : ''
  const note = typeof req.body?.note === 'string' ? req.body.note.replace(/\s+/g, ' ').trim().slice(0, 300) : ''
  if (!model) return res.status(400).json({ error: 'model is required' })
  startRuns(req, res, { onlyModel: model, reason: `${req.user?.username ?? 'An admin'} marked the model as updated${note ? `: ${note}` : '.'}` })
})

router.put('/settings', requireAuth, requireAdmin, (req: AuthRequest, res) => {
  if (!requireBrowserAdmin(req, res)) return
  const db = getDb()
  const body = (req.body ?? {}) as { auto_enabled?: unknown; run_max_usd?: unknown; day_max_usd?: unknown }
  const writes: Array<[string, string]> = []
  if (body.auto_enabled !== undefined) {
    if (typeof body.auto_enabled !== 'boolean') return res.status(400).json({ error: 'auto_enabled must be true or false' })
    writes.push([AUTO_SETTING, body.auto_enabled ? '1' : '0'])
  }
  for (const [field, key] of [['run_max_usd', RUN_CAP_SETTING], ['day_max_usd', DAY_CAP_SETTING]] as const) {
    const v = body[field]
    if (v === undefined) continue
    const n = Number(v)
    if (typeof v !== 'number' || !Number.isFinite(n) || n < 0 || n > 1000) return res.status(400).json({ error: `${field} must be a number of dollars between 0 and 1000` })
    writes.push([key, String(Math.round(n * 100) / 100)])
  }
  if (writes.length === 0) return res.status(400).json({ error: 'Nothing to change' })
  const put = db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
  for (const [key, value] of writes) {
    const before = readSetting(db, key)
    put.run(key, value)
    // No audit table of its own, so each change goes to setting_changes (→ event log).
    recordSettingChange(db, {
      key, oldValue: before, newValue: value, actor: `user:${req.user?.id ?? 'unknown'}`, actorUserId: req.user?.id ?? null,
      via: 'PUT /api/admin/golden/settings',
    })
  }
  const caps = goldenCaps(db)
  res.json({ auto_enabled: isGoldenAutoEnabled(db), killed: isGoldenKilled(db), caps: { run_usd: caps.runUsd, day_usd: caps.dayUsd } })
})

export default router
