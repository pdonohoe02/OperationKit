import { describe, it, expect, beforeAll, beforeEach } from 'vitest'
import os from 'os'
import path from 'path'

process.env.DB_PATH = path.join(os.tmpdir(), `cc-google-access-${process.pid}-${Date.now()}.db`)
process.env.TEST_CRED_ENCRYPTION_KEY = Buffer.alloc(32, 3).toString('base64')

const { initDb, getDb } = await import('../db/index.js')
const google = await import('./user-google-connections.js')
const { recordGoogleAccessRequest, cardGoogleAccessView, getGoogleAccessRequest } = await import('./google-access-requests.js')
const { default: googleDef } = await import('../connectors/defs/google-workspace.js')

const CASEY = 2
const formless = google.GOOGLE_SCOPES.filter(s => !s.includes('/auth/forms')).join(' ')

function connect(scopes: string, lastError: string | null = null) {
  google.upsert(CASEY, {
    googleEmail: 'casey@example.com', googleSub: 's2', refreshToken: '1//casey-refresh-secret',
    accessToken: null, accessTokenExpiresAt: null, scopes, clientId: 'cid',
  })
  if (lastError) getDb().prepare('UPDATE user_google_connections SET last_error = ? WHERE user_id = ?').run(lastError, CASEY)
}

beforeAll(() => initDb())
beforeEach(() => {
  getDb().exec(`DELETE FROM user_google_connections; DELETE FROM users;`)
  try { getDb().exec('DELETE FROM card_google_access_requests') } catch { /* lazy */ }
  getDb().prepare(`INSERT INTO users (id, username, password_hash, role) VALUES (?, 'casey', 'x', 'member')`).run(CASEY)
})

describe('card Google prompt (obj 902591)', () => {
  it('an add-permission prompt shows the missing permission to the owner, and clears itself once granted', () => {
    connect(formless)
    recordGoogleAccessRequest({ objectiveId: 7, ownerUserId: CASEY, kind: 'add_permission', reason: 'scope_missing', missingScopes: ['https://www.googleapis.com/auth/forms.body'], tool: 'forms_read' })
    const v = cardGoogleAccessView(7, CASEY)!
    expect(v).toMatchObject({ kind: 'add_permission', missing: ['Forms'], viewer_is_owner: true, owner_name: 'casey', account: 'casey@example.com' })
    expect(v.text).toContain('Add Google permission')
    expect(cardGoogleAccessView(7, 99)!.viewer_is_owner).toBe(false)
    connect(google.GOOGLE_SCOPES.join(' '))
    expect(cardGoogleAccessView(7, CASEY)).toBeNull()
    expect(getGoogleAccessRequest(7)).toBeNull()
  })

  it('a connect prompt clears once a healthy connection exists; an access prompt stays', () => {
    recordGoogleAccessRequest({ objectiveId: 8, ownerUserId: CASEY, kind: 'connect', reason: 'not_connected' })
    recordGoogleAccessRequest({ objectiveId: 9, ownerUserId: CASEY, kind: 'access', reason: 'delegated_card' })
    expect(cardGoogleAccessView(8, CASEY)!.text).toContain('Connect Google')
    expect(cardGoogleAccessView(9, CASEY)!.text).toContain('work assigned by others')
    connect(google.GOOGLE_SCOPES.join(' '), 'invalid_grant')
    expect(cardGoogleAccessView(8, CASEY)).not.toBeNull() // a broken grant is not "connected"
    connect(google.GOOGLE_SCOPES.join(' '))
    expect(cardGoogleAccessView(8, CASEY)).toBeNull()
    expect(cardGoogleAccessView(9, CASEY)).not.toBeNull()
  })

  it('the view never carries token material', () => {
    connect(formless)
    recordGoogleAccessRequest({ objectiveId: 10, ownerUserId: CASEY, kind: 'add_permission', reason: 'scope_missing', missingScopes: ['https://www.googleapis.com/auth/forms.body'] })
    expect(JSON.stringify(cardGoogleAccessView(10, CASEY))).not.toContain('casey-refresh-secret')
  })
})

describe('Settings → Connectors → Google Workspace status (obj 902591)', () => {
  it('a pre-Forms grant lists what agents can use, what needs permission, and offers "Add Google permission"', () => {
    connect(formless)
    const st = googleDef.status({ userId: CASEY } as never) as ReturnType<typeof googleDef.status> & { details: { label: string; value: string }[] }
    const d = Object.fromEntries((st as any).details.map((x: { label: string; value: string }) => [x.label, x.value]))
    expect(d['Agents can use']).toContain('Docs')
    expect(d['Agents can use']).toContain('Sheets')
    expect(d['Needs permission']).toContain('Forms')
    expect((st as any).reconnect).toMatchObject({ label: 'Add Google permission' })
  })

  it('a full grant has nothing to add; a refresh error shows the error and "Connect Google again"', () => {
    connect(google.GOOGLE_SCOPES.join(' '))
    expect((googleDef.status({ userId: CASEY } as never) as any).reconnect).toBeNull()
    connect(google.GOOGLE_SCOPES.join(' '), 'Token has been expired or revoked.')
    const st = googleDef.status({ userId: CASEY } as never) as any
    expect(st.reconnect.label).toBe('Connect Google again')
    expect(st.details.find((x: { label: string }) => x.label === 'Last refresh error').value).toContain('expired')
  })
})
