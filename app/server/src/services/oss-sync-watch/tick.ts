/**
 * OSS sync watcher timer (obj 902568). Host only (index.ts; never on a scratch
 * instance). Every 5 minutes it reads the public sync PR's head (one cheap call);
 * the full look (threads, alerts, checks) only runs when watch.ts `checkDue` says
 * so: 15 minutes after each refresh (at once when the private public-tree CodeQL
 * check already reported findings), then every 45 minutes while it stays blocked.
 * Kill switch: settings.oss_sync_watch_enabled = '0'.
 */
import { getDb } from '../../db/index.js'
import { fetchRequiredChecks } from '../ci-green-gate-github.js'
import { resolveMergeGithubAuth } from '../grant-merge-github-auth.js'
import { SELF_DEPLOY_REPO_DIR, selfRepo } from '../auto-deploy.js'
import { watchConfig, watchTick, type TickResult } from './watch.js'

const TICK_MS = 5 * 60_000
let timer: ReturnType<typeof setInterval> | null = null
let busy = false
let lastIdle = ''

export async function ossSyncWatchOnce(): Promise<TickResult | null> {
  if (busy) return null
  busy = true
  try {
    const db = getDb()
    let privateRepo = ''
    try { privateRepo = selfRepo() } catch { privateRepo = '' }
    const cfg = watchConfig(db, { privateRepo, repoDir: SELF_DEPLOY_REPO_DIR })
    if (!cfg.ok) {
      if (cfg.reason !== lastIdle) console.log(`[oss-sync-watch] idle: ${cfg.reason}`)
      lastIdle = cfg.reason
      return { ran: false, reason: cfg.reason }
    }
    lastIdle = ''
    const auth = resolveMergeGithubAuth({ workspace: cfg.config.workspace })
    if (!auth) {
      console.warn('[oss-sync-watch] no GitHub credential on the server (server login or workspace GitHub integration); skipping this look')
      return { ran: false, reason: 'no GitHub credential' }
    }
    const result = await watchTick({
      db, config: cfg.config, exec: auth.exec,
      requiredChecks: async (repo) => (await fetchRequiredChecks(repo, 'main', auth.exec)).contexts,
      fileCard: undefined,
    })
    if (result.ran) {
      try {
        const { broadcast } = await import('../../ws/index.js')
        const id = result.result.card?.filed ? result.result.card.objectiveId : null
        const obj = id ? db.prepare('SELECT * FROM objectives WHERE id = ?').get(id) : null
        if (obj) broadcast({ type: 'objective_updated', payload: obj } as Parameters<typeof broadcast>[0])
      } catch { /* the board picks the card up on its next read */ }
    }
    return result
  } catch (err) {
    console.warn('[oss-sync-watch] tick failed:', (err as Error).message.split('\n')[0])
    return null
  } finally {
    busy = false
  }
}

export function startOssSyncWatch(): void {
  if (timer) return
  setTimeout(() => { void ossSyncWatchOnce() }, 60_000).unref?.()
  timer = setInterval(() => { void ossSyncWatchOnce() }, TICK_MS)
  timer.unref?.()
}

export function stopOssSyncWatch(): void {
  if (timer) clearInterval(timer)
  timer = null
}
