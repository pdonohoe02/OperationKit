import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest'
import { clearSecretAuditLogForTests } from '../__fixtures__/secret-audit-log.js'
import os from 'os'
import path from 'path'
import type { Objective } from '@operationkit/shared'

// obj 900452: `verified_sender_stamps` now defaults ON (which also strips the
// signing key and adds CC_STRIP_SIGNING_SECRETS). This file pins the legacy
// flags-OFF spawn env, so it turns stamps off explicitly; the default-ON spawn
// env is asserted in lib/session-trust.test.ts.
process.env.CC_VERIFIED_SENDER_STAMPS = '0'

// obj-2353 / W3 — native scoped-secrets injection into buildSpawnEnv.
//
// THE load-bearing guarantee (same contract as session-spawn-env.test.ts): with
// USE_SCOPED_SECRETS OFF (the committed default), the new flag-gated block does
// NOT run — buildSpawnEnv adds ZERO keys and the env is byte-for-byte identical to
// today. The flag-ON path then proves the scoped store's resolved set is merged.
//
// Key + isolated DB must be set BEFORE importing modules that read them at first
// use (mirrors secrets-store.test.ts / user-github-tokens.test.ts).
process.env.SECRETS_MASTER_KEY = Buffer.alloc(32, 11).toString('base64')
const TMP_DB = path.join(os.tmpdir(), `cc-w3-secrets-test-${process.pid}-${Date.now()}.db`)
process.env.DB_PATH = TMP_DB

// obj 900204: `session_kb_access` defaults ON and adds CC_SESSION_TOKEN /
// CC_OBJECTIVE_ID / CC_STRIP_SIGNING_SECRETS to every spawn env. These cases are
// about the obj-718944 flags and the legacy base block, so pin it OFF; the
// default-ON behaviour is covered in lib/session-trust.test.ts and by the
// dedicated describe in session-spawn-env.test.ts.
process.env.CC_SESSION_KB_ACCESS = '0'

const { initDb, getDb } = await import('../db/index.js')
const store = await import('./secrets-store.js')

function fakeObjective(over: Partial<Objective> = {}): Objective {
  return { id: 42, workspace: 'example', project: 'example-platform', created_by: 7, ...over } as Objective
}

function seedUser(id: number, username: string): void {
  getDb()
    .prepare(`INSERT OR IGNORE INTO users (id, username, password_hash, role) VALUES (?, ?, 'x', 'member')`)
    .run(id, username)
}

beforeAll(() => {
  initDb()
})

beforeEach(() => {
  clearSecretAuditLogForTests(getDb())
  getDb().exec('DELETE FROM secret_versions; DELETE FROM secrets; DELETE FROM users;')
  seedUser(1, 'admin')
  seedUser(7, 'eva')
})

describe('buildSpawnEnv — USE_SCOPED_SECRETS OFF: zero new keys', () => {
  it('adds NO native-store keys even when secrets exist in the store', async () => {
    store.setSecret({ scope: { scopeType: 'global' }, key: 'OPENAI_API_KEY', value: 'sk-global', actorUserId: 1 })
    store.setSecret({ scope: { scopeType: 'workspace', workspace: 'example' }, key: 'WS_ONLY', value: 'w', actorUserId: 1 })

    process.env.USE_SCOPED_SECRETS = '0'
    vi.resetModules()
    const freshDb = await import('../db/index.js')
    freshDb.initDb()
    const sm = await import('./session-manager.js')
    const env = sm.buildSpawnEnv({ objective: fakeObjective(), homeDir: '/home/ccuser-a', sessionKind: 'worker' })

    // The 8-key base contract PLUS the obj-701130 git-author fallback (4 keys,
    // same list locked by session-spawn-env.test.ts). USE_SCOPED_SECRETS OFF still
    // adds zero *secret-store* keys — the fallback is unrelated to the flag.
    expect(Object.keys(env)).toEqual([
      'HOME', 'USER', 'TERM', 'PATH', 'GIT_SSH_COMMAND', 'GH_CONFIG_DIR',
      'SUPABASE_ACCESS_TOKEN',
      'GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL',
      'GIT_IDENTITY', 'GIT_IDENTITY_HELP',
      // obj-706070: the per-user Google resolver ALWAYS appends this marker so a
      // session can distinguish "acting user's Google account" from "none". With
      // no connection seeded it is the only Google key ('absent'); the token keys
      // appear only on the connected branch (session-google-credential.test.ts).
      'GOOGLE_WORKSPACE_CONNECTION',
      'GOOGLE_WORKSPACE_ABSENT_REASON', // obj 902591
      'WORKSPACE_MCP_CREDENTIALS_DIR',
      'CC_ACTING_USER_ID',
    ])
    expect(env.OPENAI_API_KEY).toBeUndefined()
    expect(env.WS_ONLY).toBeUndefined()
  })
})

describe('buildSpawnEnv — USE_SCOPED_SECRETS ON: scoped set merged', () => {
  // The flag is read at module import from process.env. Re-import a fresh module
  // graph with the flag ON to exercise the dormant cutover branch (same technique
  // session-spawn-env.test.ts uses for USE_SCOPED_DOPPLER_TOKENS).
  let savedFlag: string | undefined
  beforeEach(() => {
    savedFlag = process.env.USE_SCOPED_SECRETS
    process.env.USE_SCOPED_SECRETS = '1'
  })
  afterEach(() => {
    if (savedFlag === undefined) delete process.env.USE_SCOPED_SECRETS
    else process.env.USE_SCOPED_SECRETS = savedFlag
    vi.resetModules()
  })

  it('merges the resolved (global+workspace+user) secret set into the spawn env', async () => {
    store.setSecret({ scope: { scopeType: 'global' }, key: 'OPENAI_API_KEY', value: 'sk-global', actorUserId: 1 })
    store.setSecret({ scope: { scopeType: 'workspace', workspace: 'example' }, key: 'WS_KEY', value: 'ws-example', actorUserId: 1 })
    store.setSecret({ scope: { scopeType: 'user', userId: 7 }, key: 'USER_KEY', value: 'user-7', actorUserId: 1 })
    // workspace_user overrides a same-named global for this (workspace,user).
    store.setSecret({ scope: { scopeType: 'global' }, key: 'OVERRIDE', value: 'global-val', actorUserId: 1 })
    store.setSecret({ scope: { scopeType: 'workspace_user', workspace: 'example', userId: 7 }, key: 'OVERRIDE', value: 'wsuser-val', actorUserId: 1 })

    vi.resetModules()
    // The fresh module graph has its own uninitialized db handle pointing at the
    // SAME DB_PATH file; re-init it so resolveSecrets sees the rows seeded above.
    const freshDb = await import('../db/index.js')
    freshDb.initDb()
    const sm = await import('./session-manager.js')
    const env = sm.buildSpawnEnv({ objective: fakeObjective(), homeDir: '/home/ccuser-a', sessionKind: 'worker' })

    expect(env.OPENAI_API_KEY).toBe('sk-global')
    expect(env.WS_KEY).toBe('ws-example')
    expect(env.USER_KEY).toBe('user-7')
    expect(env.OVERRIDE).toBe('wsuser-val') // most-specific-wins
    // Base keys are still present (scoped set is additive over the base).
    expect(env.HOME).toBe('/home/ccuser-a')
    expect(env.USER).toBe('ccuser')
  })

  // obj-716719 used to pin that the user's grant client won over the store's
  // global client as ONE unit. obj 901743 (public issue #136): neither reaches
  // the session any more — the grant (refresh token + its issuing client) stays
  // on the host and is applied by the broker. What is left of that contract: the
  // connected user's IDENTITY still wins, and NO Google client or token value,
  // from the store or from the grant, is in the env.
  it('a global GOOGLE_OAUTH_CLIENT_* secret never reaches the env; the per-user connection is brokered (obj-716719, obj 901743)', async () => {
    process.env.TEST_CRED_ENCRYPTION_KEY = Buffer.alloc(32, 5).toString('base64')
    process.env.GMAIL_CLIENT_ID = 'legacy-client.apps.googleusercontent.com'
    process.env.GMAIL_CLIENT_SECRET = 'legacy-secret'
    store.setSecret({ scope: { scopeType: 'global' }, key: 'GOOGLE_OAUTH_CLIENT_ID', value: 'primary-client', actorUserId: 1 })
    store.setSecret({ scope: { scopeType: 'global' }, key: 'GOOGLE_OAUTH_CLIENT_SECRET', value: 'primary-secret', actorUserId: 1 })

    vi.resetModules()
    const freshDb = await import('../db/index.js')
    freshDb.initDb()
    const google = await import('./user-google-connections.js')
    google.upsert(7, {
      googleEmail: 'eva@example.com', googleSub: null, refreshToken: 'rt-legacy',
      scopes: 'openid', clientId: 'legacy-client.apps.googleusercontent.com',
    })
    const sm = await import('./session-manager.js')
    const env = sm.buildSpawnEnv({ objective: fakeObjective(), homeDir: '/home/ccuser-a', sessionKind: 'worker' })

    expect(env.GOOGLE_WORKSPACE_CONNECTION).toBe('user')
    expect(env.USER_GOOGLE_EMAIL).toBe('eva@example.com')
    expect(env.CC_GOOGLE_BROKER).toBe('1')
    expect(env.GOOGLE_REFRESH_TOKEN).toBeUndefined()
    expect(env.GOOGLE_OAUTH_CLIENT_ID).toBeUndefined()
    expect(env.GOOGLE_OAUTH_CLIENT_SECRET).toBeUndefined()
    const blob = JSON.stringify(env)
    for (const v of ['rt-legacy', 'legacy-secret', 'primary-client', 'primary-secret']) expect(blob).not.toContain(v)
    freshDb.getDb().exec('DELETE FROM user_google_connections')
  })

  // obj 901743: a Settings → Secrets GH_TOKEN / GITHUB_TOKEN is still honoured as
  // an override, but by the broker per request — the value never reaches the env.
  it('a store GH_TOKEN / GITHUB_TOKEN turns the GitHub broker on and is stripped from the env (obj 901743)', async () => {
    store.setSecret({ scope: { scopeType: 'global' }, key: 'GH_TOKEN', value: 'ghp_storeOverrideValue_0001', actorUserId: 1 })
    store.setSecret({ scope: { scopeType: 'workspace', workspace: 'example' }, key: 'GITHUB_TOKEN', value: 'ghp_storeOverrideValue_0002', actorUserId: 1 })

    vi.resetModules()
    const freshDb = await import('../db/index.js')
    freshDb.initDb()
    const sm = await import('./session-manager.js')
    const env = sm.buildSpawnEnv({ objective: fakeObjective(), homeDir: '/home/ccuser-a', sessionKind: 'worker' })

    expect(env.CC_GITHUB_BROKER).toBe('1')
    expect(env.CC_SESSION_TOKEN).toBeTruthy()
    expect(env.GH_TOKEN).toBeUndefined()
    expect(env.GITHUB_TOKEN).toBeUndefined()
    expect(JSON.stringify(env)).not.toContain('ghp_storeOverrideValue_')
  })

  it('writes one inject audit row per resolved key', async () => {
    store.setSecret({ scope: { scopeType: 'global' }, key: 'A_KEY', value: 'a', actorUserId: 1 })
    store.setSecret({ scope: { scopeType: 'global' }, key: 'B_KEY', value: 'b', actorUserId: 1 })

    vi.resetModules()
    // The fresh module graph has its own uninitialized db handle pointing at the
    // SAME DB_PATH file; re-init it so resolveSecrets sees the rows seeded above.
    const freshDb = await import('../db/index.js')
    freshDb.initDb()
    const sm = await import('./session-manager.js')
    const freshStore = await import('./secrets-store.js')
    sm.buildSpawnEnv({ objective: fakeObjective(), homeDir: '/home/ccuser-a', sessionKind: 'worker' })

    const injects = freshStore.recentAccessLog(50).filter(r => r.action === 'inject')
    const keys = injects.map(r => r.key).sort()
    expect(keys).toEqual(['A_KEY', 'B_KEY'])
  })

  // THE cross-organization criterion: a `user`-scoped secret belongs to the
  // PERSON, so it must follow them into every organization they spawn in, while
  // `workspace`-scoped secrets stay pinned to their own organization. Both halves
  // are asserted together — a "carries everywhere" pass that also leaked the org
  // secrets would be a leak-everything bug, not real scoping.
  it('a user-scoped secret follows the user across organizations while workspace secrets stay pinned', async () => {
    store.setSecret({ scope: { scopeType: 'user', userId: 7 }, key: 'PERSONAL_TOKEN', value: 'tok-eva-personal', actorUserId: 7 })
    store.setSecret({ scope: { scopeType: 'workspace', workspace: 'example' }, key: 'EXAMPLE_ONLY', value: 'example-val', actorUserId: 1 })
    store.setSecret({ scope: { scopeType: 'workspace', workspace: 'example2' }, key: 'EXAMPLE2_ONLY', value: 'example2-val', actorUserId: 1 })

    vi.resetModules()
    // The fresh module graph has its own uninitialized db handle pointing at the
    // SAME DB_PATH file; re-init it so resolveSecrets sees the rows seeded above.
    const freshDb = await import('../db/index.js')
    freshDb.initDb()
    const sm = await import('./session-manager.js')

    const exampleEnv = sm.buildSpawnEnv({
      objective: fakeObjective({ id: 1, workspace: 'example', created_by: 7 }),
      homeDir: '/home/ccuser-a',
      sessionKind: 'worker',
    })
    const example2Env = sm.buildSpawnEnv({
      objective: fakeObjective({ id: 2, workspace: 'example2', created_by: 7 }),
      homeDir: '/home/ccuser-a',
      sessionKind: 'worker',
    })

    // The user's own secret crosses organizations, identically.
    expect(exampleEnv.PERSONAL_TOKEN).toBe('tok-eva-personal')
    expect(example2Env.PERSONAL_TOKEN).toBe('tok-eva-personal')
    expect(example2Env.PERSONAL_TOKEN).toBe(exampleEnv.PERSONAL_TOKEN)

    // Organization secrets do NOT cross over.
    expect(exampleEnv.EXAMPLE_ONLY).toBe('example-val')
    expect(exampleEnv.EXAMPLE2_ONLY).toBeUndefined()
    expect(example2Env.EXAMPLE2_ONLY).toBe('example2-val')
    expect(example2Env.EXAMPLE_ONLY).toBeUndefined()

    // A DIFFERENT user in the same organization gets the org secret but never
    // user 7's personal one.
    const otherUserEnv = sm.buildSpawnEnv({
      objective: fakeObjective({ id: 3, workspace: 'example', created_by: 1 }),
      homeDir: '/home/ccuser-a',
      sessionKind: 'worker',
    })
    expect(otherUserEnv.EXAMPLE_ONLY).toBe('example-val')
    expect(otherUserEnv.PERSONAL_TOKEN).toBeUndefined()
  })

  it('an empty store adds no scoped keys even with the flag ON (env = 8-key base + git-author fallback)', async () => {
    vi.resetModules()
    // The fresh module graph has its own uninitialized db handle pointing at the
    // SAME DB_PATH file; re-init it so resolveSecrets sees the rows seeded above.
    const freshDb = await import('../db/index.js')
    freshDb.initDb()
    const sm = await import('./session-manager.js')
    const env = sm.buildSpawnEnv({ objective: fakeObjective(), homeDir: '/home/ccuser-a', sessionKind: 'worker' })
    // No secret-store keys added; the trailing git-identity keys are the obj-701130 fallback
    // (injected before the scoped-secrets block, independent of USE_SCOPED_SECRETS).
    expect(Object.keys(env)).toEqual([
      'HOME', 'USER', 'TERM', 'PATH', 'GIT_SSH_COMMAND', 'GH_CONFIG_DIR',
      'SUPABASE_ACCESS_TOKEN',
      'GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL',
      'GIT_IDENTITY', 'GIT_IDENTITY_HELP',
      // obj-706070: the per-user Google resolver ALWAYS appends this marker so a
      // session can distinguish "acting user's Google account" from "none". With
      // no connection seeded it is the only Google key ('absent'); the token keys
      // appear only on the connected branch (session-google-credential.test.ts).
      'GOOGLE_WORKSPACE_CONNECTION',
      'GOOGLE_WORKSPACE_ABSENT_REASON', // obj 902591
      'WORKSPACE_MCP_CREDENTIALS_DIR',
      'CC_ACTING_USER_ID',
    ])
  })
})

// obj 901974 (audit C12 / C13): the AI reviewer's env holds no service secret and
// no store connection string. Values below are FAKES made up for this test.
describe('buildSpawnEnv — reviewer gets no service secret or connection string (obj 901974)', () => {
  let savedFlag: string | undefined
  let savedSupabase: string | undefined
  beforeEach(() => {
    savedFlag = process.env.USE_SCOPED_SECRETS
    savedSupabase = process.env.SUPABASE_ACCESS_TOKEN
    process.env.USE_SCOPED_SECRETS = '1'
    process.env.SUPABASE_ACCESS_TOKEN = 'fake-org-supabase-901974'
  })
  afterEach(() => {
    if (savedFlag === undefined) delete process.env.USE_SCOPED_SECRETS
    else process.env.USE_SCOPED_SECRETS = savedFlag
    if (savedSupabase === undefined) delete process.env.SUPABASE_ACCESS_TOKEN
    else process.env.SUPABASE_ACCESS_TOKEN = savedSupabase
    vi.resetModules()
  })

  const SEEDED: Array<[scope: 'global' | 'workspace' | 'user', key: string, value: string]> = [
    ['workspace', 'DATABASE_URL', 'postgres://fake-db-901974.example.invalid:5432/app'],
    ['workspace', 'CALCOM_DATABASE_URL', 'postgres://fake-calcom-901974.example.invalid/cal'],
    ['global', 'REDIS_URL', 'redis://fake-redis-901974.example.invalid:6379'],
    ['workspace', 'EB_KEY_ACME', 'fake-eb-workspace-key-901974'],
    ['workspace', 'ACME_EB_WORKSPACE_KEY', 'fake-acme-ws-key-901974'],
    ['workspace', 'INBOXES_SUPABASE_SERVICE_ROLE_KEY', 'fake-service-role-901974'],
    ['global', 'OPENAI_API_KEY', 'fake-openai-901974'],
    ['user', 'GHL_API', 'fake-ghl-api-901974'],
    ['workspace', 'BOOKING_DOMAIN', 'fake-booking-domain-901974.example.invalid'],
  ]

  async function seededModules() {
    for (const [scopeType, key, value] of SEEDED) {
      const scope = scopeType === 'global' ? { scopeType } : scopeType === 'workspace' ? { scopeType, workspace: 'example' } : { scopeType, userId: 7 }
      store.setSecret({ scope: scope as never, key, value, actorUserId: 1 })
    }
    vi.resetModules()
    const freshDb = await import('../db/index.js')
    freshDb.initDb()
    return {
      sm: await import('./session-manager.js'),
      jail: await import('./session-jail.js'),
    }
  }

  it('the reviewer env carries none of the store keys, by name or by value; a worker still gets them', async () => {
    const { sm } = await seededModules()
    const reviewer = sm.buildSpawnEnv({ objective: fakeObjective(), homeDir: '/home/ccuser-a', sessionKind: 'reviewer' })
    for (const [, key, value] of SEEDED) {
      expect(reviewer[key], key).toBeUndefined()
      expect(JSON.stringify(reviewer)).not.toContain(value)
    }
    expect(reviewer.SUPABASE_ACCESS_TOKEN).toBe('')
    expect(JSON.stringify(reviewer)).not.toContain('fake-org-supabase-901974')
    // What it still runs on is untouched.
    expect(reviewer.HOME).toBe('/home/ccuser-a')
    expect(reviewer.GIT_IDENTITY).toBeDefined()
    expect(reviewer.GOOGLE_WORKSPACE_CONNECTION).toBe('absent')

    // Unchanged for a worker: the store set is merged as before.
    const worker = sm.buildSpawnEnv({ objective: fakeObjective(), homeDir: '/home/ccuser-a', sessionKind: 'worker' })
    expect(worker.DATABASE_URL).toBe(SEEDED[0][2])
    expect(worker.EB_KEY_ACME).toBe('fake-eb-workspace-key-901974')
    expect(worker.SUPABASE_ACCESS_TOKEN).toBe('fake-org-supabase-901974')
  })

  it('the jail --env-file a reviewer would receive holds none of them either', async () => {
    const { sm, jail } = await seededModules()
    const file = jail.renderEnvFile(sm.buildSpawnEnv({ objective: fakeObjective(), homeDir: '/home/jailuser', sessionKind: 'reviewer' }))
    for (const [, key, value] of SEEDED) {
      expect(file).not.toMatch(new RegExp(`^${key}=`, 'm'))
      expect(file).not.toContain(value)
    }
    expect(file).toMatch(/^SUPABASE_ACCESS_TOKEN=$/m)
  })

  it('a store GH_TOKEN still switches the reviewer GitHub broker on, and is not in its env', async () => {
    store.setSecret({ scope: { scopeType: 'workspace', workspace: 'example' }, key: 'GH_TOKEN', value: 'fake-gh-store-901974', actorUserId: 1 })
    const { sm } = await seededModules()
    const prevKb = process.env.CC_SESSION_KB_ACCESS
    process.env.CC_SESSION_KB_ACCESS = '1'
    process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-only-jwt-secret-901974'
    try {
      const reviewer = sm.buildSpawnEnv({ objective: fakeObjective(), homeDir: '/home/ccuser-a', sessionKind: 'reviewer' })
      expect(reviewer.GH_TOKEN).toBeUndefined()
      expect(JSON.stringify(reviewer)).not.toContain('fake-gh-store-901974')
      expect(reviewer.CC_GITHUB_BROKER).toBe('1')
      expect(reviewer.CC_SESSION_TOKEN).toMatch(/^ccs_/)
    } finally {
      if (prevKb === undefined) delete process.env.CC_SESSION_KB_ACCESS
      else process.env.CC_SESSION_KB_ACCESS = prevKb
    }
  })
})
