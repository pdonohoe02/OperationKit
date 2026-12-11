// ── Which models the golden set covers, and how a model change is noticed (obj 902573) ──
//
// Covered models: every ENABLED registry row that something actually uses — the
// board default, the planner, the grunt-worker model, the AI reviewer model and
// every bot's own model (a bot-page override included). Read from the registry
// and the bot list each time, never a hard-coded list.
//
// A model's "version" (its fingerprint) is built only from data the server
// already has; nothing here calls a provider:
//   served       the newest model name the provider actually answered with for
//                this id (a dated snapshot behind an alias), from transcript
//                usage (session_usage_daily) and earlier golden runs
//   cli          the installed CLI's version for the model's engine, read from
//                the CLI's own package.json on disk
//   label        the display name in the registry (a provider relabel changes it)
//   relisted_at  when the provider listed the id again after it had gone missing
//
// served/cli going from unknown to known is LEARNING, not a change; any other
// difference is a change and an automatic trigger.
import crypto from 'crypto'
import fs from 'fs'
import path from 'path'
import type Database from 'better-sqlite3'
import type { ModelEngine } from '@operationkit/shared'
import { readSetting } from '../../lib/settings.js'

export interface ModelInUse {
  id: string
  engine: ModelEngine
  label: string
  /** Why it counts as in use: default, planner, grunt, reviewer, bot:<slug>. */
  roles: string[]
}

export interface Fingerprint {
  served: string | null
  cli: string | null
  label: string | null
  relisted_at: string | null
}

export interface ModelChange {
  model: ModelInUse
  fingerprint: Fingerprint
  reasons: string[]
}

export interface InUseDeps {
  defaultModel: () => string
  plannerModel: () => string
  gruntModel: () => string
  reviewerModel: () => string
  /** [slug, model id] for every bot that names its own model. */
  botModels: () => Array<[string, string]>
}

function engineOf(engine: string): ModelEngine {
  return engine === 'codex' || engine === 'grok' || engine === 'antigravity' ? engine : 'claude'
}

/** Every enabled model something uses, each once, with the roles that use it. */
export function listModelsInUse(db: Database.Database, deps: InUseDeps): ModelInUse[] {
  const roles = new Map<string, string[]>()
  const add = (id: string | null | undefined, role: string) => {
    const m = (id ?? '').trim()
    if (!m) return
    const list = roles.get(m) ?? []
    if (!list.includes(role)) list.push(role)
    roles.set(m, list)
  }
  const safe = (fn: () => string, role: string) => { try { add(fn(), role) } catch { /* no registry yet */ } }
  safe(deps.defaultModel, 'default')
  safe(deps.plannerModel, 'planner')
  safe(deps.gruntModel, 'grunt')
  safe(deps.reviewerModel, 'reviewer')
  try { for (const [slug, model] of deps.botModels()) add(model, `bot:${slug}`) } catch { /* no bots */ }
  if (roles.size === 0) return []
  const rows = db
    .prepare(`SELECT id, engine, label FROM models WHERE enabled = 1 AND id IN (${[...roles.keys()].map(() => '?').join(',')}) ORDER BY sort_order, id`)
    .all(...roles.keys()) as Array<{ id: string; engine: string; label: string }>
  return rows.map(r => ({ id: r.id, engine: engineOf(r.engine), label: r.label, roles: roles.get(r.id) ?? [] }))
}

/** The newest served model name for `id` (itself or a dated snapshot `id-YYYYMMDD`). */
export function readServedModel(db: Database.Database, id: string): string | null {
  const glob = `${id}-[0-9][0-9][0-9][0-9]*`
  try {
    const usage = db
      .prepare(`SELECT model, MAX(day) AS d FROM session_usage_daily WHERE model = ? OR model GLOB ? GROUP BY model ORDER BY d DESC, model DESC LIMIT 1`)
      .get(id, glob) as { model: string; d: string } | undefined
    const golden = db
      .prepare(`SELECT served_model, created_at FROM golden_case_results WHERE model = ? AND served_model IS NOT NULL ORDER BY id DESC LIMIT 1`)
      .get(id) as { served_model: string; created_at: string } | undefined
    if (usage && golden) return golden.created_at.slice(0, 10) >= usage.d ? golden.served_model : usage.model
    return golden?.served_model ?? usage?.model ?? null
  } catch {
    return null
  }
}

const CLI_PACKAGES: Partial<Record<ModelEngine, { bin: string; pkg: string }>> = {
  claude: { bin: 'claude', pkg: '@anthropic-ai/claude-code' },
  codex: { bin: 'codex', pkg: '@openai/codex' },
}

/**
 * The installed CLI version for an engine, read from the CLI's package.json on
 * disk (CC_CLI_BIN_DIR first, the same newer-CLI folder sessions put first on
 * PATH, then PATH). No process is started and nothing leaves the box. null when
 * the engine has no known CLI package or it is not installed here.
 */
export function detectCliVersion(engine: ModelEngine, env: NodeJS.ProcessEnv = process.env): string | null {
  const spec = CLI_PACKAGES[engine]
  if (!spec) return null
  const dirs = [env.CC_CLI_BIN_DIR, ...(env.PATH ?? '').split(path.delimiter)].filter((d): d is string => !!d)
  for (const dir of dirs) {
    const bin = path.join(dir, spec.bin)
    let real: string
    try { real = fs.realpathSync(bin) } catch { continue }
    let cur = path.dirname(real)
    for (let i = 0; i < 6; i++) {
      const pj = path.join(cur, 'package.json')
      try {
        const parsed = JSON.parse(fs.readFileSync(pj, 'utf8')) as { name?: string; version?: string }
        if (parsed.name === spec.pkg && typeof parsed.version === 'string') return parsed.version
      } catch { /* keep walking up */ }
      const parent = path.dirname(cur)
      if (parent === cur) break
      cur = parent
    }
  }
  return null
}

export function fingerprintKey(fp: Fingerprint): string {
  const s = `served=${fp.served ?? ''}|cli=${fp.cli ?? ''}|label=${fp.label ?? ''}|relisted=${fp.relisted_at ?? ''}`
  return crypto.createHash('sha256').update(s).digest('hex').slice(0, 16)
}

/** "served claude-x-20261201 · CLI 2.1.280" — for the card and the page. */
export function describeFingerprint(fp: Fingerprint | null | undefined): string {
  if (!fp) return 'unknown'
  const parts: string[] = []
  parts.push(fp.served ? `served ${fp.served}` : 'served model not seen yet')
  parts.push(fp.cli ? `CLI ${fp.cli}` : 'CLI version unknown')
  if (fp.label) parts.push(`named "${fp.label}"`)
  if (fp.relisted_at) parts.push(`listed again ${fp.relisted_at.slice(0, 10)}`)
  return parts.join(' · ')
}

// ── golden_state: the runner's own bookkeeping (never `settings`) ────────────
export function readState(db: Database.Database, key: string): string | null {
  try {
    const row = db.prepare('SELECT value FROM golden_state WHERE key = ?').get(key) as { value: string | null } | undefined
    return row?.value ?? null
  } catch {
    return null
  }
}
export function writeState(db: Database.Database, key: string, value: string): void {
  db.prepare(
    `INSERT INTO golden_state (key, value, updated_at) VALUES (?, ?, datetime('now'))
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  ).run(key, value)
}

interface RefreshProvider { engine: string | null; status: string; added?: string[]; updated?: string[]; missing?: string[] }
interface RefreshReport { finished_at?: string; providers?: RefreshProvider[] }

interface StoredFp {
  model: string
  served_model: string | null
  cli_version: string | null
  label: string | null
  relisted_at: string | null
}

export interface DetectDeps extends InUseDeps {
  cliVersion?: (engine: ModelEngine) => string | null
  now?: () => Date
}

/**
 * Compare every in-use model's fingerprint with the stored one, fold in the
 * latest model-refresh report (read from the `model_refresh_last` setting; the
 * refresh service itself is not changed), store the new fingerprints, and
 * return the models that changed with a plain reason each.
 *
 * First tick ever (no `in_use` state yet): everything becomes the baseline and
 * nothing triggers, so switching auto-runs on does not test every model at once.
 * After that, a model that is newly in use and has never been tested triggers.
 */
export function detectModelChanges(db: Database.Database, deps: DetectDeps): ModelChange[] {
  const now = (deps.now ?? (() => new Date()))().toISOString()
  const inUse = listModelsInUse(db, deps)
  const inUseIds = new Set(inUse.map(m => m.id))
  const reasons = new Map<string, string[]>()
  const note = (id: string, why: string) => {
    if (!inUseIds.has(id)) return
    const list = reasons.get(id) ?? []
    if (!list.includes(why)) list.push(why)
    reasons.set(id, list)
  }

  // 1. The model-refresh report, once per report.
  const relisted = new Map<string, string>()
  let report: RefreshReport | null = null
  try { report = JSON.parse(readSetting(db, 'model_refresh_last') ?? 'null') as RefreshReport | null } catch { report = null }
  if (report?.finished_at && report.finished_at !== readState(db, 'refresh_seen_at')) {
    const prevMissing = new Set<string>(JSON.parse(readState(db, 'missing_models') ?? '[]') as string[])
    const nextMissing = new Set<string>()
    const okEngines = new Set<string>()
    for (const p of report.providers ?? []) {
      if (p.status !== 'ok' || !p.engine) continue
      okEngines.add(p.engine)
      for (const id of p.added ?? []) note(id, 'the provider listed it as a new model id')
      for (const id of p.updated ?? []) note(id, 'the provider changed its display name')
      for (const id of p.missing ?? []) nextMissing.add(id)
    }
    // A provider that could not be read this time keeps its old missing list.
    const engineById = new Map((db.prepare('SELECT id, engine FROM models').all() as Array<{ id: string; engine: string }>).map(r => [r.id, r.engine]))
    for (const id of prevMissing) {
      const eng = engineById.get(id)
      if (!eng || !okEngines.has(eng)) { nextMissing.add(id); continue }
      if (!nextMissing.has(id)) {
        relisted.set(id, report.finished_at)
        note(id, 'the provider listed it again after it had gone missing')
      }
    }
    writeState(db, 'missing_models', JSON.stringify([...nextMissing].sort()))
    writeState(db, 'refresh_seen_at', report.finished_at)
  }

  // 2. Fingerprints.
  const firstTick = readState(db, 'in_use') === null
  const prevInUse = new Set<string>(JSON.parse(readState(db, 'in_use') ?? '[]') as string[])
  const cliOf = deps.cliVersion ?? ((e: ModelEngine) => detectCliVersion(e))
  const cliCache = new Map<ModelEngine, string | null>()
  const stored = new Map((db.prepare('SELECT model, served_model, cli_version, label, relisted_at FROM golden_model_fingerprints').all() as StoredFp[]).map(r => [r.model, r]))
  const upsert = db.prepare(
    `INSERT INTO golden_model_fingerprints (model, fingerprint, served_model, cli_version, label, relisted_at, first_seen_at, updated_at, last_change_reason)
     VALUES (@model, @fingerprint, @served, @cli, @label, @relisted_at, @now, @now, @reason)
     ON CONFLICT(model) DO UPDATE SET fingerprint = excluded.fingerprint, served_model = excluded.served_model,
       cli_version = excluded.cli_version, label = excluded.label, relisted_at = excluded.relisted_at,
       updated_at = excluded.updated_at, last_change_reason = COALESCE(excluded.last_change_reason, golden_model_fingerprints.last_change_reason)`,
  )
  const changes: ModelChange[] = []
  for (const m of inUse) {
    if (!cliCache.has(m.engine)) cliCache.set(m.engine, cliOf(m.engine))
    const prev = stored.get(m.id)
    const fp: Fingerprint = {
      served: readServedModel(db, m.id) ?? prev?.served_model ?? null,
      cli: cliCache.get(m.engine) ?? prev?.cli_version ?? null,
      label: m.label,
      relisted_at: relisted.get(m.id) ?? prev?.relisted_at ?? null,
    }
    if (prev) {
      if (prev.served_model && fp.served && prev.served_model !== fp.served) note(m.id, `the provider now serves ${fp.served} (was ${prev.served_model})`)
      if (prev.cli_version && fp.cli && prev.cli_version !== fp.cli) note(m.id, `the CLI changed from ${prev.cli_version} to ${fp.cli}`)
      if (prev.label !== null && prev.label !== fp.label) note(m.id, `its display name changed from "${prev.label}" to "${fp.label}"`)
    } else if (!firstTick && !prevInUse.has(m.id)) {
      const tested = db.prepare("SELECT 1 FROM golden_runs WHERE model = ? AND status IN ('passed','failed') LIMIT 1").get(m.id)
      if (!tested) note(m.id, 'it is newly in use and has never been tested')
    }
    const why = reasons.get(m.id)
    upsert.run({
      model: m.id, fingerprint: fingerprintKey(fp), served: fp.served, cli: fp.cli, label: fp.label,
      relisted_at: fp.relisted_at, now, reason: why ? why.join('; ') : null,
    })
    if (why && !firstTick) changes.push({ model: m, fingerprint: fp, reasons: why })
  }
  writeState(db, 'in_use', JSON.stringify([...inUseIds].sort()))
  return changes
}

/** The stored fingerprint for a model, or one built now (for manual and weekly runs). */
export function currentFingerprint(db: Database.Database, m: ModelInUse, cliVersion: (e: ModelEngine) => string | null = e => detectCliVersion(e)): Fingerprint {
  const prev = db.prepare('SELECT served_model, cli_version, relisted_at FROM golden_model_fingerprints WHERE model = ?').get(m.id) as
    | { served_model: string | null; cli_version: string | null; relisted_at: string | null }
    | undefined
  return {
    served: readServedModel(db, m.id) ?? prev?.served_model ?? null,
    cli: cliVersion(m.engine) ?? prev?.cli_version ?? null,
    label: m.label,
    relisted_at: prev?.relisted_at ?? null,
  }
}
