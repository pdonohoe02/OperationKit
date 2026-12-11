/**
 * Production delivery for session-failure-alerts.ts (obj 902840), loaded lazily
 * so the stall watchdog's import graph stays small: the card's owner chat bot
 * gets one card wake; a card with no chat-bot owner gets one AlertBell alert.
 */
import type Database from 'better-sqlite3'
import { enqueueCardWake, resolveCardWakeRoute } from './agent-chat/card-wake-routing.js'
import { insertAlert } from './notifier.js'
import type { FailureAlertDeps, FailureCard, OwnerBotRoute } from './session-failure-alerts.js'

export function ownerBotRoute(card: FailureCard): OwnerBotRoute | null {
  const r = resolveCardWakeRoute({
    id: card.id,
    owner_bot: card.owner_bot ?? null,
    agent_context: card.agent_context ?? null,
    workspace: card.workspace ?? null,
    assigned_user_id: card.assigned_user_id ?? null,
    created_by: card.created_by ?? null,
  })
  return r.ok ? r : null
}

export function ownerBotWake(db: Database.Database): NonNullable<FailureAlertDeps['wake']> {
  return ({ eventId, route, objectiveId, why }) => {
    enqueueCardWake(db, {
      event_id: eventId,
      slug: route.slug,
      objective_id: objectiveId,
      workspace: route.workspace,
      user_id: route.userId,
      source_event_id: null,
      need_kind: 'stalled',
      need_why: why,
    })
  }
}

export const failureAlert: NonNullable<FailureAlertDeps['alert']> = (a) => {
  insertAlert({ severity: 'high', source: 'session-failure', title: a.title, message: a.message, dedup_key: a.dedupKey, url: a.url })
}
