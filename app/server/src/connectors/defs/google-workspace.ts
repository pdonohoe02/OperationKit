/**
 * Google Workspace connector (Gmail, Calendar, Drive). Wraps the existing
 * per-person OAuth store (services/user-google-connections.ts): same table,
 * same encryption, same callback route (/api/user/google/callback), so
 * accounts connected before Connectors existed show up here unchanged.
 */
import {
  getForUser,
  getOAuthClient,
  buildAuthUrl,
  disconnect,
  GOOGLE_SCOPES,
} from '../../services/user-google-connections.js'
import type { ConnectorStatus, UserGoogleConnectionSummary } from '@operationkit/shared'
import { NOT_CONNECTED, type ConnectorDefinition } from '../types.js'
import { googleAreaCoverage, scopeLabel } from '../../lib/google-tool-catalog.js'

/** Which products a granted scope string actually covers. */
export function grantedProducts(scopes: string): string[] {
  const has = (frag: string) => scopes.split(/\s+/).some(s => s.includes(frag))
  const out: string[] = []
  if (has('/auth/gmail')) out.push('Gmail')
  if (has('/auth/calendar')) out.push('Calendar')
  if (has('/auth/forms')) out.push('Forms')
  if (has('/auth/drive') || has('/auth/documents') || has('/auth/spreadsheets') || has('/auth/presentations')) {
    out.push('Drive')
  }
  return out
}

function toStatus(s: UserGoogleConnectionSummary | null): ConnectorStatus {
  if (!s) return NOT_CONNECTED
  const products = grantedProducts(s.scopes || '')
  // obj 902591: what card agents can do with this grant, from the SAME tool
  // catalogue the session broker enforces, and what still needs a permission.
  const coverage = googleAreaCoverage(s.scopes || '')
  const ready = coverage.filter(c => c.ok).map(c => c.area)
  const missingScopes = [...new Set(coverage.flatMap(c => c.missing))]
  const missingLabels = [...new Set(missingScopes.map(scopeLabel))]
  const details = [
    { label: 'Access to', value: products.length ? products.join(', ') : 'Sign-in only' },
    { label: 'Agents can use', value: ready.length ? ready.join(', ') : 'Nothing yet' },
  ]
  if (missingLabels.length) details.push({ label: 'Needs permission', value: missingLabels.join(', ') })
  if (s.last_error) details.push({ label: 'Last refresh error', value: s.last_error.slice(0, 300) })
  return {
    state: s.last_error ? 'error' : 'connected',
    account: s.google_email,
    details,
    connected_at: s.connected_at,
    checked_at: s.last_refreshed_at,
    error: s.last_error
      ? 'Google stopped accepting this connection. Disconnect, then connect again.'
      : null,
    reconnect: s.last_error
      ? { label: 'Connect Google again', reason: 'Google stopped accepting this connection. Sign in again to fix it.' }
      : missingLabels.length
        ? {
            label: 'Add Google permission',
            reason: `Agents cannot use ${missingLabels.join(', ')} yet: this connection was made before they were added. Approve the extra permission once at Google; nothing else changes.`,
          }
        : null,
  }
}

const googleWorkspace: ConnectorDefinition = {
  id: 'google-workspace',
  name: 'Google Workspace',
  order: 20,
  auth_path: 'oauth_guided',
  setup_guide: 'docs/connectors/guides/google-workspace.md',
  /** Informational only (the real flow goes through user-google-connections.js) — feeds the guided-OAuth wizard (obj 900506). */
  oauth: {
    authorize_url: 'https://accounts.google.com/o/oauth2/v2/auth',
    token_url: 'https://oauth2.googleapis.com/token',
    scopes: [...GOOGLE_SCOPES],
  },
  description:
    'Lets agents read and draft email, manage your calendar and create or edit your Drive files (Docs, Sheets, Slides, Forms), as your Google account.',
  products: [
    { id: 'gmail', name: 'Gmail', description: 'Read, label, draft and send email.' },
    { id: 'calendar', name: 'Calendar', description: 'See and create events.' },
    { id: 'drive', name: 'Drive', description: 'Find, read and create files, including Docs, Sheets and Slides.' },
    { id: 'forms', name: 'Forms', description: 'Create forms and read their responses.' },
  ],
  connect: { kind: 'oauth', button_label: 'Sign in with Google' },

  availability() {
    return getOAuthClient()
      ? { ok: true }
      : {
          ok: false,
          reason:
            'Google sign-in is not set up on this server yet. An admin needs to add GOOGLE_OAUTH_CLIENT_ID and GOOGLE_OAUTH_CLIENT_SECRET in Settings → Secrets.',
        }
  },

  status: ctx => toStatus(getForUser(ctx.userId)),

  async startOAuth(ctx) {
    const client = getOAuthClient()
    if (!client) return { ok: false, error: 'Google sign-in is not set up on this server yet.' }
    return { ok: true, redirectUrl: buildAuthUrl(ctx.userId, client) }
  },

  async disconnect(ctx) {
    // Revokes at Google, then deletes the stored grant even if revoke fails.
    await disconnect(ctx.userId)
  },
}

export default googleWorkspace
