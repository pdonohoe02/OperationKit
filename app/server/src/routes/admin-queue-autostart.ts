/**
 * Workflows → Runs → Queue auto-start, /jobs#queue-auto-start (obj 900625; was Settings → Platform until obj 900686). Mounted under /api/admin,
 * so the admin.ts facade already applies requireAuth + requireAdmin (admin role
 * only; agent keys are rejected). No new scope or permission is introduced.
 *
 *   GET /api/admin/queue-autostart                     → per-workspace state + caps + time limits
 *   PUT /api/admin/queue-autostart/:workspace           { enabled: boolean }
 *   PUT /api/admin/queue-autostart/:workspace/time-limit { minutes: number | null }
 *   PUT /api/admin/queue-autostart/:workspace/bot-time-limit-cap { minutes: number | null }
 *   PUT /api/admin/queue-autostart-default/bot-time-limit-cap  { minutes: number | null }
 *
 * Turning a workspace ON stamps its `enabled_at` to now — only cards that enter
 * the queue after that (or that were explicitly start-requested) are started.
 * A workspace listed in CC_QUEUE_AUTOSTART_WORKSPACES is on regardless of the
 * toggle; the response says so (`source`).
 *
 * The job time limit (obj 901375, follow-up to #901371) is `settings` key
 * `job_wallclock_ceiling_ms:<workspace>` — the same key `resolveConfiguredCeiling`
 * already reads for queue auto-start and chat-filed cards. Setting it here is
 * independent of the auto-start toggle above: a workspace can have a time limit
 * with auto-start off, and vice versa. `time_limits` in the GET response covers
 * every known workspace, not just ones with auto-start on.
 *
 * The bot cap (obj 902644) is `settings` key `job_bot_time_limit_cap_ms:<workspace>`:
 * the most a bot may ask for with `time_limit_minutes` when it files a card
 * (`services/bot-time-limit.ts`). Owner decision #405 (option C) adds the
 * install-wide default cap, key `job_bot_time_limit_cap_ms` (no workspace),
 * which every workspace without its own cap uses. Neither cap saved = the
 * workspace's job time limit is the cap; nothing at all = a bot cannot set a
 * limit there. Nothing seeds either cap. `bot_time_limit_caps` in the GET
 * response gives the effective cap per workspace and where it came from;
 * `default_bot_time_limit_cap` the install-wide one. The install-wide route
 * sits under its own prefix so no workspace slug can shadow it.
 */
import { Router } from 'express'
import type { AuthRequest } from '../middleware/auth.js'
import { getDb } from '../db/index.js'
import { listWorkspaces, workspaceExists } from '../services/workspaces.js'
import { parseFiniteCeiling, resolveAutoStartPolicy, resolveConfiguredCeiling } from '../services/job-accounting.js'
import {
  countAutostartedInFlight,
  queueAutostartGraceMinutes,
  queueAutostartMaxConcurrent,
  resolveEnabledWorkspaces,
  setQueueAutostartWorkspace,
} from '../lib/queue-autostart.js'
import { readSetting } from '../lib/settings.js'
import { recordSettingChange } from '../lib/setting-changes.js'
import {
  botTimeLimitCapKey,
  DEFAULT_BOT_TIME_LIMIT_CAP_KEY,
  resolveBotTimeLimitCap,
  resolveDefaultBotTimeLimitCap,
  type BotTimeLimitCap,
} from '../services/bot-time-limit.js'

const router = Router()

const MIN_LIMIT_MINUTES = 1
const MAX_LIMIT_MINUTES = 24 * 60

function timeLimitKey(workspace: string): string {
  return `job_wallclock_ceiling_ms:${workspace}`
}

export interface JobTimeLimit {
  minutes: number | null
  source: 'workspace' | 'global' | 'none'
}

function resolveJobTimeLimit(workspace: string): JobTimeLimit {
  const wsMs = parseFiniteCeiling(readSetting(getDb(), timeLimitKey(workspace)))
  if (wsMs !== null) return { minutes: Math.round(wsMs / 60000), source: 'workspace' }
  const globalMs = parseFiniteCeiling(readSetting(getDb(), 'job_wallclock_ceiling_ms'))
  if (globalMs !== null) return { minutes: Math.round(globalMs / 60000), source: 'global' }
  return { minutes: null, source: 'none' }
}

function view() {
  const db = getDb()
  const max = queueAutostartMaxConcurrent(db)
  const timeLimits: Record<string, JobTimeLimit> = {}
  const botCaps: Record<string, BotTimeLimitCap> = {}
  for (const ws of listWorkspaces()) {
    timeLimits[ws.slug] = resolveJobTimeLimit(ws.slug)
    botCaps[ws.slug] = resolveBotTimeLimitCap(db, ws.slug)
  }
  return {
    workspaces: resolveEnabledWorkspaces(db).map(w => {
      const policy = resolveAutoStartPolicy(db, 'queue_autostart', w.workspace)
      const ceiling = resolveConfiguredCeiling(db, 0, w.workspace)
      return {
        workspace: w.workspace,
        enabled: true,
        source: w.source,
        enabled_at: w.enabledAt,
        ceiling_policy: policy.policy,
        ceiling_policy_source: policy.source,
        // Workspace/global ceiling only (a per-card ceiling can still be set on the card).
        ceiling_configured: ceiling.costUsd !== null || ceiling.wallclockMs !== null,
        ceiling_source: ceiling.source,
      }
    }),
    max_concurrent: max.value,
    max_concurrent_source: max.source,
    in_flight: countAutostartedInFlight(db),
    grace_minutes: queueAutostartGraceMinutes(),
    time_limits: timeLimits,
    bot_time_limit_caps: botCaps,
    default_bot_time_limit_cap: { minutes: resolveDefaultBotTimeLimitCap(db) },
  }
}

router.get('/queue-autostart', (_req: AuthRequest, res) => {
  res.json(view())
})

router.put('/queue-autostart/:workspace', (req: AuthRequest, res) => {
  const workspace = String(req.params.workspace || '')
  const enabled = (req.body as { enabled?: unknown } | undefined)?.enabled
  if (typeof enabled !== 'boolean') {
    res.status(400).json({ error: 'body must be { "enabled": true | false }' })
    return
  }
  if (!workspaceExists(workspace)) {
    res.status(404).json({ error: `Unknown workspace '${workspace}'` })
    return
  }
  const db = getDb()
  setQueueAutostartWorkspace(db, workspace, enabled)
  try {
    db.prepare(
      `INSERT INTO activity_log (project, workspace, event_type, title, detail, metadata)
       VALUES ('command-center', ?, 'decision', 'queue_autostart_toggled', ?, ?)`,
    ).run(
      workspace,
      `Queue auto-start ${enabled ? 'enabled' : 'disabled'} for ${workspace} by ${req.user?.username ?? req.user?.id ?? 'unknown'}`,
      JSON.stringify({ kind: 'queue_autostart_toggled', enabled, actor_user_id: req.user?.id ?? null }),
    )
  } catch { /* the toggle itself already landed */ }
  console.log(`[queue-autostart] ${workspace} ${enabled ? 'ENABLED' : 'disabled'} by user ${req.user?.id ?? '?'}`)
  res.json(view())
})

router.put('/queue-autostart/:workspace/time-limit', (req: AuthRequest, res) => {
  const workspace = String(req.params.workspace || '')
  if (!workspaceExists(workspace)) {
    res.status(404).json({ error: `Unknown workspace '${workspace}'` })
    return
  }
  const raw = (req.body as { minutes?: unknown } | undefined)?.minutes
  const clearing = raw === null || raw === undefined
  if (!clearing && (typeof raw !== 'number' || !Number.isInteger(raw) || raw < MIN_LIMIT_MINUTES || raw > MAX_LIMIT_MINUTES)) {
    res.status(400).json({
      error: `body must be { "minutes": null } to clear, or a whole number of minutes between ${MIN_LIMIT_MINUTES} and ${MAX_LIMIT_MINUTES}`,
    })
    return
  }
  const db = getDb()
  const key = timeLimitKey(workspace)
  if (clearing) {
    db.prepare('DELETE FROM settings WHERE key = ?').run(key)
  } else {
    db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(key, String((raw as number) * 60000))
  }
  try {
    db.prepare(
      `INSERT INTO activity_log (project, workspace, event_type, title, detail, metadata)
       VALUES ('command-center', ?, 'decision', 'job_time_limit_updated', ?, ?)`,
    ).run(
      workspace,
      clearing
        ? `Job time limit cleared for ${workspace} by ${req.user?.username ?? req.user?.id ?? 'unknown'}`
        : `Job time limit set to ${raw} minute(s) for ${workspace} by ${req.user?.username ?? req.user?.id ?? 'unknown'}`,
      JSON.stringify({ kind: 'job_time_limit_updated', minutes: clearing ? null : raw, actor_user_id: req.user?.id ?? null }),
    )
  } catch { /* the write itself already landed */ }
  console.log(`[queue-autostart] job time limit for ${workspace} ${clearing ? 'CLEARED' : `set to ${raw}m`} by user ${req.user?.id ?? '?'}`)
  res.json(view())
})

/**
 * Save or clear one bot cap. `workspace` null = the install-wide default cap
 * (decision #405); a string = that workspace's own cap, which overrides it.
 */
function saveBotCap(req: AuthRequest, res: import('express').Response, workspace: string | null, via: string): void {
  const raw = (req.body as { minutes?: unknown } | undefined)?.minutes
  const clearing = raw === null || raw === undefined
  if (!clearing && (typeof raw !== 'number' || !Number.isInteger(raw) || raw < MIN_LIMIT_MINUTES || raw > MAX_LIMIT_MINUTES)) {
    res.status(400).json({
      error: `body must be { "minutes": null } to clear, or a whole number of minutes between ${MIN_LIMIT_MINUTES} and ${MAX_LIMIT_MINUTES}`,
    })
    return
  }
  const db = getDb()
  const key = workspace ? botTimeLimitCapKey(workspace) : DEFAULT_BOT_TIME_LIMIT_CAP_KEY
  const before = readSetting(db, key) ?? null
  const after = clearing ? null : String((raw as number) * 60000)
  if (clearing) {
    db.prepare('DELETE FROM settings WHERE key = ?').run(key)
  } else {
    db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, after)
  }
  const who = String(req.user?.username ?? req.user?.id ?? 'unknown')
  const where = workspace ?? 'all workspaces (install-wide default)'
  recordSettingChange(db, { key, oldValue: before, newValue: after, workspace, actor: `user:${req.user?.id ?? 'unknown'}`, actorUserId: req.user?.id ?? null, via })
  // activity_log rows need a workspace; the install-wide cap is audited by setting_changes above.
  if (workspace) try {
    db.prepare(
      `INSERT INTO activity_log (project, workspace, event_type, title, detail, metadata)
       VALUES ('command-center', ?, 'decision', 'bot_time_limit_cap_updated', ?, ?)`,
    ).run(
      workspace,
      clearing
        ? `Longest time limit a bot may set cleared for ${where} by ${who}`
        : `Longest time limit a bot may set is now ${raw} minute(s) for ${where} by ${who}`,
      JSON.stringify({ kind: 'bot_time_limit_cap_updated', minutes: clearing ? null : raw, actor_user_id: req.user?.id ?? null }),
    )
  } catch { /* the write itself already landed */ }
  console.log(`[queue-autostart] bot time limit cap for ${where} ${clearing ? 'CLEARED' : `set to ${raw}m`} by user ${req.user?.id ?? '?'}`)
  res.json(view())
}

router.put('/queue-autostart/:workspace/bot-time-limit-cap', (req: AuthRequest, res) => {
  const workspace = String(req.params.workspace || '')
  if (!workspaceExists(workspace)) {
    res.status(404).json({ error: `Unknown workspace '${workspace}'` })
    return
  }
  saveBotCap(req, res, workspace, 'PUT /api/admin/queue-autostart/:workspace/bot-time-limit-cap')
})

router.put('/queue-autostart-default/bot-time-limit-cap', (req: AuthRequest, res) => {
  saveBotCap(req, res, null, 'PUT /api/admin/queue-autostart-default/bot-time-limit-cap')
})

export default router
