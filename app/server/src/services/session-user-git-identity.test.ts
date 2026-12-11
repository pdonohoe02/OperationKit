import { describe, it, expect, beforeAll, beforeEach } from 'vitest'
import os from 'os'
import path from 'path'
import type { Objective } from '@operationkit/shared'

// obj 900452: `verified_sender_stamps` now defaults ON (which also strips the
// signing key and adds CC_STRIP_SIGNING_SECRETS). This file pins the legacy
// flags-OFF spawn env, so it turns stamps off explicitly; the default-ON spawn
// env is asserted in lib/session-trust.test.ts.
process.env.CC_VERIFIED_SENDER_STAMPS = '0'

// These tests exercise the owner's own credential, so they read it as the
// server acting for that owner (services/connector-guard.ts).
const SERVER_ACTOR = { kind: 'server' as const }

// obj-2221 / W4 — per-user GitHub PR attribution wired into the spawn env.
//
// This is the payoff test for the W1+W3 integration: once a user links a GitHub
// token (W1), an objective they OWN must spawn a session whose commits AND opened
// PR attribute to THEM (W3's userGitIdentityEnv hook, filled by W4). Since obj
// 901743 (public issue #136) the PAT itself is never in the spawn env: the env
// carries CC_GITHUB_BROKER=1 and the broker applies the owner's token per
// request, so "gets the owner's token" below reads as "the broker is on" plus
// "the plaintext PAT appears nowhere in the env". When the
// owner has no linked token, the hook must return nothing so the spawn falls back
// to the shared bot identity — work is NEVER blocked.
//
// The encryption key + isolated DB must be set BEFORE importing the modules that
// read them at import/first-use time. Mirrors user-github-tokens.test.ts.
process.env.TEST_CRED_ENCRYPTION_KEY = Buffer.alloc(32, 9).toString('base64')
const TMP_DB = path.join(os.tmpdir(), `cc-w4-attr-test-${process.pid}-${Date.now()}.db`)
process.env.DB_PATH = TMP_DB
// Hard-assert the scoped-Doppler cutover is NOT what makes attribution work.
delete process.env.USE_SCOPED_DOPPLER_TOKENS
delete process.env.SCOPE_SUPABASE_ACCESS_TOKEN

// obj 900204: `session_kb_access` defaults ON and adds CC_SESSION_TOKEN /
// CC_OBJECTIVE_ID / CC_STRIP_SIGNING_SECRETS to every spawn env. These cases are
// about the obj-718944 flags and the legacy base block, so pin it OFF; the
// default-ON behaviour is covered in lib/session-trust.test.ts and by the
// dedicated describe in session-spawn-env.test.ts.
process.env.CC_SESSION_KB_ACCESS = '0'

const { initDb, getDb } = await import('../db/index.js')
const tokens = await import('./user-github-tokens.js')
const { userGitIdentityEnv, buildSpawnEnv } = await import('./session-manager.js')
const { setAccess } = await import('../connectors/access.js')

function seedUser(id: number, username: string): void {
  getDb()
    .prepare(`INSERT INTO users (id, username, password_hash, role) VALUES (?, ?, 'x', 'member')`)
    .run(id, username)
}

const RAW_PAT = 'github_pat_11WLINKED_evaTokenSecret_abcd1234'
const EVA_LOGIN = 'eva-example'
const EVA_EMAIL = '5150+eva-example@users.noreply.github.com'

/** Link a real (encrypted) token for `userId` exactly as the save route would. */
function linkEva(userId: number): void {
  tokens.upsert(userId, {
    rawToken: RAW_PAT,
    login: EVA_LOGIN,
    githubUserId: 5150,
    email: EVA_EMAIL,
    scopes: null,
    tokenType: 'pat_fine',
  })
}

function objectiveOwnedBy(ownerId: number | null): Objective {
  return { id: 2221, workspace: 'operator', project: 'operationkit', created_by: ownerId } as Objective
}

beforeAll(() => {
  initDb()
})
beforeEach(() => {
  getDb().exec('DELETE FROM user_github_tokens; DELETE FROM users;')
  try { getDb().exec('DELETE FROM connector_access') } catch { /* created lazily */ }
})

describe('userGitIdentityEnv — linked owner injects full per-user GitHub identity', () => {
  it('returns CC_GITHUB_BROKER + GIT_AUTHOR_*/GIT_COMMITTER_* derived from the user — never the PAT', () => {
    seedUser(7, 'eva')
    linkEva(7)

    const env = userGitIdentityEnv(7, SERVER_ACTOR)
    // PR "opened by" actor lever — the token that runs `gh pr create` — is now
    // applied by the broker; the env only says the broker is on.
    expect(env.CC_GITHUB_BROKER).toBe('1')
    expect(env.GH_TOKEN).toBeUndefined()
    expect(env.GITHUB_TOKEN).toBeUndefined()
    expect(JSON.stringify(env)).not.toContain(RAW_PAT)
    // Commit author + committer lever — must be the user, both author AND committer.
    expect(env.GIT_AUTHOR_NAME).toBe(EVA_LOGIN)
    expect(env.GIT_AUTHOR_EMAIL).toBe(EVA_EMAIL)
    expect(env.GIT_COMMITTER_NAME).toBe(EVA_LOGIN)
    expect(env.GIT_COMMITTER_EMAIL).toBe(EVA_EMAIL)
    // Exactly these five keys, nothing else.
    expect(Object.keys(env).sort()).toEqual([
      'CC_GITHUB_BROKER',
      'GIT_AUTHOR_EMAIL', 'GIT_AUTHOR_NAME',
      'GIT_COMMITTER_EMAIL', 'GIT_COMMITTER_NAME',
    ].sort())
  })

  it('author and committer are the SAME identity (no "authored by Eva, committed by bot" split)', () => {
    seedUser(7, 'eva')
    linkEva(7)
    const env = userGitIdentityEnv(7, SERVER_ACTOR)
    expect(env.GIT_AUTHOR_NAME).toBe(env.GIT_COMMITTER_NAME)
    expect(env.GIT_AUTHOR_EMAIL).toBe(env.GIT_COMMITTER_EMAIL)
  })
})

describe('userGitIdentityEnv — unlinked owner falls back to bot identity (never blocks)', () => {
  it('returns {} when the owner has no linked token', () => {
    seedUser(8, 'unlinked')
    expect(userGitIdentityEnv(8, SERVER_ACTOR)).toEqual({})
  })
  it('returns {} for a null/undefined owner (automation / unowned)', () => {
    expect(userGitIdentityEnv(null, SERVER_ACTOR)).toEqual({})
    expect(userGitIdentityEnv(undefined, SERVER_ACTOR)).toEqual({})
  })
  it('returns {} for an owner id that does not exist at all', () => {
    expect(userGitIdentityEnv(999999, SERVER_ACTOR)).toEqual({})
  })
})

describe('buildSpawnEnv — attribution rides on the spawn env, flags OFF (decoupled from Doppler cutover)', () => {
  it('LINKED owner: spawn env gains exactly the additive per-user identity keys, base unchanged', () => {
    seedUser(7, 'eva')
    linkEva(7)
    const linked = buildSpawnEnv({ objective: objectiveOwnedBy(7), homeDir: '/home/ccuser-a', sessionKind: 'worker' })

    // The additive keys are present and correct…
    expect(linked.CC_GITHUB_BROKER).toBe('1')
    expect(linked.GH_TOKEN).toBeUndefined()
    expect(JSON.stringify(linked)).not.toContain(RAW_PAT)
    expect(linked.GIT_AUTHOR_EMAIL).toBe(EVA_EMAIL)
    expect(linked.GIT_COMMITTER_EMAIL).toBe(EVA_EMAIL)

    // …and the shared transport / base identity is untouched (push stays on the
    // shared SSH key; gh config dir unchanged). Attribution does NOT need the
    // scoped-Doppler cutover — flags are OFF here.
    expect(linked.GIT_SSH_COMMAND).toBeDefined()
    expect(linked.GH_CONFIG_DIR).toBe('/etc/gh')

    // obj-701130: an unlinked owner also carries git-author keys — the install
    // fallback, or blanked values when none is configured (never EVA's per-user
    // id, and never a GH_TOKEN). So the two envs share the same base ONCE each
    // side's git-identity keys are stripped, and what remains is byte-identical.
    const unlinked = buildSpawnEnv({ objective: objectiveOwnedBy(8), homeDir: '/home/ccuser-a', sessionKind: 'worker' })
    // obj 901743: a linked owner's spawn carries the broker marker and, because
    // the broker authenticates with it, the card-scoped session token (plus the
    // signing-secret strip marker and objective id that always come with it).
    // The git credential helper is wired by session-tmux.ts, not buildSpawnEnv.
    const perUser = [
      'CC_GITHUB_BROKER', 'CC_SESSION_TOKEN', 'CC_OBJECTIVE_ID', 'CC_STRIP_SIGNING_SECRETS',
      'GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL',
      'CC_ACTING_USER_ID', 'WORKSPACE_MCP_CREDENTIALS_DIR', 'GIT_IDENTITY',
    ]
    const fallbackKeys = ['GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL', 'GIT_IDENTITY', 'GIT_IDENTITY_HELP', 'CC_ACTING_USER_ID', 'WORKSPACE_MCP_CREDENTIALS_DIR']
    const strippedLinked = { ...linked }
    for (const k of perUser) delete strippedLinked[k]
    const strippedUnlinked = { ...unlinked }
    for (const k of fallbackKeys) delete strippedUnlinked[k]
    expect(strippedLinked).toEqual(strippedUnlinked)
  })

  it('UNLINKED owner, no install fallback: git identity is blanked, no token, never cc@ (obj-701130)', () => {
    seedUser(8, 'unlinked')
    const env = buildSpawnEnv({ objective: objectiveOwnedBy(8), homeDir: '/home/ccuser-a', sessionKind: 'worker' })
    // No PR-actor token for an unlinked owner (PR auth rides the shared /etc/gh).
    expect(env.GH_TOKEN).toBeUndefined()
    expect(env.GITHUB_TOKEN).toBeUndefined()
    // No install fallback configured ⇒ the identity is present but EMPTY, so git
    // refuses to commit rather than falling through to a host gitconfig (and
    // never a vendor's identity). GIT_IDENTITY tells the session why.
    expect(env.GIT_AUTHOR_EMAIL).toBe('')
    expect(env.GIT_AUTHOR_NAME).toBe('')
    expect(env.GIT_COMMITTER_EMAIL).toBe('')
    expect(env.GIT_COMMITTER_NAME).toBe('')
    expect(env.GIT_IDENTITY).toBe('absent')
    expect(Object.keys(env)).toEqual([
      'HOME', 'USER', 'TERM', 'PATH', 'GIT_SSH_COMMAND', 'GH_CONFIG_DIR',
      'SUPABASE_ACCESS_TOKEN',
      'GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL',
      'GIT_IDENTITY', 'GIT_IDENTITY_HELP',
      // obj-706070 — the per-user Google resolver ALWAYS appends an explicit
      // connection marker. This owner has no google connection row, so it is
      // 'absent' and contributes no token keys (no silent fallback to a shared
      // credential). Deliberate addition to the key contract; the connected
      // branch is proven in session-google-credential.test.ts.
      'GOOGLE_WORKSPACE_CONNECTION',
      'GOOGLE_WORKSPACE_ABSENT_REASON', // obj 902591
      'WORKSPACE_MCP_CREDENTIALS_DIR',
      'CC_ACTING_USER_ID',
    ])
  })

  it('LINKED owner identity takes PRECEDENCE over the fallback (per-user email wins, obj-701130)', () => {
    seedUser(7, 'eva')
    linkEva(7)
    const env = buildSpawnEnv({ objective: objectiveOwnedBy(7), homeDir: '/home/ccuser-a', sessionKind: 'worker' })
    // The per-user identity from userGitIdentityEnv must NOT be overwritten by the
    // fallback — obj-701130 only fills GIT_AUTHOR_EMAIL when it is absent.
    expect(env.GIT_AUTHOR_EMAIL).toBe(EVA_EMAIL)
    expect(env.GIT_IDENTITY).toBe('user')
    expect(env.GIT_COMMITTER_EMAIL).toBe(EVA_EMAIL)
    expect(env.CC_GITHUB_BROKER).toBe('1')
    expect(JSON.stringify(env)).not.toContain(RAW_PAT)
  })

  // See the Google twin of this test: a card assigned by somebody else runs as
  // the assignee but does not borrow the assignee's linked GitHub token.
  it('a card assigned by someone else does NOT borrow the assignee GitHub token', () => {
    seedUser(1, 'operator')
    seedUser(7, 'eva')
    linkEva(7)
    const env = buildSpawnEnv({
      objective: { ...objectiveOwnedBy(1), assigned_user_id: 7 } as Objective,
      homeDir: '/home/ccuser-a',
      sessionKind: 'worker',
    })
    expect(env.CC_ACTING_USER_ID).toBe('7')
    expect(env.GH_TOKEN).toBeUndefined()
    expect(env.CC_GITHUB_BROKER).toBeUndefined()
    // Falls back to the install identity — none configured here, so blanked.
    expect(env.GIT_AUTHOR_EMAIL).toBe('')
    expect(env.GIT_IDENTITY).toBe('absent')
  })

  it('and DOES once the assignee allows delegated work', () => {
    seedUser(1, 'operator')
    seedUser(7, 'eva')
    linkEva(7)
    setAccess('github', 7, { agents: null, workspaces: null, allow_delegated: true })
    const env = buildSpawnEnv({
      objective: { ...objectiveOwnedBy(1), assigned_user_id: 7 } as Objective,
      homeDir: '/home/ccuser-a',
      sessionKind: 'worker',
    })
    expect(env.CC_GITHUB_BROKER).toBe('1')
    expect(JSON.stringify(env)).not.toContain(RAW_PAT)
    expect(env.GIT_AUTHOR_EMAIL).toBe(EVA_EMAIL)
  })

  it('attribution follows the OBJECTIVE OWNER, not the spawn — same linked user across all 5 spawn kinds', () => {
    seedUser(7, 'eva')
    linkEva(7)
    const kinds = ['worker', 'arena', 'followup', 'planner', 'reviewer'] as const
    for (const k of kinds) {
      const env = buildSpawnEnv({ objective: objectiveOwnedBy(7), homeDir: '/home/ccuser-a', sessionKind: k })
      expect(env.CC_GITHUB_BROKER).toBe('1')
      expect(JSON.stringify(env)).not.toContain(RAW_PAT)
      expect(env.GIT_AUTHOR_EMAIL).toBe(EVA_EMAIL)
    }
  })
})

describe('E2E ATTRIBUTION PROOF (deterministic harness; live-push limitation stated)', () => {
  // The runnable, printed proof artifact for obj-2221 acceptance [e2e-attribution-proof].
  //
  // LIVE-PUSH LIMITATION (explicit, no faking): this sandbox has no real second-user
  // PAT / SSO-authorized token for your-org, so we do NOT perform a live
  // `git push` + `gh pr create`. The proof is the deterministic construction of the
  // exact attribution env the spawned child receives. The live confirmation step —
  // open a PR as a linked user, then read back the GitHub "opened by" actor and the
  // HEAD commit author via the API — is the OPERATOR step documented in
  // app/server/SPAWN-ENV-SCOPING-CUTOVER.md, which Operator runs once Eva links her token.
  const mask = (v: string | undefined) =>
    typeof v === 'string' && v.length > 8 ? `${v.slice(0, 11)}…${v.slice(-4)} (len ${v.length})` : String(v)

  it('builds the exact CC_GITHUB_BROKER + GIT_AUTHOR_*/GIT_COMMITTER_* env for a linked owner (no PAT in env)', () => {
    seedUser(7, 'eva')
    linkEva(7)
    const env = buildSpawnEnv({ objective: objectiveOwnedBy(7), homeDir: '/home/ccuser-a', sessionKind: 'worker' })

    /* eslint-disable no-console */
    console.log('\n=== W4 E2E ATTRIBUTION PROOF — linked owner (user 7 = Eva) ===')
    console.log('  PR opened-by actor lever (brokered, obj 901743):')
    console.log('    CC_GITHUB_BROKER    =', env.CC_GITHUB_BROKER)
    console.log('    GH_TOKEN            =', mask(env.GH_TOKEN))
    console.log('    GITHUB_TOKEN        =', mask(env.GITHUB_TOKEN))
    console.log('  commit author+committer lever:')
    console.log('    GIT_AUTHOR_NAME     =', env.GIT_AUTHOR_NAME)
    console.log('    GIT_AUTHOR_EMAIL    =', env.GIT_AUTHOR_EMAIL)
    console.log('    GIT_COMMITTER_NAME  =', env.GIT_COMMITTER_NAME)
    console.log('    GIT_COMMITTER_EMAIL =', env.GIT_COMMITTER_EMAIL)
    console.log('  shared transport unchanged: GH_CONFIG_DIR =', env.GH_CONFIG_DIR, '| GIT_SSH_COMMAND set =', !!env.GIT_SSH_COMMAND)
    console.log('  LIVE-PUSH LIMITATION: no real 2nd-user PAT in sandbox ⇒ no live `gh pr create`; operator step in SPAWN-ENV-SCOPING-CUTOVER.md')
    /* eslint-enable no-console */

    expect(env.CC_GITHUB_BROKER).toBe('1')
    expect(env.GH_TOKEN).toBeUndefined()
    expect(env.GITHUB_TOKEN).toBeUndefined()
    expect(JSON.stringify(env)).not.toContain(RAW_PAT)
    expect(env.GIT_AUTHOR_NAME).toBe(EVA_LOGIN)
    expect(env.GIT_AUTHOR_EMAIL).toBe(EVA_EMAIL)
    expect(env.GIT_COMMITTER_NAME).toBe(EVA_LOGIN)
    expect(env.GIT_COMMITTER_EMAIL).toBe(EVA_EMAIL)
    // Transport (shared SSH key + bot gh config) is irrelevant to attribution and untouched.
    expect(env.GH_CONFIG_DIR).toBe('/etc/gh')
    expect(env.GIT_SSH_COMMAND).toBeTruthy()
  })
})

// obj 720115 — Settings → Connectors access rules decide whether a spawn gets the
// person's GitHub identity. No rule = allowed (above); a rule that leaves this
// agent/workspace out withholds it and the spawn falls back to the bot identity.
describe('buildSpawnEnv — Connectors access rules', () => {
  it('withholds the GitHub broker from an agent or workspace the person left out', async () => {
    seedUser(42, 'eva')
    linkEva(42)
    const obj = { ...objectiveOwnedBy(42), agent_context: 'operator' } as Objective

    setAccess('github', 42, { agents: ['operator'], workspaces: null })
    const allowed = buildSpawnEnv({ objective: obj, homeDir: '/tmp/h', sessionKind: 'worker' })
    expect(allowed.CC_GITHUB_BROKER).toBe('1')
    expect(JSON.stringify(allowed)).not.toContain(RAW_PAT)

    setAccess('github', 42, { agents: ['librarian'], workspaces: null })
    const env = buildSpawnEnv({ objective: obj, homeDir: '/tmp/h', sessionKind: 'worker' })
    expect(env.GH_TOKEN).toBeUndefined()
    expect(env.GITHUB_TOKEN).toBeUndefined()
    expect(env.CC_GITHUB_BROKER).toBeUndefined()
    expect(env.GIT_AUTHOR_EMAIL).not.toBe(EVA_EMAIL)

    setAccess('github', 42, { agents: null, workspaces: ['some-other-workspace'] })
    expect(buildSpawnEnv({ objective: obj, homeDir: '/tmp/h', sessionKind: 'worker' }).CC_GITHUB_BROKER).toBeUndefined()
    setAccess('github', 42, { agents: null, workspaces: null })
  })
})
