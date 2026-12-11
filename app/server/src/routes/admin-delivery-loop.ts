/**
 * Delivery loop admin switch (obj 902598). Mounted under /api/admin, so the
 * admin.ts facade already applies requireAuth + requireAdmin (admin role
 * only; agent keys are refused there).
 *
 *   GET /api/admin/delivery-loop
 *     → { enabled, workspaces, excluded_prs, fk_known, repo, review_model,
 *         built_in_exclusions, recent: { deploys, audit },
 *         status: the loop's latest decision per card (obj 902616),
 *         last_tick: { at, enabled, cards, github } (obj 902620; names and
 *         reasons only, never a token), github_connect: { path, needs },
 *         host_watcher: the host deploy watcher's heartbeat (obj 902638) }
 *   PUT /api/admin/delivery-loop { enabled?, workspaces?, excluded_prs?, fk_known? }
 *     Every key that moves is a `setting_changes` row AND a
 *     `delivery_loop_audit` row. Nothing else is changed: no grant, no other
 *     switch, no deploy.
 *
 * Off by default. Turning it on starts nothing by itself; the next 60 s sweep
 * looks at cards.
 */
import { Router, type Response } from 'express'
import type { AuthRequest } from '../middleware/auth.js'
import { getDb } from '../db/index.js'
import {
  applyDeliveryLoopChange,
  DELIVERY_LOOP_EXCLUDED_SEED,
  readDeliveryLoopSettings,
  validateChange,
  type DeliveryLoopChange,
} from '../services/delivery-loop/settings.js'
import { readLoopStatus, readLoopTick } from '../services/delivery-loop/sweep.js'
import { LOOP_GITHUB_CONNECT_PATH, LOOP_GITHUB_NEEDS } from '../services/delivery-loop/github-auth.js'
import { readWatcherHeartbeat } from '../services/delivery-loop/host-watcher.js'
import { devOpsHostConfig } from '../services/dev-ops/host-exec.js'

const router = Router()

function payload() {
  const db = getDb()
  const s = readDeliveryLoopSettings(db)
  const deploys = db.prepare(
    `SELECT x.id, x.status, x.step, x.from_sha, x.to_sha, x.created_at, x.finished_at, d.target_sha, d.prs_json
       FROM delivery_loop_deploys d JOIN dev_ops_deploys x ON x.id = d.deploy_id ORDER BY d.deploy_id DESC LIMIT 5`,
  ).all() as Array<Record<string, unknown>>
  const audit = db.prepare('SELECT id, action, outcome, code, actor, objective_id, repo, pr_number, head_sha, detail, created_at FROM delivery_loop_audit ORDER BY id DESC LIMIT 20').all()
  return {
    enabled: s.enabled,
    workspaces: s.workspaces,
    excluded_prs: s.excludedRaw,
    fk_known: s.fkKnown,
    repo: s.repo,
    review_model: s.reviewModel,
    built_in_exclusions: DELIVERY_LOOP_EXCLUDED_SEED.map(r => `${r.repo ?? ''}#${r.number}`),
    recent: { deploys: deploys.map(d => ({ ...d, prs: safeJson(d.prs_json) })), audit },
    status: readLoopStatus(db),
    // obj 902620: the last sweep and the GitHub access it resolved (a source
    // name or a reason; never a token), plus where to connect GitHub.
    last_tick: readLoopTick(),
    github_connect: { path: LOOP_GITHUB_CONNECT_PATH, needs: LOOP_GITHUB_NEEDS },
    // obj 902638: the host deploy watcher's heartbeat (codes, shas and times only).
    host_watcher: readWatcherHeartbeat(hostDataDir()),
  }
}

function hostDataDir(): string {
  const hc = devOpsHostConfig()
  return hc.ok ? hc.config.dataDir : (process.env.CC_DEV_OPS_DATA_DIR || '/app/data')
}

function safeJson(v: unknown): unknown {
  try { return JSON.parse(String(v ?? '[]')) } catch { return [] }
}

router.get('/delivery-loop', (_req: AuthRequest, res: Response) => {
  res.json(payload())
})

router.put('/delivery-loop', (req: AuthRequest, res: Response) => {
  const body = (req.body ?? {}) as DeliveryLoopChange
  const change: DeliveryLoopChange = {}
  if ('enabled' in body) change.enabled = body.enabled
  if ('workspaces' in body) change.workspaces = body.workspaces
  if ('excluded_prs' in body) change.excluded_prs = body.excluded_prs
  if ('fk_known' in body) change.fk_known = body.fk_known
  if (!Object.keys(change).length) {
    res.status(400).json({ error: 'nothing to change: send enabled, workspaces, excluded_prs or fk_known' })
    return
  }
  const err = validateChange(change)
  if (err) {
    res.status(400).json({ error: err })
    return
  }
  const changed = applyDeliveryLoopChange(getDb(), change, { userId: req.user!.id, username: req.user!.username })
  res.json({ ...payload(), changed })
})

export default router
