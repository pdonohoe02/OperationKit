/**
 * The delivery loop's host-status read (obj 902598).
 *
 *   GET /api/internal/delivery-loop/host-status   (localhost + X-Internal-Secret)
 *     → { ok, commit, service_token, integrity, fk: { table: misses }, loop_enabled, dev_ops_enabled }
 *   ?deploy_id=<n>  (obj 902638 / obj 902740, the host deploy watcher's cross-check)
 *     adds deploy: { id, target_sha, state, merged_by_loop } | null (loop deploy)
 *     and dev_deploy: { id, state, by_admin } | null (Operation Kit Dev chat deploy).
 *     Ids, booleans and shas only.
 *
 *   POST /api/internal/delivery-loop/host-cleanup/cards   (localhost + X-Internal-Secret; obj 902830)
 *     body { ids: number[] (≤ 5000), closed_hours?: number }
 *     → { ok, closed: ids done/cancelled and unchanged for closed_hours, open: ids not finished }
 *     install/disk-cleanup.sh asks it before removing a card's worktree / scratch
 *     folder. Ids only; an id in neither list is unknown and the host keeps it.
 *
 * host-runner.sh `loop-deploy` reads it through install/lib.sh `app_internal`
 * before the update (foreign-key preflight, service-token flag) and after it
 * (post-checks). Booleans and counts ONLY: never a secret value, a row or a
 * table's content. Both PRAGMAs are read-only.
 */
import { Router, type Request, type Response } from 'express'
import { getDb } from '../db/index.js'
import { isLocalhost } from '../lib/is-localhost.js'
import { requireInternalSecret } from '../middleware/internal-secret.js'
import { buildCommit } from '../lib/build-info.js'
import { serviceTokenConfigured } from '../services/home-screen-app.js'
import { foreignKeyCounts, LOOP_DEPLOY_BOT } from '../services/delivery-loop/deploy.js'
import { deliveryLoopEnabled } from '../services/delivery-loop/settings.js'
import { DEV_OPS_BOT_SLUG, getDevOpsSwitch } from '../services/dev-ops/switch.js'
import type Database from 'better-sqlite3'
import { cardCleanupStatus } from '../services/host-disk-cleanup.js'

const router = Router()

router.get('/host-status', (req: Request, res: Response) => {
  if (!isLocalhost(req)) {
    res.status(403).json({ error: 'localhost only' })
    return
  }
  if (!requireInternalSecret(req, res)) return
  try {
    const db = getDb()
    const integrityRows = db.prepare('PRAGMA integrity_check').all() as Array<{ integrity_check: string }>
    const integrity = integrityRows.length === 1 && integrityRows[0].integrity_check === 'ok' ? 'ok' : 'failed'
    const body: Record<string, unknown> = {
      ok: true,
      commit: buildCommit(),
      service_token: serviceTokenConfigured(),
      integrity,
      fk: foreignKeyCounts(db),
      loop_enabled: deliveryLoopEnabled(db),
      dev_ops_enabled: getDevOpsSwitch(DEV_OPS_BOT_SLUG).enabled,
    }
    if (req.query.deploy_id !== undefined) {
      const raw = String(req.query.deploy_id)
      if (!/^[0-9]{1,12}$/.test(raw)) {
        res.status(400).json({ ok: false, error: 'deploy_id must be a number' })
        return
      }
      const id = Number(raw)
      body.deploy = loopDeployFacts(db, id)
      body.dev_deploy = devDeployFacts(db, id)
    }
    res.json(body)
  } catch (err) {
    res.status(500).json({ ok: false, error: `status could not be read: ${(err as Error).message.slice(0, 200)}` })
  }
})

/** What the host deploy watcher checks about one deploy id. Null = not a loop deploy. */
export function loopDeployFacts(db: Database.Database, id: number): { id: number; target_sha: string; state: string; merged_by_loop: boolean } | null {
  const row = db.prepare(
    `SELECT d.deploy_id, d.target_sha, x.status FROM delivery_loop_deploys d JOIN dev_ops_deploys x ON x.id = d.deploy_id
      WHERE d.deploy_id = ? AND x.bot_slug = ?`,
  ).get(id, LOOP_DEPLOY_BOT) as { deploy_id: number; target_sha: string; status: string } | undefined
  if (!row) return null
  const target = String(row.target_sha).toLowerCase()
  const merged = !!db.prepare('SELECT 1 FROM delivery_loop_merges WHERE deploy_id = ? AND lower(merge_sha) = ? LIMIT 1').get(id, target)
  return { id: row.deploy_id, target_sha: target, state: row.status, merged_by_loop: merged }
}

/** What the host deploy watcher checks about one Operation Kit Dev chat deploy id (obj 902740). Null = not a Dev deploy. */
export function devDeployFacts(db: Database.Database, id: number): { id: number; state: string; by_admin: boolean } | null {
  const row = db.prepare(
    `SELECT d.id, d.status, u.role FROM dev_ops_deploys d LEFT JOIN users u ON u.id = d.user_id
      WHERE d.id = ? AND lower(d.bot_slug) = ?`,
  ).get(id, DEV_OPS_BOT_SLUG) as { id: number; status: string; role: string | null } | undefined
  if (!row) return null
  return { id: row.id, state: row.status, by_admin: row.role === 'admin' }
}

router.post('/host-cleanup/cards', (req: Request, res: Response) => {
  if (!isLocalhost(req)) {
    res.status(403).json({ error: 'localhost only' })
    return
  }
  if (!requireInternalSecret(req, res)) return
  const body = (req.body ?? {}) as { ids?: unknown; closed_hours?: unknown }
  if (!Array.isArray(body.ids) || body.ids.length > 5000 || !body.ids.every(n => typeof n === 'number' && Number.isSafeInteger(n) && n > 0)) {
    res.status(400).json({ ok: false, error: 'ids must be an array of at most 5000 positive integers' })
    return
  }
  const hours = typeof body.closed_hours === 'number' && body.closed_hours >= 1 && body.closed_hours <= 24 * 365 ? body.closed_hours : 24
  try {
    res.json({ ok: true, ...cardCleanupStatus(getDb(), body.ids as number[], hours) })
  } catch (err) {
    res.status(500).json({ ok: false, error: `card status could not be read: ${(err as Error).message.slice(0, 200)}` })
  }
})

export default router
