/**
 * Delivery loop switch + lists (obj 902598). Every read FAILS CLOSED: a
 * missing or unreadable `delivery_loop_enabled` row is OFF, an unreadable
 * workspace list is no workspace, and the built-in exclusions can never be
 * configured away.
 */
import type Database from 'better-sqlite3'
import { readSetting } from '../../lib/settings.js'
import { recordSettingChange } from '../../lib/setting-changes.js'
import { DELIVERY_LOOP_DEFAULT_EXCLUDED } from '../../db/schema/delivery-loop.js'
import { parseReservedPrs, type ReservedPr } from '../grant-merge.js'

export const DELIVERY_LOOP_ENABLED = 'delivery_loop_enabled'
export const DELIVERY_LOOP_WORKSPACES = 'delivery_loop_workspaces'
export const DELIVERY_LOOP_EXCLUDED_PRS = 'delivery_loop_excluded_prs'
export const DELIVERY_LOOP_FK_KNOWN = 'delivery_loop_fk_known'
/** Optional: the private repo the loop works on (`owner/name`). */
export const DELIVERY_LOOP_REPO = 'delivery_loop_repo'
/** Optional: the model the independent reviewer runs on. */
export const DELIVERY_LOOP_REVIEW_MODEL = 'delivery_loop_review_model'

export const DEFAULT_PRIVATE_REPO = 'your-org/operationkit'
export const DEFAULT_REVIEW_MODEL = 'opus'

/**
 * The public repo, by FULL owner/name (case-insensitive). The loop never
 * merges, pushes or deploys it, whatever `delivery_loop_repo` says. Matched on
 * owner AND name, never the bare name: the OSS publish renames
 * `operationkit` to `operationkit`, so a name-only rule would make the
 * published copy's own private default look public (and an `owner/operationkit`
 * fork of someone else's is not ours to refuse). The public repo the OSS sync
 * watcher / Dev end-state read (`CC_OSS_SYNC_PUBLIC_REPO`,
 * `oss_sync_public_repo`, `CC_DEV_OPS_PUBLIC_REPO`, `dev_ops_public_repo`) is
 * refused too.
 */
export const PUBLIC_REPOS: readonly string[] = ['Axia-Growth/OperationKit']

const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/
const normRepo = (r: string): string => String(r ?? '').trim().replace(/\.git$/i, '').toLowerCase()

/** Always excluded, whatever `delivery_loop_excluded_prs` says. */
export const DELIVERY_LOOP_EXCLUDED_SEED: readonly ReservedPr[] = parseReservedPrs(DELIVERY_LOOP_DEFAULT_EXCLUDED)

export interface DeliveryLoopSettings {
  enabled: boolean
  workspaces: string[]
  excluded: ReservedPr[]
  /** The raw excluded text (UI). */
  excludedRaw: string
  fkKnown: string
  repo: string
  reviewModel: string
  /** Extra public repos from the OSS-sync / Dev settings (always refused). */
  publicRepos: string[]
}

const splitList = (raw: string | null): string[] =>
  String(raw ?? '')
    .split(/[\s,;]+/)
    .map(s => s.trim().toLowerCase())
    .filter(s => /^[a-z0-9][a-z0-9_-]{0,63}$/.test(s))

/** The switch alone. Anything but the exact string '1' is off. */
export function deliveryLoopEnabled(db: Database.Database | null | undefined): boolean {
  return readSetting(db, DELIVERY_LOOP_ENABLED) === '1'
}

export function isPublicRepo(repo: string, extra: readonly string[] = []): boolean {
  const r = normRepo(repo)
  if (!r) return false
  return [...PUBLIC_REPOS, ...extra].some(p => normRepo(p) === r)
}

/** The public repos configured for OSS sync / Dev (env first, then settings). Unusable values are dropped. */
export function configuredPublicRepos(db: Database.Database | null | undefined, env: NodeJS.ProcessEnv = process.env): string[] {
  const vals = [
    env.CC_OSS_SYNC_PUBLIC_REPO, readSetting(db, 'oss_sync_public_repo'),
    env.CC_DEV_OPS_PUBLIC_REPO, readSetting(db, 'dev_ops_public_repo'),
  ]
  return vals.map(v => String(v ?? '').trim()).filter(v => REPO_RE.test(v))
}

/** The private repo the loop may act on, or null when the configured value is unusable or public. */
export function loopRepo(raw: string | null | undefined, publicRepos: readonly string[] = []): string | null {
  const v = String(raw ?? '').trim() || DEFAULT_PRIVATE_REPO
  if (!REPO_RE.test(v)) return null
  if (isPublicRepo(v, publicRepos)) return null
  return v
}

export function readDeliveryLoopSettings(db: Database.Database | null | undefined): DeliveryLoopSettings {
  const enabled = deliveryLoopEnabled(db)
  const excludedRaw = readSetting(db, DELIVERY_LOOP_EXCLUDED_PRS) ?? DELIVERY_LOOP_DEFAULT_EXCLUDED
  const publicRepos = configuredPublicRepos(db)
  return {
    enabled,
    workspaces: splitList(readSetting(db, DELIVERY_LOOP_WORKSPACES)),
    excluded: [...DELIVERY_LOOP_EXCLUDED_SEED, ...parseReservedPrs(excludedRaw)],
    excludedRaw,
    fkKnown: readSetting(db, DELIVERY_LOOP_FK_KNOWN) ?? 'secret_versions:57',
    repo: loopRepo(readSetting(db, DELIVERY_LOOP_REPO), publicRepos) ?? '',
    reviewModel: (readSetting(db, DELIVERY_LOOP_REVIEW_MODEL) ?? '').trim() || DEFAULT_REVIEW_MODEL,
    publicRepos,
  }
}

/**
 * The admin the loop acts for: the one who last switched it on (that switch is
 * browser-cookie admin only, so it IS the approval), else the first admin. The
 * loop uses this person's GitHub connection for its reads, update-branch and
 * merges when the server itself has no GitHub login (obj 902616: without it
 * every card waited silently on `github_credential_missing`). It also hears
 * about failed deploys.
 */
export function loopOwnerPerson(db: Database.Database): number | null {
  try {
    const r = db.prepare("SELECT actor_user_id FROM setting_changes WHERE key = 'delivery_loop_enabled' AND new_value = '1' AND actor_user_id IS NOT NULL ORDER BY id DESC LIMIT 1").get() as { actor_user_id: number } | undefined
    if (r?.actor_user_id) {
      const ok = db.prepare("SELECT 1 FROM users WHERE id = ? AND role = 'admin'").get(r.actor_user_id)
      if (ok) return r.actor_user_id
    }
    const a = db.prepare("SELECT id FROM users WHERE role = 'admin' ORDER BY id LIMIT 1").get() as { id: number } | undefined
    return a?.id ?? null
  } catch {
    return null
  }
}

// ── foreign-key allowlist ─────────────────────────────────────────────────────

/** `table:count, table:count` → map. Bad tokens are ignored (they never widen anything). */
export function parseFkKnown(raw: string | null | undefined): Map<string, number> {
  const out = new Map<string, number>()
  for (const tok of String(raw ?? '').split(/[\s,;]+/)) {
    const m = /^([A-Za-z0-9_]+):(\d{1,9})$/.exec(tok.trim())
    if (m) out.set(m[1], Number(m[2]))
  }
  return out
}

/** Tables whose foreign-key miss count is above what is already known. Empty = no new miss. */
export function fkNewMisses(counts: Record<string, number>, known: Map<string, number>): string[] {
  const out: string[] = []
  for (const [table, n] of Object.entries(counts)) {
    if (!(n > 0)) continue
    const allowed = known.get(table) ?? 0
    if (n > allowed) out.push(`${table}:${n}${allowed ? ` (known ${allowed})` : ''}`)
  }
  return out.sort()
}

// ── admin writes ──────────────────────────────────────────────────────────────

export interface DeliveryLoopChange {
  enabled?: boolean
  workspaces?: string[]
  excluded_prs?: string
  fk_known?: string
}

export interface DeliveryLoopActor {
  userId: number
  username: string
}

/** Validate a change. Returns an error sentence or null. */
export function validateChange(c: DeliveryLoopChange): string | null {
  if (c.enabled !== undefined && typeof c.enabled !== 'boolean') return 'enabled must be true or false'
  if (c.workspaces !== undefined) {
    if (!Array.isArray(c.workspaces) || c.workspaces.some(w => typeof w !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(w.trim()))) {
      return 'workspaces must be a list of workspace slugs'
    }
  }
  if (c.excluded_prs !== undefined && (typeof c.excluded_prs !== 'string' || c.excluded_prs.length > 2000)) return 'excluded_prs must be text (owner/repo#N, comma separated)'
  if (c.fk_known !== undefined && (typeof c.fk_known !== 'string' || c.fk_known.length > 1000)) return 'fk_known must be text (table:count, comma separated)'
  return null
}

/**
 * Write a change: settings rows + one `setting_changes` row and one
 * `delivery_loop_audit` row per key that moved. The built-in exclusions stay
 * whatever the excluded text says (they are added on read).
 */
export function applyDeliveryLoopChange(db: Database.Database, c: DeliveryLoopChange, actor: DeliveryLoopActor): string[] {
  const next: Array<[string, string]> = []
  if (c.enabled !== undefined) next.push([DELIVERY_LOOP_ENABLED, c.enabled ? '1' : '0'])
  if (c.workspaces !== undefined) next.push([DELIVERY_LOOP_WORKSPACES, [...new Set(c.workspaces.map(w => w.trim().toLowerCase()))].join(',')])
  if (c.excluded_prs !== undefined) next.push([DELIVERY_LOOP_EXCLUDED_PRS, c.excluded_prs.trim()])
  if (c.fk_known !== undefined) next.push([DELIVERY_LOOP_FK_KNOWN, c.fk_known.trim()])
  const changed: string[] = []
  const tx = db.transaction(() => {
    for (const [key, value] of next) {
      const old = readSetting(db, key)
      if (old === value) continue
      db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value)
      recordSettingChange(db, { key, oldValue: old, newValue: value, actor: actor.username, actorUserId: actor.userId, via: 'admin-delivery-loop' })
      db.prepare(
        `INSERT INTO delivery_loop_audit (action, outcome, code, actor, user_id, key, detail) VALUES ('setting', 'done', ?, ?, ?, ?, ?)`,
      ).run(key, actor.username, actor.userId, `setting:${key}`, `${key}: ${old ?? '(unset)'} → ${value}`)
      changed.push(key)
    }
  })
  tx()
  return changed
}
