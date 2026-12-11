/**
 * Agent env access (obj 902603) — the enforce-mode env allow list and the
 * secrets broker switch, over the existing admin routes:
 *   GET    /secrets/env-policy            mode + allow list + denied-env report
 *   POST   /secrets/env-policy/allowlist  { subjectType, subject, key }
 *   DELETE /secrets/env-policy/allowlist  { subjectType, subject, key }
 *   PUT    /secrets/session-broker        { enabled }
 * Names and counts only: nothing here ever carries or shows a secret value.
 */
import { api } from '../../lib/api'
import type { EnvPolicyAllowlistEntry, EnvPolicyResponse, EnvPolicyUsageRow, SessionBrokerStatus } from '@operationkit/shared'

export type AllowSubjectType = 'agent' | 'skill'

export interface AllowInput {
  subjectType: AllowSubjectType
  subject: string
  key: string
}

/** One "asked for but not allowed" row: an agent referenced NAME without an entry. */
export interface EnvSuggestion {
  agent: string
  key: string
  uses: number
  sessions: number
  withheldSessions: number
  lastSeenAt: string
}

export function loadEnvPolicy(): Promise<EnvPolicyResponse> {
  return api.get<EnvPolicyResponse>('/secrets/env-policy?days=30')
}

export function addAllowEntry(input: AllowInput): Promise<{ changed: boolean; allowlist: EnvPolicyAllowlistEntry[] }> {
  return api.post('/secrets/env-policy/allowlist', input)
}

/** The existing DELETE route reads the entry from the JSON body. */
export function removeAllowEntry(input: AllowInput): Promise<{ changed: boolean; allowlist: EnvPolicyAllowlistEntry[] }> {
  return api.del('/secrets/env-policy/allowlist', input)
}

export function setSessionBroker(enabled: boolean): Promise<SessionBrokerStatus> {
  return api.put('/secrets/session-broker', { enabled })
}

/** True when an existing entry already covers this agent + NAME (its own slug or `*`). */
export function isCovered(allowlist: EnvPolicyAllowlistEntry[], agent: string, key: string): boolean {
  return allowlist.some(e => e.key === key && e.subjectType === 'agent' && (e.subject === agent || e.subject === '*'))
}

/** The denied-env telemetry turned into one-click suggestions, most-asked first. */
export function envSuggestions(rows: EnvPolicyUsageRow[] | undefined, allowlist: EnvPolicyAllowlistEntry[]): EnvSuggestion[] {
  if (!Array.isArray(rows)) return []
  return rows
    .filter(r => r && typeof r.agent === 'string' && typeof r.key === 'string' && !isCovered(allowlist, r.agent, r.key))
    .map(r => ({ agent: r.agent, key: r.key, uses: Number(r.uses) || 0, sessions: Number(r.sessions) || 0, withheldSessions: Number(r.withheldSessions) || 0, lastSeenAt: r.lastSeenAt }))
    .sort((a, b) => b.withheldSessions - a.withheldSessions || b.uses - a.uses || a.agent.localeCompare(b.agent) || a.key.localeCompare(b.key))
}
