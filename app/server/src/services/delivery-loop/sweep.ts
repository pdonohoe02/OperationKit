/**
 * The delivery loop sweep (obj 902598). Host only: a 60 s timer plus a kick
 * from the reviewer-PASS branch of the state poller.
 *
 * Per pass, in order:
 *  1. the switch. OFF (or unreadable) = return at once: not one card is read.
 *  2. report loop deploys that finished: a line on each card that shipped
 *     ("merged and live at <sha>" on success); on rolled_back /
 *     rollback_failed also ONE line in the owner bot's chat.
 *  3. each card in review with a pass and a PR on the private repo →
 *     merge.ts (`processLoopCard`), one at a time. Each result is logged,
 *     kept in `delivery_loop_status` and, when its reason changed, said on the
 *     card (`recordLoopStatus`, obj 902616): the loop is never silent.
 *  4. one deploy at a time of the newest merge not yet shipped (deploy.ts). A
 *     refused deploy (app-side, or the host's preflight before anything changed)
 *     is a line on its cards + one chat line, once per target, and that target
 *     is not retried for DEPLOY_REFUSAL_BACKOFF_MS. A host that was busy (lock,
 *     an update.sh already running) is retried at the next pass, one card line
 *     per target.
 *  5. once a UTC day, the board cleanup (cleanup.ts).
 *
 * Telling the owner: no chat for success. The chat line goes only to the
 * owner bot (`delivery_loop_owner_bot`, default operation-kit-dev) for the
 * admin who switched the loop on, and only on rolled_back / rollback_failed /
 * a guard refusing a deploy.
 */
import type Database from 'better-sqlite3'
import type { User } from '@operationkit/shared'
import { getDb } from '../../db/index.js'
import type { AuthRequest } from '../../middleware/auth.js'
import { readSetting } from '../../lib/settings.js'
import { scrub } from '../dev-ops/audit.js'
import { deliveryLoopEnabled, loopOwnerPerson, readDeliveryLoopSettings, type DeliveryLoopSettings } from './settings.js'
import { DELIVERY_LOOP_MERGED_KIND, DELIVERY_LOOP_REFUSED_KIND, processLoopCard, type LoopCard, type LoopCardResult, type LoopNotes } from './merge.js'
import { resolveLiveCommit, reviewMergedPrCommit, startLoopDeploy, takeSettledLoopDeploys, type LiveCommit, type LoopDeployStart } from './deploy.js'
import { cleanupCandidates, MAX_CANCELS_PER_DAY, readCleanupRows } from './cleanup.js'
import type { ExecFn } from '../ci-green-gate-decide.js'
import { loopGithubSourceLabel, resolveLoopGithubAuth, type LoopGithubSource } from './github-auth.js'
import { devOpsHostConfig } from '../dev-ops/host-exec.js'
import { readWatcherHeartbeat } from './host-watcher.js'

export const DELIVERY_LOOP_TICK_MS = 60_000
export const DEPLOY_REFUSAL_BACKOFF_MS = 30 * 60_000
export const DELIVERY_LOOP_DEPLOYED_KIND = 'delivery_loop_deployed'
export const DELIVERY_LOOP_OWNER_BOT = 'delivery_loop_owner_bot'
export const DELIVERY_LOOP_STATUS_KIND = 'delivery_loop_status'
const DEFAULT_OWNER_BOT = 'operation-kit-dev'

// ── audit + card lines ────────────────────────────────────────────────────────

export function writeLoopAudit(db: Database.Database, row: { action: string; outcome: string; code?: string | null; objective_id?: number | null; repo?: string | null; pr_number?: number | null; head_sha?: string | null; key?: string | null; detail?: string | null; actor?: string | null; user_id?: number | null }): void {
  try {
    db.prepare(
      `INSERT INTO delivery_loop_audit (action, outcome, code, actor, user_id, objective_id, repo, pr_number, head_sha, key, detail)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(row.action, row.outcome, row.code ?? null, row.actor ?? 'delivery-loop', row.user_id ?? null, row.objective_id ?? null, row.repo ?? null, row.pr_number ?? null, row.head_sha ?? null, row.key ?? null, scrub(row.detail ?? null, 2000))
  } catch (err) {
    console.warn('[delivery-loop] audit write failed:', (err as Error).message)
  }
}

function auditKeySeen(db: Database.Database, key: string, sinceMs?: number): boolean {
  try {
    const row = db.prepare('SELECT created_at FROM delivery_loop_audit WHERE key = ? ORDER BY id DESC LIMIT 1').get(key) as { created_at: string } | undefined
    if (!row) return false
    if (sinceMs == null) return true
    return Date.now() - Date.parse(row.created_at.replace(' ', 'T') + 'Z') < sinceMs
  } catch {
    return true // unreadable: assume said, never spam
  }
}

function cardLine(db: Database.Database, card: { id: number; project?: string | null; workspace?: string | null }, title: string, metadata: Record<string, unknown>): void {
  try {
    db.prepare(
      `INSERT INTO activity_log (project, workspace, objective_id, event_type, title, detail, metadata) VALUES (?, ?, ?, 'decision', ?, NULL, ?)`,
    ).run(card.project || 'operationkit', card.workspace ?? null, card.id, scrub(title, 900), JSON.stringify(metadata))
  } catch (err) {
    console.warn(`[delivery-loop] card #${card.id}: line failed:`, (err as Error).message)
  }
}

export function loopNotes(db: Database.Database): LoopNotes {
  return {
    refuse(card, repo, prNumber, headSha, code, why) {
      const key = `refuse:${repo}#${prNumber}@${headSha}:${code}`
      if (auditKeySeen(db, key)) return false
      writeLoopAudit(db, { action: 'merge', outcome: 'refused', code, objective_id: card.id, repo, pr_number: prNumber, head_sha: headSha, key, detail: why })
      cardLine(db, card, `Delivery loop did not merge PR #${prNumber}: ${why}`, { kind: DELIVERY_LOOP_REFUSED_KIND, code, repo, pr_number: prNumber, head_sha: headSha })
      return true
    },
    merged(card, repo, prNumber, headSha, mergeSha) {
      db.prepare('INSERT OR IGNORE INTO delivery_loop_merges (repo, pr_number, objective_id, head_sha, merge_sha) VALUES (?, ?, ?, ?, ?)').run(repo, prNumber, card.id, headSha, mergeSha)
      writeLoopAudit(db, { action: 'merge', outcome: 'done', code: 'merged', objective_id: card.id, repo, pr_number: prNumber, head_sha: headSha, key: `merged:${repo}#${prNumber}`, detail: `squash-merged at ${mergeSha ?? 'unknown'}` })
      cardLine(db, card, `Delivery loop squash-merged PR #${prNumber} (reviewed head ${headSha.slice(0, 12)}${mergeSha ? `, merge ${mergeSha.slice(0, 12)}` : ''}); the deploy follows on its own.`, { kind: DELIVERY_LOOP_MERGED_KIND, repo, pr_number: prNumber, head_sha: headSha, merge_sha: mergeSha })
    },
    audit(row) {
      writeLoopAudit(db, row)
    },
  }
}

// ── per-card status, every tick (obj 902616) ──────────────────────────────────

/** The card line for a status the merge step did not already say itself. Pure. */
export function statusLine(r: Pick<LoopCardResult, 'outcome' | 'code' | 'detail' | 'pr_number'>): string {
  const pr = r.pr_number ? `PR #${r.pr_number}` : 'this card'
  const why = r.detail ? `: ${r.detail}` : ''
  switch (r.outcome) {
    case 'waiting': return `Delivery loop is waiting on ${pr} (${r.code})${why}`
    case 'skipped': return `Delivery loop is not handling ${pr} (${r.code})${why}`
    case 'updated': return `Delivery loop updated ${pr} from main${why}`
    case 'reviewed': return `Delivery loop reviewed ${pr} (${r.code})${why}`
    case 'refused': return `Delivery loop did not merge ${pr} (${r.code})${why}`
    case 'merged': return `Delivery loop merged ${pr}`
  }
}

/**
 * Write the loop's decision for one card: a log line EVERY tick (so a silent
 * loop is impossible), the `delivery_loop_status` row, and ONE card line when
 * the outcome/code changed since the last tick. Refusals and merges already
 * post their own card line (merge.ts notes), so they do not get a second one.
 * Returns true when a card line was written.
 */
export function recordLoopStatus(db: Database.Database, card: { id: number; project?: string | null; workspace?: string | null }, r: LoopCardResult): boolean {
  const detail = scrub(r.detail ?? null, 600)
  console.log(`[delivery-loop] card #${card.id}${r.pr_number ? ` PR #${r.pr_number}` : ''}${r.head_sha ? `@${r.head_sha.slice(0, 8)}` : ''}: ${r.outcome} ${r.code}${detail ? ` — ${detail}` : ''}`)
  let changed = true
  try {
    const prev = db.prepare('SELECT outcome, code FROM delivery_loop_status WHERE objective_id = ?').get(card.id) as { outcome: string; code: string } | undefined
    changed = !prev || prev.outcome !== r.outcome || prev.code !== r.code
    db.prepare(
      `INSERT INTO delivery_loop_status (objective_id, repo, pr_number, head_sha, outcome, code, detail) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(objective_id) DO UPDATE SET repo = excluded.repo, pr_number = excluded.pr_number, head_sha = excluded.head_sha,
         outcome = excluded.outcome, code = excluded.code, detail = excluded.detail, checked_at = datetime('now'),
         since = CASE WHEN delivery_loop_status.outcome = excluded.outcome AND delivery_loop_status.code = excluded.code THEN delivery_loop_status.since ELSE datetime('now') END`,
    ).run(card.id, r.repo ?? null, r.pr_number ?? null, r.head_sha ?? null, r.outcome, r.code, detail)
  } catch (err) {
    console.warn(`[delivery-loop] card #${card.id}: status write failed:`, (err as Error).message)
  }
  if (!changed || r.outcome === 'refused' || r.outcome === 'merged') return false
  cardLine(db, card, statusLine(r), { kind: DELIVERY_LOOP_STATUS_KIND, outcome: r.outcome, code: r.code, repo: r.repo ?? null, pr_number: r.pr_number ?? null, head_sha: r.head_sha ?? null })
  return true
}

// ── last tick (obj 902620) ────────────────────────────────────────────────────

/** GitHub access as the loop last resolved it: a source or a reason, never a token. */
export interface LoopGithubStatus {
  ok: boolean
  source?: LoopGithubSource
  source_label?: string
  code?: string
  why?: string
  needs?: string
  at: string
}

export interface LoopTick {
  at: string
  enabled: boolean
  cards: number
  /** Null when no card needed GitHub this tick (the last known value is kept). */
  github: LoopGithubStatus | null
  /** obj 902635: the last deploy step's outcome (code + plain reason; never raw output). */
  deploy?: LoopDeployStatus | null
}

export interface LoopDeployStatus {
  action: LoopDeployStart['action']
  code: string
  why: string
  target: string | null
  at: string
}

let lastTick: LoopTick | null = null
let lastGithub: LoopGithubStatus | null = null
let lastDeploy: LoopDeployStatus | null = null

/** The last sweep the server ran (in memory; a restart clears it until the next tick). */
export function readLoopTick(): LoopTick | null {
  return lastTick ? { ...lastTick, github: lastTick.github ?? lastGithub, deploy: lastDeploy } : null
}

/** Test hook. */
export function __resetLoopTickForTests(): void {
  lastTick = null
  lastGithub = null
  lastDeploy = null
}

function noteGithub(r: { ok: true; source: LoopGithubSource } | { ok: false; code: string; why: string; needs?: string }): void {
  const at = new Date().toISOString()
  lastGithub = r.ok
    ? { ok: true, source: r.source, source_label: loopGithubSourceLabel(r.source), at }
    : { ok: false, code: r.code, why: scrub(r.why, 600) ?? undefined, needs: r.needs, at }
}

/** The status rows, newest first (admin read). */
export function readLoopStatus(db: Database.Database, limit = 50): Array<Record<string, unknown>> {
  try {
    return db.prepare('SELECT * FROM delivery_loop_status ORDER BY checked_at DESC, objective_id DESC LIMIT ?').all(limit) as Array<Record<string, unknown>>
  } catch {
    return []
  }
}

// ── the owner bot's chat (failures only) ──────────────────────────────────────

/** Who hears about a failed deploy (and whose GitHub connection the loop uses): settings.ts. */
export { loopOwnerPerson } from './settings.js'

export async function postOwnerChat(db: Database.Database, content: string, meta: Record<string, unknown>): Promise<boolean> {
  const slug = (readSetting(db, DELIVERY_LOOP_OWNER_BOT) ?? '').trim().toLowerCase() || DEFAULT_OWNER_BOT
  const userId = loopOwnerPerson(db)
  if (!userId) return false
  try {
    const [{ findAgent }, { notifyBotMessage }] = await Promise.all([import('../agent-chat/engine.js'), import('../agent-chat/sidebar-live.js')])
    if (!findAgent(slug)) return false
    db.prepare("INSERT INTO agent_chat_messages (user_id, agent_slug, role, content, meta) VALUES (?, ?, 'assistant', ?, ?)").run(userId, slug, scrub(content, 1500), JSON.stringify({ kind: 'delivery_loop', ...meta }))
    notifyBotMessage(userId, slug)
    return true
  } catch (err) {
    console.warn('[delivery-loop] chat line failed:', (err as Error).message)
    return false
  }
}

// ── the sweep ─────────────────────────────────────────────────────────────────

export interface SweepDeps {
  db?: Database.Database
  /** GitHub runner (tests); else the merge credential chain per card. */
  exec?: ExecFn
  now?: () => number
  onlyCardId?: number
  /** Deploy step deps (tests). */
  liveSha?: () => Promise<string | null>
  hostRunnerOff?: () => Promise<boolean>
  updateRunning?: () => Promise<boolean | null>
  startDeploy?: typeof startLoopDeploy
  skipDeploy?: boolean
  skipCleanup?: boolean
  /** Ride-along review of a PR a person merged (tests); else deploy.ts `reviewMergedPrCommit`. */
  reviewMergedCommit?: (sha: string) => Promise<boolean>
}

export interface SweepResult {
  enabled: boolean
  cards: LoopCardResult[]
  deploy?: LoopDeployStart | null
  reported?: number
  cancelled?: number[]
}

const CARD_SQL = (n: number) => `SELECT * FROM objectives WHERE status = 'review' AND ai_review_verdict = 'pass' AND deleted_at IS NULL
   AND pr_url IS NOT NULL AND pr_number IS NOT NULL AND lower(workspace) IN (${Array.from({ length: n }, () => '?').join(',')})`

export async function runDeliveryLoopSweep(deps: SweepDeps = {}): Promise<SweepResult> {
  const db = deps.db ?? getDb()
  // 1. The switch, before anything else is read.
  if (!deliveryLoopEnabled(db)) {
    logOnce('switch', '[delivery-loop] off (settings.delivery_loop_enabled is not 1)')
    lastTick = { at: new Date().toISOString(), enabled: false, cards: 0, github: null }
    return { enabled: false, cards: [] }
  }
  logOnce('switch', '[delivery-loop] on')
  const s = readDeliveryLoopSettings(db)
  if (!s.workspaces.length || !s.repo) {
    logOnce('config', `[delivery-loop] idle: ${!s.workspaces.length ? 'no workspace in delivery_loop_workspaces' : 'delivery_loop_repo is unusable or public'}`)
    lastTick = { at: new Date().toISOString(), enabled: true, cards: 0, github: null }
    return { enabled: true, cards: [] }
  }
  lastLogged.delete('config')
  const now = deps.now ?? Date.now

  // 2. Finished deploys.
  const reported = await reportSettled(db, now)

  // 3. Cards.
  const notes = loopNotes(db)
  const params: unknown[] = [...s.workspaces]
  let sql = CARD_SQL(s.workspaces.length)
  if (deps.onlyCardId != null) { sql += ' AND id = ?'; params.push(deps.onlyCardId) }
  const cards = db.prepare(`${sql} ORDER BY id`).all(...params) as LoopCard[]
  const results: LoopCardResult[] = []
  const grantorUserId = loopOwnerPerson(db)
  for (const card of cards) {
    if (inFlight.has(card.id)) continue
    inFlight.add(card.id)
    let r: LoopCardResult
    try {
      r = await processLoopCard(card, s, { db, exec: deps.exec, now, notes, grantorUserId, onGithubAuth: noteGithub })
    } catch (err) {
      r = { objective_id: card.id, outcome: 'waiting', code: 'error', detail: (err as Error).message, pr_number: Number(card.pr_number) || undefined }
    } finally {
      inFlight.delete(card.id)
    }
    results.push(r)
    recordLoopStatus(db, card, r)
  }
  if (deps.onlyCardId == null) lastTick = { at: new Date().toISOString(), enabled: true, cards: cards.length, github: null }
  if (deps.onlyCardId == null && !cards.length) logOnce('cards', `[delivery-loop] no card in review with an AI pass and a PR in ${s.workspaces.join(', ')}`)
  else lastLogged.delete('cards')

  // 4. Deploy.
  let deploy: LoopDeployStart | null = null
  if (!deps.skipDeploy) {
    deploy = await deployStep(db, s, deps, now)
    if (deploy) {
      lastDeploy = {
        action: deploy.action, code: deploy.code, why: 'why' in deploy ? scrub(deploy.why, 300) ?? '' : '',
        target: 'target' in deploy ? deploy.target : null, at: new Date().toISOString(),
      }
    }
    if (deploy && deploy.action !== 'nothing') {
      const why = 'why' in deploy ? deploy.why : ''
      console.log(`[delivery-loop] deploy: ${deploy.action}${'code' in deploy ? ` ${deploy.code}` : ''}${'target' in deploy ? ` ${deploy.target.slice(0, 12)}` : ''}${why ? ` — ${scrub(why, 300)}` : ''}`)
    }
  }

  // 5. Cleanup, once a day.
  let cancelled: number[] | undefined
  if (!deps.skipCleanup) cancelled = await dailyCleanup(db, s, now)
  return { enabled: true, cards: results, deploy, reported, cancelled }
}

async function reportSettled(db: Database.Database, now: () => number): Promise<number> {
  const settled = takeSettledLoopDeploys(db, now)
  for (const d of settled) {
    const short = d.target.slice(0, 12)
    const ok = d.status === 'deployed' || d.status === 'unchanged'
    writeLoopAudit(db, { action: 'deploy', outcome: d.status, code: d.status, key: `deploy-settled:${d.deployId}`, detail: `deploy #${d.deployId} → ${d.target}: ${d.detail ?? ''}`.slice(0, 2000) })
    if (d.retry) {
      // Nothing changed on the host; the merges are pending again. A preflight
      // refusal is a guard refusing (card + owner chat, once per target, and the
      // refusal backoff); a busy host (lock / update.sh running) is retried at
      // the next pass with one card line per target.
      const guard = d.step === 'preflight'
      const key = `${guard ? 'deploy-refused' : 'deploy-retry'}:${d.target.toLowerCase()}`
      const firstTime = !auditKeySeen(db, key)
      writeLoopAudit(db, { action: 'deploy', outcome: 'refused', code: d.step, key, detail: d.detail })
      if (firstTime) {
        const why = (d.detail ?? 'failed').slice(0, 300)
        for (const id of d.cards) {
          const card = db.prepare('SELECT id, project, workspace FROM objectives WHERE id = ?').get(id) as { id: number; project: string | null; workspace: string | null } | undefined
          if (card) cardLine(db, card, `Delivery loop did not deploy ${short} yet: ${why}. Nothing was changed on the server; it will try again.`, { kind: DELIVERY_LOOP_REFUSED_KIND, deploy_id: d.deployId, step: d.step, target_sha: d.target })
        }
        if (guard) await postOwnerChat(db, `Delivery loop refused to deploy ${short} (host preflight): ${why}. Nothing was changed on the server.`, { deploy_id: d.deployId, step: d.step, target_sha: d.target })
      }
      continue
    }
    for (const id of d.cards) {
      const card = db.prepare('SELECT id, project, workspace FROM objectives WHERE id = ?').get(id) as { id: number; project: string | null; workspace: string | null } | undefined
      if (!card) continue
      const title = ok
        ? `Delivery loop: merged and live at ${short} (deploy #${d.deployId}; every post-check passed).`
        : d.status === 'rolled_back'
          ? `Delivery loop: deploy #${d.deployId} of ${short} failed and was rolled back; nothing new is live.`
          : d.status === 'rollback_failed'
            ? `Delivery loop: deploy #${d.deployId} of ${short} failed and the rollback did not bring the site back. It needs a person.`
            : `Delivery loop: deploy #${d.deployId} of ${short} did not run (${(d.detail ?? 'failed').slice(0, 300)}).`
      cardLine(db, card, title, { kind: DELIVERY_LOOP_DEPLOYED_KIND, deploy_id: d.deployId, status: d.status, target_sha: d.target })
    }
    if (d.status === 'rolled_back' || d.status === 'rollback_failed') {
      const cardsTxt = d.cards.length ? ` Cards: ${d.cards.map(c => `#${c}`).join(', ')}.` : ''
      await postOwnerChat(db, d.status === 'rolled_back'
        ? `Delivery loop deploy #${d.deployId} of ${short} failed a check and was rolled back. Nothing new is live.${cardsTxt}`
        : `Delivery loop deploy #${d.deployId} of ${short} failed and the rollback did not bring the site back. It needs a person now.${cardsTxt}`,
      { deploy_id: d.deployId, status: d.status })
    }
  }
  return settled.length
}

async function deployStep(db: Database.Database, s: DeliveryLoopSettings, deps: SweepDeps, now: () => number): Promise<LoopDeployStart | null> {
  const pending = db.prepare('SELECT merge_sha, objective_id FROM delivery_loop_merges WHERE deploy_id IS NULL ORDER BY id DESC LIMIT 1').get() as { merge_sha: string | null; objective_id: number | null } | undefined
  if (!pending) return null
  if (pending.merge_sha && auditKeySeen(db, `deploy-refused:${pending.merge_sha.toLowerCase()}`, DEPLOY_REFUSAL_BACKOFF_MS)) return null
  let exec = deps.exec
  if (!exec) {
    const card = pending.objective_id ? (db.prepare('SELECT * FROM objectives WHERE id = ?').get(pending.objective_id) as LoopCard | undefined) ?? null : null
    const auth = await resolveLoopGithubAuth({ card, workspace: card?.workspace ?? s.workspaces[0], repo: s.repo, grantorUserId: loopOwnerPerson(db) })
    if (!auth.ok) return { action: 'wait', code: auth.code, why: auth.why }
    exec = auth.exec
  }
  // One read-only src-info on the host per pass answers both questions.
  let info: Promise<Awaited<ReturnType<typeof import('../dev-ops/end-state.js')['readSourceCheckout']>>> | null = null
  const srcInfo = () => (info ??= import('../dev-ops/end-state.js').then(m => m.readSourceCheckout()))
  // obj 902635: src-info, else the app's own GIT_SHA; a refused helper (HOST_RUNNER off) is its own reason.
  let live: Promise<LiveCommit> | null = null
  // obj 902638: the host deploy watcher's heartbeat answers both when src-info cannot.
  const heartbeat = () => {
    const hc = devOpsHostConfig()
    if (!hc.ok) return null
    const hb = readWatcherHeartbeat(hc.config.dataDir, now())
    return hb.fresh ? hb : null
  }
  const liveCommit = () => (live ??= srcInfo().then(r => resolveLiveCommit(r, process.env, console.warn, r.ok ? null : heartbeat()?.head ?? null)))
  const liveSha = deps.liveSha ?? (async () => (await liveCommit()).sha)
  const hostRunnerOff = deps.hostRunnerOff ?? (deps.liveSha ? undefined : async () => (await liveCommit()).hostRunnerOff)
  const updateRunning = deps.updateRunning ?? (deps.liveSha ? undefined : async () => {
    const r = await srcInfo()
    return r.ok ? r.update_running : heartbeat()?.update_running ?? null
  })
  const ghExec = exec
  const reviewMergedCommit = deps.reviewMergedCommit ?? ((sha: string) => reviewMergedPrCommit(db, ghExec, s, sha))
  const r = await (deps.startDeploy ?? startLoopDeploy)({ db, exec, settings: s, now, liveSha, hostRunnerOff, updateRunning, reviewMergedCommit, rideAlongDecisions: true })
  const ids = r.action === 'refused' || r.action === 'started' || r.action === 'already_live' ? r.merges.map(m => m.objective_id).filter((x): x is number => x != null) : []
  if (r.action === 'refused') {
    const key = `deploy-refused:${r.target}`
    writeLoopAudit(db, { action: 'deploy', outcome: 'refused', code: r.code, key, detail: r.why })
    const firstTime = !db.prepare("SELECT 1 FROM delivery_loop_audit WHERE key = ? AND id < (SELECT MAX(id) FROM delivery_loop_audit WHERE key = ?) LIMIT 1").get(key, key)
    if (firstTime) {
      for (const id of ids) {
        const card = db.prepare('SELECT id, project, workspace FROM objectives WHERE id = ?').get(id) as { id: number; project: string | null; workspace: string | null } | undefined
        if (card) cardLine(db, card, `Delivery loop did not deploy ${r.target.slice(0, 12)}: ${r.why}`, { kind: DELIVERY_LOOP_REFUSED_KIND, code: r.code, target_sha: r.target })
      }
      await postOwnerChat(db, `Delivery loop refused to deploy ${r.target.slice(0, 12)} (${r.code}): ${r.why}. Nothing was changed on the server.`, { code: r.code, target_sha: r.target })
    }
  } else if (r.action === 'held') {
    // obj 902739: ONE decision is the ask; the audit says so once per decision and state, never every pass.
    const key = `deploy-held:${r.decisionId ?? 'none'}:${r.code === 'ride_along_asked' ? 'ride_along_open' : r.code}`
    if (!auditKeySeen(db, key)) writeLoopAudit(db, { action: 'deploy', outcome: 'waiting', code: r.code, key, detail: r.why })
  } else if (r.action === 'started') {
    writeLoopAudit(db, { action: 'deploy', outcome: 'started', code: 'started', key: `deploy-started:${r.deployId}`, detail: `deploy #${r.deployId} → ${r.target}` })
  } else if (r.action === 'already_live') {
    db.prepare(`UPDATE delivery_loop_merges SET deploy_id = 0 WHERE deploy_id IS NULL AND id IN (${r.merges.map(() => '?').join(',')})`).run(...r.merges.map(m => m.id))
    for (const id of ids) {
      const card = db.prepare('SELECT id, project, workspace FROM objectives WHERE id = ?').get(id) as { id: number; project: string | null; workspace: string | null } | undefined
      if (card) cardLine(db, card, `Delivery loop: merged and live at ${r.target.slice(0, 12)} (already in the running code).`, { kind: DELIVERY_LOOP_DEPLOYED_KIND, status: 'already_live', target_sha: r.target })
    }
  }
  return r
}

async function dailyCleanup(db: Database.Database, s: DeliveryLoopSettings, now: () => number): Promise<number[]> {
  const day = new Date(now()).toISOString().slice(0, 10)
  const key = `cleanup:${day}`
  if (auditKeySeen(db, key)) return []
  writeLoopAudit(db, { action: 'cleanup', outcome: 'started', key, detail: `daily cleanup ${day}` })
  const rows = readCleanupRows(db, s.workspaces)
  // A PR still open on GitHub is never "superseded by title"; without a reliable
  // read here every card that has a PR is treated as open (fail toward keeping it).
  const openPrKeys = new Set(rows.open.map(c => {
    const m = /github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)/i.exec(c.pr_url ?? '')
    return m ? `${m[1].toLowerCase()}#${m[2]}` : ''
  }).filter(Boolean))
  const done = new Set(rows.done.map(d => {
    const m = /github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)/i.exec(d.pr_url ?? '')
    return m ? `${m[1].toLowerCase()}#${m[2]}` : ''
  }))
  for (const k of done) openPrKeys.delete(k)
  const candidates = cleanupCandidates(rows.open, rows.done, rows.loopMerged, openPrKeys).slice(0, MAX_CANCELS_PER_DAY)
  if (!candidates.length) return []
  const userId = loopOwnerPerson(db)
  const user = userId ? (db.prepare('SELECT * FROM users WHERE id = ?').get(userId) as User | undefined) : undefined
  if (!user) return []
  const { runStatusChange } = await import('../objectives-status-service.js')
  const out: number[] = []
  for (const c of candidates) {
    const req = { user, headers: {}, authVia: 'session' } as unknown as AuthRequest
    const r = await runStatusChange(req, c.id, 'cancelled', { actor: 'delivery-loop (daily cleanup)', pathway: 'delivery-loop:cleanup', humanTerminal: false })
    writeLoopAudit(db, { action: 'cleanup', outcome: r.code === 200 ? 'done' : 'refused', code: String(r.code), objective_id: c.id, key: `cleanup-card:${c.id}`, detail: c.reason })
    if (r.code === 200) {
      const card = db.prepare('SELECT id, project, workspace FROM objectives WHERE id = ?').get(c.id) as { id: number; project: string | null; workspace: string | null }
      cardLine(db, card, `Delivery loop cleanup cancelled this card: ${c.reason}.`, { kind: 'delivery_loop_cleanup', superseded_by: c.supersededBy })
      out.push(c.id)
    }
  }
  return out
}

// ── scheduling (host only) ────────────────────────────────────────────────────

const inFlight = new Set<number>()
let timer: ReturnType<typeof setInterval> | null = null
let running: Promise<unknown> | null = null
let runningSince = 0
/** Steady-state lines (switch on/off, idle) are logged when they change, not every minute. */
const lastLogged = new Map<string, string>()
function logOnce(key: string, line: string): void {
  if (lastLogged.get(key) === line) return
  lastLogged.set(key, line)
  console.log(line)
}

function runOnce(deps: SweepDeps = {}): void {
  if (running) {
    // A sweep that never finishes would stop the loop with no trace: say so every tick.
    const mins = Math.round((Date.now() - runningSince) / 60_000)
    if (mins >= 5) console.warn(`[delivery-loop] previous sweep still running after ${mins} min; this tick skipped`)
    return
  }
  runningSince = Date.now()
  running = runDeliveryLoopSweep(deps)
    .catch(err => console.warn('[delivery-loop] sweep failed:', (err as Error).message))
    .finally(() => { running = null })
}

/** Host only (index.ts, never on a scratch instance). The sweep itself does nothing while the switch is off. */
export function startDeliveryLoopSweeper(): void {
  if (timer) return
  console.log(`[delivery-loop] sweeper started (every ${DELIVERY_LOOP_TICK_MS / 1000}s); it does nothing while settings.delivery_loop_enabled is not 1`)
  timer = setInterval(() => runOnce(), DELIVERY_LOOP_TICK_MS)
  timer.unref?.()
}

export function stopDeliveryLoopSweeper(): void {
  if (timer) clearInterval(timer)
  timer = null
}

/** From the reviewer-PASS branch. A no-op unless the sweeper runs (host only) and the switch is on. */
export function kickDeliveryLoop(cardId: number): void {
  if (!timer) return
  setImmediate(() => {
    if (running || inFlight.has(cardId)) return
    runDeliveryLoopSweep({ onlyCardId: cardId, skipDeploy: true, skipCleanup: true }).catch(err => console.warn('[delivery-loop] kick failed:', (err as Error).message))
  })
}
