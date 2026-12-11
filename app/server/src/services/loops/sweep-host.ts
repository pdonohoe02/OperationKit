/**
 * Host wiring for the loop sweep (obj 902224, docs/design/LOOPS.md §8.6).
 *
 * `startLoopSweep()` is called once from index.ts in the host-only block, so a
 * scratch copy never runs it. Every 5 minutes it runs `runLoopSweep`, which
 * returns at once while `settings.loops_enabled` is not '1'. Kept apart from
 * sweep.ts so the sweep's own import graph stays small for its tests: the real
 * wake outbox, notifier, High Agency bot list and decision queue live here.
 */
import { getDb } from '../../db/index.js'
import { enqueueLoopWake } from '../agent-chat/loop-wakes.js'
import { autoResolve, notify } from '../notifier.js'
import { loadSupervisedBots } from '../high-agency-supervisor.js'
import { clearStaleDecisionsForLoop } from '../decision-queue.js'
import { loopUrl } from './feed.js'
import { loopsEnabled } from './core.js'
import { hostUnstickDeps } from './unstick-host.js'
import { LOOP_SWEEP_INTERVAL_MS, runLoopSweep, type LoopSweepDeps } from './sweep.js'
import { listAgents } from '../agent-chat/engine.js'
import { resyncHighAgencyRoutines } from '../agent-chat/high-agency.js'

export const hostLoopSweepDeps: LoopSweepDeps = {
  wake: (db, w) => !!enqueueLoopWake(db, { loopId: w.loopId, kind: w.kind, why: w.why, sourceId: w.sourceId }),
  unstick: hostUnstickDeps(),
  notify: (args) => { void notify(args) },
  resolveAlert: (key) => autoResolve(key),
  awakeHighAgencyBots: (db) => new Set(loadSupervisedBots(db).filter(b => b.awake).map(b => b.slug.toLowerCase())),
  clearLoopDecisions: (db, loopId) => clearStaleDecisionsForLoop(db, loopId).cleared,
  loopUrl,
}

let timer: ReturnType<typeof setInterval> | null = null

/** Settings key: the loops switch the High Agency briefs were last rendered for ('1' / '0'). */
export const HA_BRIEF_LOOPS_STATE = 'loops_high_agency_brief_state'

/**
 * A High Agency wake's brief is a snapshot in its routine, rendered at boot or
 * on a panel save. When `loops_enabled` flips (an owner turns loops on without
 * a restart), re-render every wake brief once so step 2 / step 4 match
 * (design §8.5). Touches the routine brief and schedule only; a paused routine
 * stays paused (`resyncHighAgencyRoutines`).
 */
export function refreshHighAgencyBriefsOnLoopsSwitch(): boolean {
  const db = getDb()
  const now = loopsEnabled(db) ? '1' : '0'
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(HA_BRIEF_LOOPS_STATE) as { value: string } | undefined
  if (row?.value === now) return false
  if (row) {
    const r = resyncHighAgencyRoutines(listAgents().agents)
    console.log(`[loop-sweep] loops switched ${now === '1' ? 'on' : 'off'}: re-rendered ${r.synced} High Agency wake brief(s)`)
  }
  // No row yet: the boot resync just rendered every brief for the current switch.
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(HA_BRIEF_LOOPS_STATE, now)
  return true
}

export function runHostLoopSweep(): void {
  try {
    refreshHighAgencyBriefsOnLoopsSwitch()
  } catch (err) {
    console.warn('[loop-sweep] High Agency brief refresh failed:', err instanceof Error ? err.message : err)
  }
  try {
    const r = runLoopSweep(getDb(), hostLoopSweepDeps)
    if (r.ran && (r.mirrored || r.stuck.length || r.unstuck.length || r.woken.length || r.needs_person.length || r.nudged.length || r.decisions_withdrawn || r.notified)) {
      console.log(
        `[loop-sweep] mirrored ${r.mirrored} card move(s); stuck ${r.stuck.map(i => `L-${i}`).join(',') || '-'}; ` +
        `unstuck ${r.unstuck.map(i => `L-${i}`).join(',') || '-'}; woken to unstick ${r.woken.map(i => `L-${i}`).join(',') || '-'}; ` +
        `needs a person ${r.needs_person.map(i => `L-${i}`).join(',') || '-'}; idle nudges ${r.nudged.length}; ` +
        `decisions withdrawn ${r.decisions_withdrawn}; alerts ${r.notified}`,
      )
    }
  } catch (err) {
    console.warn('[loop-sweep] pass failed:', err instanceof Error ? err.message : err)
  }
}

export function startLoopSweep(): void {
  if (timer) return
  // Record the switch the boot resync rendered the briefs for (no resync here).
  try { refreshHighAgencyBriefsOnLoopsSwitch() } catch { /* the first tick retries */ }
  timer = setInterval(runHostLoopSweep, LOOP_SWEEP_INTERVAL_MS)
  timer.unref?.()
}

export function stopLoopSweep(): void {
  if (timer) clearInterval(timer)
  timer = null
}
