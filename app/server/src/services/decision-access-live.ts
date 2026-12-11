/**
 * The live wiring of `settleAccessWaits` (obj 902654): a decision that waited
 * for access goes through the normal `applyDecision` path, and a card whose own
 * Google request was fixed restarts (or gets a queued follow-up when its worker
 * is mid-turn) the same way a decision answer does. Host code only: the poller
 * backstop, the Google consent callback and the grant / connect routes call it.
 */
import type Database from 'better-sqlite3'
import type { DecisionView, Objective } from '@operationkit/shared'
import { getDb } from '../db/index.js'
import { applyDecision } from './decision-apply.js'
import { liveDecisionApplyDeps } from './decision-live-deps.js'
import { settleAccessWaits, type SettleDeps } from './decision-access.js'
import { systemSender, type MessageSender } from '../lib/message-provenance.js'
import { isLockedStatus, runMachineStatusUpdate } from '../lib/status-lock.js'

const ACTOR = 'access-connected'

function resumeCard(db: Database.Database, objective: Objective, text: string, sender: MessageSender | null): void {
  const deps = liveDecisionApplyDeps(null)
  if (isLockedStatus(objective.status)) return
  const who = sender ?? systemSender('Access connected')
  const sessionId = deps.resolveSessionId(db, objective)
  if (objective.status === 'working' && objective.session_id === sessionId && deps.getSessionState(sessionId) === 'working') {
    deps.recordInJsonl(sessionId, text, who, true)
    deps.enqueue(db, objective.id, sessionId, text, who)
    return
  }
  runMachineStatusUpdate(db, "UPDATE objectives SET status = 'working', session_id = ?, updated_at = datetime('now') WHERE id = ?", sessionId, objective.id)
  deps.recordInJsonl(sessionId, text, who, false)
  const working = db.prepare('SELECT * FROM objectives WHERE id = ?').get(objective.id) as Objective
  deps.broadcast(working)
  deps.defer(() => {
    try {
      deps.noteStart(objective.id, ACTOR)
      deps.sendFollowUp(sessionId, text, working, who)
    } catch (err) {
      console.error(`[decision-access] resume of card ${objective.id} failed:`, (err as Error).message)
    }
  })
}

export function liveSettleDeps(): SettleDeps {
  return {
    applyDecision: (db, decision: DecisionView, sender, userId) =>
      applyDecision(db, decision, { sender: sender ?? systemSender('Access connected'), actor: ACTOR, reopen: false, userId }, liveDecisionApplyDeps(userId)),
    resumeCard,
    log: line => console.log(line),
  }
}

let running = false
let last = 0
export const ACCESS_SETTLE_INTERVAL_MS = 30_000

/** Settle now (after a grant / connect). Never throws. */
export function kickAccessSettle(only?: { objectiveId?: number }): Promise<unknown> {
  return settleAccessWaits(getDb(), liveSettleDeps(), only).catch(err => {
    console.warn('[decision-access] settle failed:', err instanceof Error ? err.message : String(err))
    return []
  })
}

/** Poller backstop: throttled, never overlaps itself. */
export function maybeSettleAccessWaits(nowMs = Date.now()): boolean {
  if (running || nowMs - last < ACCESS_SETTLE_INTERVAL_MS) return false
  last = nowMs
  running = true
  void kickAccessSettle().finally(() => { running = false })
  return true
}
