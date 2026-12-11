/**
 * "In flight" for a scheduled task (obj 902559): the routine's cards that are
 * really running. A paused task counts only a card whose session is live
 * (`working`); review, done and cancelled cards never count. One rule, shared by
 * GET /api/admin/routines and GET /api/admin/automations.
 */
import type Database from 'better-sqlite3'
import { IN_FLIGHT_CARD_STATUSES, LIVE_SESSION_CARD_STATUSES } from '../../../../shared/automations.js'

const list = (xs: readonly string[]) => xs.map(x => `'${x}'`).join(', ')
const ACTIVE_SQL = `SELECT COUNT(*) AS n FROM objectives WHERE routine_id = ? AND status IN (${list(IN_FLIGHT_CARD_STATUSES)})`
const PAUSED_SQL = `SELECT COUNT(*) AS n FROM objectives WHERE routine_id = ? AND status IN (${list(LIVE_SESSION_CARD_STATUSES)})`

export function routineInFlight(db: Database.Database, routineId: number, enabled: boolean): number {
  return (db.prepare(enabled ? ACTIVE_SQL : PAUSED_SQL).get(routineId) as { n: number }).n
}
