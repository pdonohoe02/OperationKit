/**
 * Host disk: what the app does around the host's retention rules (obj 902830).
 *
 * 2026-12-10 the server disk hit 100% and card work stopped: every card that
 * could not start raised its own Needs-you decision. The host now cleans up by
 * itself (install/disk-cleanup.sh, hourly + around every deploy, as root, from an
 * allow-list of folder names). The app never deletes anything there; it only:
 *
 *  1. answers the host's read-only question "which of these cards are closed,
 *     which are open" (`cardCleanupStatus`, route
 *     POST /api/internal/delivery-loop/host-cleanup/cards, localhost + secret),
 *  2. raises ONE plain Needs-you decision when the disk is STILL over the
 *     threshold after the host's cleanup ran (`syncHostDiskDecision`), and
 *     withdraws it when space is back,
 *  3. parks a card that could not be woken because the disk was full
 *     (`noteDiskWaitingCard`, from the internal message route) and starts it
 *     again on its own once space is back, so no card asks a decision of its own,
 *  4. folds any worker/bot ask about disk space into that one decision
 *     (`planRaise` via lib/disk-space-ask.ts).
 *
 * The heartbeat (<data>/delivery-loop/host.json) carries disk_used_pct and the
 * last cleanup summary. Kill switch: settings.host_disk_decision_enabled='0'.
 */
import type Database from 'better-sqlite3'
import type { DecisionBriefing } from '@operationkit/shared'
import { readWatcherHeartbeat, type WatcherHeartbeat } from './delivery-loop/host-watcher.js'
import { raiseDecision, withdrawDecision } from './decisions.js'
import { defaultModelIdIn } from './model-registry.js'
import { loopOwnerPerson, readDeliveryLoopSettings } from './delivery-loop/settings.js'
import { diskAction, readHostDisk } from '../lib/host-disk.js'
import { HOST_DISK_ORIGIN } from '../lib/disk-space-ask.js'

export { HOST_DISK_ORIGIN }

/** Same default as the host's DISK_CLEAN_PCT. */
export const HOST_DISK_THRESHOLD_PCT = 85
/** A cleanup older than this does not count as "cleanup ran and it is still high". */
export const CLEANUP_RECENT_MS = 2 * 60 * 60_000
export const DECISION_KEY = 'host_disk_decision_id'
export const WAITING_KEY = 'host_disk_waiting_cards'
export const MAX_RESTARTS_PER_TICK = 5
const CLOSED = new Set(['done', 'cancelled'])

// ── 1. the host's card-status question ───────────────────────────────────────

export interface CardCleanupStatus {
  /** Done / cancelled (or deleted) and unchanged for `closedHours`: its folders may go. */
  closed: number[]
  /** Exists and is not finished: its folders always stay. Ids in neither list are unknown = kept. */
  open: number[]
}

export function cardCleanupStatus(db: Database.Database, ids: readonly number[], closedHours: number, now: number = Date.now()): CardCleanupStatus {
  const want = [...new Set(ids.filter(n => Number.isSafeInteger(n) && n > 0))].slice(0, 5000)
  const hours = Number.isFinite(closedHours) && closedHours >= 1 ? closedHours : 24
  const cutoff = now - hours * 3600_000
  const closed: number[] = []
  const open: number[] = []
  const stmt = db.prepare('SELECT id, status, updated_at, deleted_at FROM objectives WHERE id = ?')
  for (const id of want) {
    const r = stmt.get(id) as { id: number; status: string; updated_at: string | null; deleted_at: string | null } | undefined
    if (!r) continue
    const finished = CLOSED.has(r.status) || (r.deleted_at != null && r.status !== 'working')
    if (!finished) { open.push(id); continue }
    const t = r.updated_at ? Date.parse(r.updated_at.replace(' ', 'T') + (/[zZ]|[+-]\d\d:?\d\d$/.test(r.updated_at) ? '' : 'Z')) : NaN
    if (Number.isFinite(t) && t <= cutoff) closed.push(id)
  }
  return { closed, open }
}

// ── 2. the one decision ──────────────────────────────────────────────────────

export type DiskVerdict =
  | { state: 'unknown' }
  | { state: 'ok'; pct: number }
  /** Over the threshold, no recent cleanup yet (the hourly run or the next deploy cleans first). */
  | { state: 'high_cleaning'; pct: number }
  /** Over the threshold AND a cleanup in the last two hours left it over. */
  | { state: 'high_after_cleanup'; pct: number; afterPct: number }

export function diskVerdict(hb: WatcherHeartbeat, now: number, threshold: number = HOST_DISK_THRESHOLD_PCT): DiskVerdict {
  if (!hb.present || !hb.fresh || hb.disk_used_pct == null) return { state: 'unknown' }
  const pct = hb.disk_used_pct
  if (pct <= threshold) return { state: 'ok', pct }
  const c = hb.disk_cleanup
  const at = c ? Date.parse(c.at) : NaN
  if (c && Number.isFinite(at) && now - at <= CLEANUP_RECENT_MS && c.after_pct != null && c.after_pct > threshold) {
    return { state: 'high_after_cleanup', pct, afterPct: c.after_pct }
  }
  return { state: 'high_cleaning', pct }
}

export function hostDiskBriefing(pct: number, threshold: number = HOST_DISK_THRESHOLD_PCT): DecisionBriefing {
  return {
    context: `The server disk is ${pct}% full after the automatic cleanup ran (old backups, closed cards' folders, docker build cache, logs). What is left is outside the cleanup's allow-list, for example a staging copy, extra backups or project data. Cards that need disk wait and restart on their own once it is under ${threshold}%.`,
    question: 'How should we free more disk space on the server?',
    options: [
      {
        key: 'A',
        label: 'Delete data by hand',
        pros: ['No new cost', 'Frees space today'],
        cons: ['Deleting is destructive: someone on the host picks what goes (e.g. an old staging copy or backup)'],
        next: 'An admin on the host removes the named folders; cards restart on their own when the disk is under the threshold.',
      },
      {
        key: 'B',
        label: 'Add disk space',
        pros: ['Nothing is deleted', 'Room to grow'],
        cons: ['Extra monthly cost from the server provider'],
        next: 'You add storage at the provider; cards restart on their own once the disk is under the threshold.',
      },
    ],
    recommended: 'A',
    recommended_why: 'The 2026-12-10 cleanup showed most of the disk was leftovers, so deleting is usually enough and costs nothing.',
  }
}

function getSetting(db: Database.Database, key: string): string | null {
  try {
    const r = db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value?: string } | undefined
    return r?.value ?? null
  } catch {
    return null
  }
}
function putSetting(db: Database.Database, key: string, value: string | null): void {
  if (value == null) db.prepare('DELETE FROM settings WHERE key = ?').run(key)
  else db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value)
}

export function hostDiskDecisionEnabled(db: Database.Database): boolean {
  return getSetting(db, 'host_disk_decision_enabled') !== '0'
}

/** The workspace the one decision goes to: a setting, else the delivery loop's, else the first workspace. */
export function hostDiskWorkspace(db: Database.Database): string | null {
  const set = getSetting(db, 'host_disk_decision_workspace')
  if (set && /^[A-Za-z0-9_.-]{1,64}$/.test(set)) return set
  try {
    const loop = readDeliveryLoopSettings(db).workspaces[0]
    if (loop) return loop
  } catch { /* no loop settings */ }
  try {
    const r = db.prepare('SELECT slug FROM workspaces ORDER BY rowid LIMIT 1').get() as { slug: string } | undefined
    return r?.slug ?? null
  } catch {
    return null
  }
}

/** The tracked decision, when it is still open. */
export function openHostDiskDecision(db: Database.Database): { id: number; objective_id: number | null } | null {
  const raw = getSetting(db, DECISION_KEY)
  const id = raw ? Number(raw) : NaN
  if (!Number.isSafeInteger(id) || id <= 0) return null
  try {
    const r = db.prepare("SELECT id, objective_id FROM decisions WHERE id = ? AND state = 'open'").get(id) as { id: number; objective_id: number | null } | undefined
    return r ?? null
  } catch {
    return null
  }
}

function raiseHostDiskDecision(db: Database.Database, workspace: string, pct: number): number | null {
  const owner = loopOwnerPerson(db)
  const tx = db.transaction(() => {
    const card = Number(db.prepare(
      `INSERT INTO objectives (model, title, description, agent_context, workspace, category, type, status, origin, created_by, assigned_user_id, job_disposition, job_review_note, skip_ai_review)
       VALUES (?, ?, ?, 'general', ?, 'operations', 'task', 'done', ?, ?, ?, 'needs_review', ?, 1)`,
    ).run(
      defaultModelIdIn(db),
      `Server disk ${pct}% full after the automatic cleanup`,
      'The server filed this card to hold ONE decision about disk space. It is never started. Cards that could not start for lack of disk wait and restart on their own once space is back.',
      workspace, HOST_DISK_ORIGIN, owner, owner,
      `Server disk ${pct}% used after the automatic cleanup.`,
    ).lastInsertRowid)
    const r = raiseDecision(db, {
      objective_id: card, workspace, source: 'job_disposition', agent_slug: null,
      actor: { type: 'system', job: HOST_DISK_ORIGIN }, briefing: hostDiskBriefing(pct), skipPolicy: true,
    })
    if (!r.ok) throw new Error(r.errors.join('; '))
    putSetting(db, DECISION_KEY, String(r.decision.id))
    return r.decision.id
  })
  try {
    return tx()
  } catch (err) {
    console.warn('[host-disk] decision not raised:', (err as Error).message.slice(0, 200))
    return null
  }
}

export interface HostDiskTickDeps {
  heartbeat?: () => WatcherHeartbeat
  /** Start a waiting card (the internal status route in production). */
  startCard?: (id: number) => Promise<boolean>
  /** Free space read in-process when no heartbeat (true = not critically full). */
  localDiskOk?: () => boolean
}

export interface HostDiskTickResult {
  verdict: DiskVerdict['state']
  raised: number | null
  withdrawn: number | null
  restarted: number[]
}

/** One pass. Never throws. */
export async function syncHostDiskDecision(db: Database.Database, dataDir: string, now: number = Date.now(), deps: HostDiskTickDeps = {}): Promise<HostDiskTickResult> {
  const out: HostDiskTickResult = { verdict: 'unknown', raised: null, withdrawn: null, restarted: [] }
  try {
    const hb = (deps.heartbeat ?? (() => readWatcherHeartbeat(dataDir, now)))()
    const v = diskVerdict(hb, now)
    out.verdict = v.state
    if (!hostDiskDecisionEnabled(db)) return out
    if (v.state === 'high_after_cleanup') {
      // ONE decision per high period: a tracked id (open, answered or withdrawn)
      // is cleared only once the disk is back under the threshold.
      if (!getSetting(db, DECISION_KEY)) {
        const ws = hostDiskWorkspace(db)
        if (ws) out.raised = raiseHostDiskDecision(db, ws, v.pct)
      }
    } else if (v.state === 'ok') {
      const open = openHostDiskDecision(db)
      if (open) {
        withdrawDecision(db, open.id, `disk space is back (${v.pct}% used)`)
        out.withdrawn = open.id
      }
      if (getSetting(db, DECISION_KEY)) putSetting(db, DECISION_KEY, null)
    }
    const spaceBack = v.state === 'ok' || (v.state === 'unknown' && (deps.localDiskOk ?? defaultLocalDiskOk)())
    if (spaceBack) out.restarted = await restartWaitingCards(db, deps.startCard)
  } catch (err) {
    console.warn('[host-disk] tick failed:', (err as Error).message.slice(0, 200))
  }
  return out
}

function defaultLocalDiskOk(): boolean {
  const d = readHostDisk()
  return d ? diskAction(d) !== 'block' : false
}

// ── 3. cards waiting for disk ────────────────────────────────────────────────

export function diskWaitingCards(db: Database.Database): number[] {
  try {
    const v = JSON.parse(getSetting(db, WAITING_KEY) ?? '[]') as unknown
    return Array.isArray(v) ? [...new Set(v.map(Number).filter(n => Number.isSafeInteger(n) && n > 0))] : []
  } catch {
    return []
  }
}

/** Park a card that could not be woken for lack of disk. Idempotent. */
export function noteDiskWaitingCard(db: Database.Database, objectiveId: number): void {
  const list = diskWaitingCards(db)
  if (list.includes(objectiveId)) return
  putSetting(db, WAITING_KEY, JSON.stringify([...list, objectiveId].slice(-500)))
}

async function restartWaitingCards(db: Database.Database, startCard?: (id: number) => Promise<boolean>): Promise<number[]> {
  const list = diskWaitingCards(db)
  if (!list.length) return []
  const started: number[] = []
  const keep: number[] = []
  let tries = 0
  for (const id of list) {
    const r = db.prepare('SELECT status, deleted_at FROM objectives WHERE id = ?').get(id) as { status: string; deleted_at: string | null } | undefined
    if (!r || r.deleted_at != null || CLOSED.has(r.status) || r.status === 'working') continue // nothing to restart
    if (tries >= MAX_RESTARTS_PER_TICK || !startCard) { keep.push(id); continue }
    tries++
    let ok = false
    try { ok = await startCard(id) } catch { ok = false }
    if (ok) started.push(id)
    else keep.push(id)
  }
  putSetting(db, WAITING_KEY, keep.length ? JSON.stringify(keep) : null)
  return started
}

// ── 4. the raise gate ────────────────────────────────────────────────────────
// lib/disk-space-ask.ts: `isDiskSpaceAsk` + `openHostDiskDecisionIn`, used by planRaise.

// ── host-only timer ──────────────────────────────────────────────────────────

const TICK_MS = 5 * 60_000
let timer: ReturnType<typeof setInterval> | null = null

/** Host instance only (index.ts). Every 5 minutes: the one decision + restarting waiting cards. */
export function startHostDiskTick(getDbFn: () => Database.Database): void {
  if (timer) return
  const dataDir = process.env.CC_DEV_OPS_DATA_DIR || '/app/data'
  let running = false
  const tick = async () => {
    if (running) return
    running = true
    try {
      const { startChildViaInternalApi } = await import('./fanout-runtime.js')
      const r = await syncHostDiskDecision(getDbFn(), dataDir, Date.now(), { startCard: startChildViaInternalApi })
      if (r.raised || r.withdrawn || r.restarted.length) {
        console.log(`[host-disk] ${r.verdict}: raised=${r.raised ?? '-'} withdrawn=${r.withdrawn ?? '-'} restarted=${r.restarted.join(',') || '-'}`)
      }
    } finally {
      running = false
    }
  }
  timer = setInterval(() => { void tick() }, TICK_MS)
  timer.unref()
  setTimeout(() => { void tick() }, 60_000).unref()
}
