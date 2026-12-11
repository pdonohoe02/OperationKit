/**
 * tmux spawn wrapper — extracted from session-manager.ts (behavior frozen).
 * Does not own the live-session table; that lives in session-registry.ts.
 */
import { BROKER_BIN_DIRNAME, connectorBrokerSessionEnv, ensureConnectorBrokerShims, ghGuardSessionEnv } from './connector-broker-shims.js'
import { CONNECTOR_CREDENTIAL_ENV, GOOGLE_BROKER_ENV, MCP_TOKEN_ENV_PREFIX, stripConnectorCredentials } from '../lib/connector-credential-env.js'
import { withheldUnsetLine } from './bot-session-scope.js'
import { reviewerUnsetLines, stripReviewerServiceSecrets } from '../lib/reviewer-session-env.js'
import { secretStoreKeyNames } from './secrets-store.js'
import { execFileSync, execSync } from 'child_process'
import fs from 'fs'
import path from 'path'
import { PROJECTS_DIR, AI_WORKSPACE_DIR } from '../config.js'
import { knowledgeBaseRoot } from '../lib/knowledge-base-root.js'
import { canonicalRootEnv } from './design-context.js'
import { getModelEngine } from './model-registry.js'
import { buildClaudeCommand, CODEX_HOME_DIR, codexConfigHome } from './session-spawn-command.js'
import { writeGrokMcpConfig, writeCodexMcpProfile, writeGrokVocabShim } from './session-harness-mcp.js'
import { antigravityRunLine, applyAntigravitySessionEnv } from './antigravity-engine.js'
import { parseSpawnDescriptor } from './workspace-mcp-servers.js'
import { writeWorkspaceMcpConfig, claudeDisallowedTools } from './workspace-mcp-config.js'
import { spawnSegmentOffset } from './session-registry.js'
import { redactPromptForWorker } from './secret-redaction.js'
import { installTranscriptFilter, redactEnvKeysFor, transcriptFilterEnabled } from './transcript-redact-filter.js'
import {
  JAIL_HOME_PATH,
  jailName,
  JAIL_WORKSPACE_PATH,
  createSessionJailSync,
  resolveJailNetwork,
  resolveJailCcUpstream,
  buildJailCcForwarderPrefix,
  jailEnabled,
  jailImage,
  resolveJailClaudeTmpdir,
  buildJailClaudeTmpdirPrefix,
} from './session-jail.js'
import { sandboxClaudeAuthEnv } from './sandbox-claude-auth.js'
import { JAIL_HOME_ROOT as JAIL_HOME_ROOT_CANONICAL, createJailHome, dropEnvFile } from './jail-home.js'
import { resolveJailWorkspace, ensureJailScratchDir, applyJailOwnership, JAIL_UID, JAIL_GID } from './jail-workspace.js'
import { resolveJailGitMount, jailGitSafeDirEnv, ensureJailGitWritable, type JailGitMount } from './worktree-gitdir.js'
import { buildWorkdirGuard } from './session-startup-failure.js'
import { stageUploadsIntoJail, rewriteUploadPaths } from './jail-uploads.js'
import { stageSeatLoginForJail } from './jail-seat-login.js'
import type { SeatMount } from './seat-credentials.js'
import { planJailCardBrowser, planTmuxCardBrowser, refusedBrowserEnv, type CardBrowserPlan } from './card-browser-spawn.js'
import { buildCardBrowserPromptBlock } from '../lib/card-browser.js'
import { renderEnvExports } from '../lib/shell-quote.js'
import {
  REVIEWER_TEST_TOOLING_ENV, installReviewerTestTooling, reviewerTestToolingPreStep, type ReviewCheckoutTarget,
} from '../lib/reviewer-test-tooling.js'
import { readTranscriptSync } from './jail-path-guard.js'

// ── `~`-home false-negative fix (obj 532 / 553) ──
// Spawned sessions run as OS user `ccuser` with HOME pointed at a per-account
// scratch dir (its seat's HOME). So a session that types `~/second-brain/...`
// expands `~` to that scratch home — NOT the install home — and the path "does not
// exist", producing false-negative reviews (obj 532's first ai_review failed this
// way). We cannot set HOME to the install home (each account needs its own Claude OAuth
// config + Playwright profile under its own HOME), so instead we drop convenience
// symlinks INTO each account home so `~/second-brain`, `~/projects`, and
// `~/ai-workspace` resolve to the install's real roots. Idempotent; skips any
// name already occupied by a real (non-symlink) entry. Combined with the canonical
// root env vars (canonicalRootEnv) injected at spawn, both `~`-relative and
// env-based absolute paths now land on the install's roots.
// obj 902485: `~/second-brain` points at the install's knowledge base
// (`knowledgeBaseRoot()`, read per call): the same folder every knowledge tool
// uses, including the /app/data knowledge base on an install with no vault.
function canonicalLinkTargets(): Record<string, string> {
  return {
    'second-brain': knowledgeBaseRoot(),
    projects: PROJECTS_DIR,
    'ai-workspace': AI_WORKSPACE_DIR,
  }
}
function ensureCanonicalRootLinks(homeDir: string): void {
  for (const [name, target] of Object.entries(canonicalLinkTargets())) {
    const linkPath = path.join(homeDir, name)
    try {
      const cur = fs.lstatSync(linkPath, { throwIfNoEntry: false } as { throwIfNoEntry: false })
      if (cur) {
        // Already a correct symlink → done. A real dir/file → leave it (don't clobber).
        if (cur.isSymbolicLink() && fs.readlinkSync(linkPath) === target) continue
        if (!cur.isSymbolicLink()) continue
        fs.unlinkSync(linkPath) // stale symlink → repoint
      }
      fs.symlinkSync(target, linkPath)
    } catch (err) {
      console.warn(`[session-manager] canonical-root link ${linkPath} -> ${target} skipped:`, (err as Error).message)
    }
  }
}

// ── tmux session helpers ──

// Shared scratch dir for spawn scripts/prompts/MCP configs. Overridable so tests
// (and any process on a host where /tmp/cc-scripts is root-owned) can point at a
// writable dir instead of failing with EACCES.
export const TMUX_SCRIPT_DIR = process.env.CC_SCRIPT_DIR || '/tmp/cc-scripts'

/**
 * Host root for per-session jail HOME binds (SESSION_ISOLATION=docker only).
 * One dir per session, mounted at /home/jailuser inside its own jail.
 *
 * The constant now LIVES in `jail-home.ts`, which owns the whole
 * create -> scrub -> sweep lifecycle (obj 900038). This re-export keeps every
 * existing importer working unchanged.
 */
export const JAIL_HOME_ROOT = JAIL_HOME_ROOT_CANONICAL

/**
 * Repoint a canonical transcript path at the jail-visible file, preserving any
 * bytes the caller already wrote (the initial `type:prompt` event).
 */
function linkTranscript(canonicalPath: string, jailPath: string): void {
  try {
    let existing = ''
    // obj 902465: a resumed session's canonical path may already be a link
    // into its jail HOME; read it through the guard, never blindly.
    try { existing = readTranscriptSync(canonicalPath, 'utf8') } catch { /* nothing yet, or refused */ }
    // Never write THROUGH whatever sits at the jail-side name: the jail owns
    // `.cc/`, so it may be a planted link to a host file (obj 902465).
    const scriptDir = path.dirname(jailPath)
    if (!fs.lstatSync(scriptDir).isDirectory()) throw new Error(`${scriptDir} is not a real directory`)
    fs.rmSync(jailPath, { force: true })
    fs.writeFileSync(jailPath, existing, { flag: 'wx' })
    // obj 900038: the jail uid owns its transcript; nothing else on the host
    // needs write access to it, and 0666 inside a shared /tmp made every
    // session's live transcript writable by every other session.
    applyJailOwnership(jailPath, 'jail-write')
    fs.rmSync(canonicalPath, { force: true })
    fs.symlinkSync(jailPath, canonicalPath)
  } catch (err) {
    console.warn(`[session-jail] transcript link ${canonicalPath} -> ${jailPath} failed:`, (err as Error).message)
  }
}

/**
 * Force the google-workspace MCP onto THIS session's isolated credential dir.
 * Ambient `~/.claude.json` still points at the shared multi-user folder; an
 * extra --mcp-config with the same server name overrides that env.
 */
function overlayGoogleMcpConfig(
  sessionId: string,
  homeDir: string,
  env: Record<string, string>,
  existingPath?: string,
): string | undefined {
  const credsDir = env.WORKSPACE_MCP_CREDENTIALS_DIR
  if (!credsDir) return existingPath
  // obj 901743: a brokered card's google-workspace server is the host broker's
  // MCP endpoint (in the workspace-MCP descriptor), registered under this same
  // key. Writing the local workspace-mcp entry here would shadow it.
  if (env[GOOGLE_BROKER_ENV] === '1') return existingPath
  let mcpServers: Record<string, unknown> = {}
  if (existingPath) {
    try {
      const parsed = JSON.parse(fs.readFileSync(existingPath, 'utf8')) as { mcpServers?: Record<string, unknown> }
      mcpServers = parsed.mcpServers ?? {}
    } catch { /* start fresh */ }
  }
  const uvx = path.join(homeDir, '.local/bin/uvx')
  mcpServers['google-workspace'] = {
    command: fs.existsSync(uvx) ? uvx : 'uvx',
    args: ['workspace-mcp', '--tools', 'gmail', 'calendar', 'drive', 'docs', 'sheets', 'slides', '--tool-tier', 'extended'],
    // obj 901743: no OAuth client and an empty creds dir. This entry only exists
    // to shadow an ambient ~/.claude.json server that points at a shared folder;
    // a connected card's Google goes through the broker (returned above).
    env: {
      WORKSPACE_MCP_CREDENTIALS_DIR: credsDir,
      USER_GOOGLE_EMAIL: env.USER_GOOGLE_EMAIL || '',
    },
  }
  const outPath = existingPath || path.join(TMUX_SCRIPT_DIR, `${sessionId}.mcp.json`)
  try {
    fs.mkdirSync(path.dirname(outPath), { recursive: true })
    fs.writeFileSync(outPath, JSON.stringify({ mcpServers }, null, 2))
    fs.chmodSync(outPath, 0o666)
    return outPath
  } catch (err) {
    console.warn(`[session-manager] google MCP overlay failed for ${sessionId}:`, (err as Error).message)
    return existingPath
  }
}

/** The account tmux-mode wrappers run as (`runuser -u ccuser`). */
export const TMUX_RUN_USER = 'ccuser'
let tmuxRunIds: { uid: number; gid: number } | null | undefined

function resolveTmuxRunIds(): { uid: number; gid: number } | null {
  if (tmuxRunIds !== undefined) return tmuxRunIds
  try {
    const uid = Number.parseInt(execFileSync('id', ['-u', TMUX_RUN_USER], { encoding: 'utf8', timeout: 5000 }).trim(), 10)
    const gid = Number.parseInt(execFileSync('id', ['-g', TMUX_RUN_USER], { encoding: 'utf8', timeout: 5000 }).trim(), 10)
    tmuxRunIds = Number.isFinite(uid) && Number.isFinite(gid) ? { uid, gid } : null
  } catch {
    tmuxRunIds = null
  }
  return tmuxRunIds
}

/**
 * obj 901743: a tmux-mode wrapper holds `export KEY="value"` for every secret
 * the session gets, so it is 0700 — readable and runnable by its owner only.
 * When the control plane is root it hands the file to ccuser (the account the
 * wrapper runs as); otherwise the control plane already IS the running account.
 */
export function secureTmuxWrapper(
  file: string,
  ops: {
    isRoot: () => boolean
    ids: () => { uid: number; gid: number } | null
    chown: (p: string, uid: number, gid: number) => void
    chmod: (p: string, mode: number) => void
  } = {
    isRoot: () => typeof process.getuid === 'function' && process.getuid() === 0,
    ids: resolveTmuxRunIds,
    chown: (p, u, g) => fs.chownSync(p, u, g),
    chmod: (p, m) => fs.chmodSync(p, m),
  },
): void {
  if (ops.isRoot()) {
    const ids = ops.ids()
    if (ids) {
      try {
        ops.chown(file, ids.uid, ids.gid)
      } catch (err) {
        console.warn(`[session-manager] chown ${file} -> ${TMUX_RUN_USER} failed:`, (err as Error).message)
      }
    }
  }
  ops.chmod(file, 0o700)
}

// One `tmux ls` per TTL, shared by every getSessionState call in a poll tick.
// The previous per-session `tmux has-session` (execSync, 3s timeout) ran
// hundreds of times per tick on a busy board and blocked Node's event loop.
let tmuxListCache: { at: number; names: Set<string> } | null = null
const TMUX_LIST_TTL_MS = 1000

function snapshotTmuxSessions(): { ok: boolean; names: Set<string> } {
  const now = Date.now()
  if (tmuxListCache && now - tmuxListCache.at < TMUX_LIST_TTL_MS) {
    return { ok: true, names: tmuxListCache.names }
  }
  try {
    const out = execSync(`tmux ls -F '#{session_name}' 2>/dev/null`, { timeout: 3000 }).toString()
    const names = new Set(out.split('\n').map(s => s.trim()).filter(Boolean))
    tmuxListCache = { at: now, names }
    return { ok: true, names }
  } catch {
    // Don't cache a failure — a transient tmux lock must not mark every
    // session dead for the rest of the TTL.
    return { ok: false, names: new Set() }
  }
}

/**
 * Drop both liveness snapshots so the next check shells out again. Called right
 * after a spawn (obj 900547): a snapshot taken before it does not list the new
 * process, and a state check that trusted it would read the session as ended.
 */
export function invalidateSessionLivenessCache(): void {
  tmuxListCache = null
  jailListCache = null
}

/** Test-only alias kept for existing callers. */
export function resetTmuxListCache(): void {
  invalidateSessionLivenessCache()
}

// ── Jail-aware liveness (SESSION_ISOLATION=docker) ──
// A jailed session's tmux runs INSIDE its sibling container `ok-jail-<id>`, so
// the host `tmux ls` above never sees it. Before this, getSessionState decided a
// jailed session was dead seconds after spawn (no host tmux, no `result` yet) and
// the poller flipped the card to review + nulled session_id while the jail kept
// working (OVH install, cards #59 / #64).
//
// One `docker ps` per TTL lists the RUNNING jails by their `ok.session` label —
// the same "one snapshot per poll tick" shape as the host tmux cache, never a
// per-session docker exec on the event loop. Container running ⇒ its tmux
// session exists: the jail's PID 1 is
//   tmux new-session -d -s <sid> …; while tmux has-session -t <sid>; do sleep 5; done
// (spawnInTmux below), so the container exits within 5s of its tmux session
// ending (`--restart no`), and `docker ps` without `-a` lists running only. In
// that ≤5s window getSessionState still reads the transcript's `result` event,
// so a finished session routes to review on time.
let jailListCache: { at: number; names: Set<string> } | null = null
export const JAIL_LIST_TTL_MS = 2000

/** Injectable `docker ps` runner (tests substitute a fake). Returns stdout. */
export type JailPsRunner = () => string

export const JAIL_PS_ARGV = [
  'ps',
  '--filter', 'label=ok.session',
  '--filter', 'status=running',
  '--format', '{{.Label "ok.session"}}',
] as const

const defaultJailPsRunner: JailPsRunner = () =>
  execFileSync('docker', [...JAIL_PS_ARGV], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'pipe'] })

let jailPsRunner: JailPsRunner = defaultJailPsRunner

/** Test-only: swap the docker runner (null restores the real one). Also drops the cache. */
export function __setJailPsRunnerForTests(r: JailPsRunner | null): void {
  jailPsRunner = r ?? defaultJailPsRunner
  jailListCache = null
}

let lastJailPsWarnAt = 0

/**
 * Snapshot of session ids whose jail container is running. `ok: false` on any
 * docker failure — and a failure is NEVER cached, mirroring the tmux snapshot,
 * so one transient daemon hiccup cannot mark every jail dead for a TTL.
 */
export function snapshotJailSessions(nowMs: number = Date.now()): { ok: boolean; names: Set<string> } {
  if (jailListCache && nowMs - jailListCache.at < JAIL_LIST_TTL_MS) {
    return { ok: true, names: jailListCache.names }
  }
  try {
    const out = jailPsRunner()
    const names = new Set(out.split('\n').map(s => s.trim()).filter(Boolean))
    jailListCache = { at: nowMs, names }
    return { ok: true, names }
  } catch (err) {
    if (nowMs - lastJailPsWarnAt > 60_000) {
      lastJailPsWarnAt = nowMs
      console.warn(`[session-jail] docker ps failed — treating jailed sessions as alive this tick (fail-safe): ${(err as Error).message?.split('\n')[0] ?? err}`)
    }
    return { ok: false, names: new Set() }
  }
}

const SAFE_SESSION_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/

/** Host-side transcript/script dir of a jailed session (inside its HOME bind). */
export function jailSessionDir(sessionId: string): string | null {
  if (!SAFE_SESSION_NAME.test(sessionId)) return null
  return path.join(JAIL_HOME_ROOT, sessionId, '.cc')
}

/** True when `sessionId` was spawned into a jail by this host (its HOME bind exists). */
export function isJailSession(sessionId: string): boolean {
  if (!SAFE_SESSION_NAME.test(sessionId)) return false
  try { return fs.existsSync(path.join(JAIL_HOME_ROOT, sessionId)) } catch { return false }
}

/**
 * Resolve a session transcript for reading. The canonical path (TRANSCRIPT_DIR)
 * is normally a symlink onto the jail-home file; if that link is missing (its
 * creation failed, or the transcript dir was reset) read the jail-home bind
 * directly. Non-jail sessions — and any canonical path that exists — return the
 * canonical path unchanged.
 */
export function resolveSessionTranscript(canonicalPath: string, sessionId: string, ext: 'jsonl' | 'log' = 'jsonl'): string {
  try { if (fs.existsSync(canonicalPath)) return canonicalPath } catch { return canonicalPath }
  const dir = jailSessionDir(sessionId)
  if (!dir) return canonicalPath
  const jailPath = path.join(dir, `${sessionId}.${ext}`)
  try { if (fs.existsSync(jailPath)) return jailPath } catch {}
  return canonicalPath
}

/**
 * Jail-mode liveness for one session:
 *   true  — its jail container is running (⇒ its in-jail tmux session exists)
 *   false — docker answered and no running jail carries this session
 *   null  — docker could not be asked (transient error) → caller decides fail-safe
 */
export function jailSessionAlive(sessionId: string, nowMs: number = Date.now()): boolean | null {
  const snap = snapshotJailSessions(nowMs)
  if (!snap.ok) return null
  return snap.names.has(sessionId)
}

function hostTmuxSessionAlive(tmuxName: string): boolean {
  const snap = snapshotTmuxSessions()
  if (snap.ok) return snap.names.has(tmuxName)
  try {
    execSync(`tmux has-session -t ${JSON.stringify(tmuxName)} 2>/dev/null`, { timeout: 3000 })
    return true
  } catch {
    return false
  }
}

/**
 * Check if a session's tmux exists.
 *
 * SESSION_ISOLATION unset/tmux → the host-tmux check, byte-identical to before.
 * SESSION_ISOLATION=docker     → alive if its jail is running; a host tmux
 * session of the same name (one spawned before the flag flipped) still counts.
 * A docker error never marks a jailed session dead: when `docker ps` fails and
 * the session has a jail HOME on this host, it is reported alive until docker
 * answers again (the next poll tick re-asks — failures are not cached).
 */
export function tmuxSessionAlive(tmuxName: string): boolean {
  if (!jailEnabled()) return hostTmuxSessionAlive(tmuxName)
  const jail = jailSessionAlive(tmuxName)
  if (jail === true) return true
  if (hostTmuxSessionAlive(tmuxName)) return true
  if (jail === null && isJailSession(tmuxName)) return true
  return false
}

/**
 * obj 902829 — is ANY session of this card up right now: its worker
 * (`cc-<id>-…`), planner (`cc-plan-<id>-…`) or AI reviewer (`cc-review-<id>-…`)?
 * Used by the worktree reaper, which must never remove a tree a session is in.
 * Its own `/proc` cwd check cannot see a jailed session (another container), so
 * this asks the same two snapshots the poller uses. No tmux server = no host
 * session. In jail mode a `docker ps` that fails counts as "yes" (fail-safe: keep
 * the worktree until docker answers).
 */
export function objectiveHasLiveSession(objectiveId: number): boolean {
  if (!Number.isSafeInteger(objectiveId) || objectiveId <= 0) return true
  const re = new RegExp(`^cc-(?:plan-|review-)?${objectiveId}-`)
  const tmux = snapshotTmuxSessions()
  if (tmux.ok) for (const n of tmux.names) if (re.test(n)) return true
  if (jailEnabled()) {
    const jail = snapshotJailSessions()
    if (!jail.ok) return true
    for (const n of jail.names) if (re.test(n)) return true
  }
  return false
}

export function spawnInTmux(opts: {
  sessionId: string
  homeDir: string
  workdir: string
  prompt: string
  jsonlPath: string
  logPath: string
  env: Record<string, string>
  effort?: string
  model?: string
  resumeSessionId?: string            // claude CLI session id — spawn with --resume for native continuity
  mcpConfigPath?: string              // extra --mcp-config file (e.g. Playwright for the reviewer gate)
  settingsPath?: string               // extra --settings file (obj 1059 PreToolUse worktree guard)
  worktreeRoot?: string               // isolated session's worktree root → exported as CC_WORKTREE_ROOT for the guard
  gitCommonDir?: string               // obj 900829: trusted <project>/.git of worktreeRoot — jail mode mounts it so the worktree's .git pointer resolves
  objectiveId?: number | string       // required when SESSION_ISOLATION=docker — names the jail `ok-jail-<id>`
  seatEnv?: Record<string, string>    // seat pool v2: the assigned seat's sign-in env (a pasted token)
  seatMount?: SeatMount | null        // seat pool v2: sandboxed Codex/Grok/Antigravity seat login dir to bind into the jail
  cardBrowser?: boolean               // obj 901029/901075: a WORKER spawn — try to give it the locked-down browser (every card; no per-card switch)
  /** obj 901075 (internal): the browser jail could not be started; this is the retry on the stock image. */
  browserFallbackReason?: string
  /** obj 901974: an AI reviewer — no service secret or store connection string in its env, inherited or passed. */
  reviewerEnv?: boolean
  /**
   * obj 902428: an AI reviewer gets the lockfile installer (`$CC_REVIEWER_TEST_TOOLING`);
   * in jail mode with a `target` PR, also a pre-installed clone (`$CC_REVIEW_CHECKOUT`).
   */
  reviewerTestTooling?: { target: ReviewCheckoutTarget | null }
}): string {
  const { reviewerEnv } = opts
  const { sessionId, homeDir, workdir, prompt, jsonlPath, logPath, env: rawEnv, effort, model, resumeSessionId, settingsPath, worktreeRoot, gitCommonDir, objectiveId, seatEnv, seatMount, cardBrowser, browserFallbackReason } = opts
  // obj 901974: a reviewer's caller env is stripped again here (second wall
  // after buildSpawnEnv), BEFORE the seat sign-in, browser and broker env are
  // added — those are what the reviewer runs on and stay.
  const env: Record<string, string> = reviewerEnv ? { ...rawEnv } : rawEnv
  if (reviewerEnv) stripReviewerServiceSecrets(env, secretStoreKeyNames())
  let { mcpConfigPath } = opts
  // SESSION_ISOLATION=docker → sibling-container jail. Unset/`tmux` (Operator's live
  // droplet default) keeps every line below byte-identical to the pre-flag path.
  const useJail = jailEnabled()
  const tmuxName = sessionId // use session ID as tmux session name

  // ── Jail-mode path plan (SESSION_ISOLATION=docker) ──
  // The frozen mount set (PRD §6.2) gives the jail exactly TWO binds: its own
  // worktree at /workspace and its own HOME at /home/jailuser. /tmp/cc-scripts
  // and the host transcript dir are NOT visible inside. So in jail mode the
  // wrapper script, prompt file and transcripts are written into the HOME bind
  // (host side) and referenced by their container-side paths in the script; the
  // caller's canonical transcript paths are then symlinked onto them so every
  // existing reader (state-poller, SessionViewer, death-scan) is unchanged.
  const jailHomeHost = useJail ? path.join(JAIL_HOME_ROOT, sessionId) : ''
  const scriptDirHost = useJail ? path.join(jailHomeHost, '.cc') : TMUX_SCRIPT_DIR
  const scriptDirGuest = useJail ? `${JAIL_HOME_PATH}/.cc` : TMUX_SCRIPT_DIR
  if (useJail) {
    if (objectiveId === undefined || objectiveId === null || objectiveId === '') {
      // Fail closed: no id → no deterministic jail name → no jail. Never silently tmux.
      throw new Error(`session-jail: SESSION_ISOLATION=docker but no objectiveId was passed for session ${sessionId}`)
    }
    // obj 900038: 0700 owned by the jail uid - NEVER 0777. This directory holds
    // the session's --env-file and wrapper script (both plaintext credentials)
    // and sits on the shared host /tmp next to every other session's.
    createJailHome(sessionId, JAIL_HOME_ROOT)
  }

  // obj 901029 / 901075: every WORKER spawn asks for the browser (planner,
  // arena and sub-sessions do not pass cardBrowser; a REVIEWER passes it only in
  // jail mode for a UI-change review — obj 901229, planReviewerBrowser). A plan that
  // cannot keep the lockdown (tmux mode by default, image missing, guard down,
  // profile missing) is a REFUSAL — the session gets no browser plus
  // CC_CARD_BROWSER_REFUSED=<why> and a prompt line saying so, never a degraded
  // browser, and the card itself still starts.
  let browserPlan: CardBrowserPlan | null = null
  let browserEnv: Record<string, string> = {}
  let browserRefusal: string | null = null
  if (browserFallbackReason) {
    browserRefusal = browserFallbackReason
    browserEnv = refusedBrowserEnv(browserFallbackReason)
  } else if (cardBrowser) {
    const r = useJail
      ? planJailCardBrowser({
          sessionId,
          scriptDirHost,
          scriptDirGuest,
          jailHomeGuest: JAIL_HOME_PATH,
          ops: { ownForJail: (t, k) => { applyJailOwnership(t, k) } },
        })
      : planTmuxCardBrowser({ sessionId, homeDir, scriptDir: TMUX_SCRIPT_DIR })
    if (r.ok) {
      browserPlan = r.plan
      browserEnv = r.plan.env
      // Tmux mode: the locked-down Playwright MCP config, unless the caller passed one.
      if (!useJail && !mcpConfigPath) mcpConfigPath = r.plan.mcpConfigPath
      console.log(
        `[card-browser] session ${sessionId}: browser granted (${useJail ? `jail image ${r.plan.jail!.image}` : 'app container'}, ` +
        `sandbox ${r.plan.env.CC_BROWSER_SANDBOX === '1' ? 'on' : 'OFF (operator opt-out)'}, guard ${r.plan.env.CC_BROWSER_PROXY ?? 'OFF (operator opt-out)'})`,
      )
    } else {
      browserRefusal = r.reason
      browserEnv = refusedBrowserEnv(r.reason)
      console.log(`[card-browser] session ${sessionId}: no browser (card carries on without one): ${r.reason}`)
    }
  }

  // obj 900038: what actually gets bound at /workspace. A no-project card
  // resolves its workdir to the bare operator HOME (0750 root:root on the OVH
  // install), which the jail uid cannot enter - so the wrapper died at `cd`
  // before writing a single byte. Such a card now gets a per-card scratch dir.
  const jailWorkspace = useJail
    ? resolveJailWorkspace({ objectiveId: String(objectiveId!), worktreeRoot, workdir })
    : null

  // obj 900829: a worktree's `.git` is a POINTER into <project>/.git/worktrees/,
  // which the frozen two-bind mount set never exposed — so git was dead in every
  // jailed card ("fatal: not a git repository") and a PR card could not commit.
  // Mount the repo's git dir at its own path (hardened: see buildJailGitMountArgs).
  // gitCommonDir comes from the trusted project checkout, never from the pointer.
  let jailGitMount: JailGitMount | undefined
  if (useJail && jailWorkspace?.reason === 'worktree' && worktreeRoot) {
    if (!gitCommonDir) {
      console.warn(`[session-jail] obj ${objectiveId}: worktree ${worktreeRoot} spawned without gitCommonDir — git will NOT work inside the jail.`)
    } else {
      const r = resolveJailGitMount(worktreeRoot, gitCommonDir)
      if (r.mount) {
        jailGitMount = r.mount
        if (!ensureJailGitWritable(r.mount, JAIL_UID, JAIL_GID)) {
          console.warn(`[session-jail] obj ${objectiveId}: could not hand ${r.mount.commonDir}/{objects,refs,logs} + its admin dir to ${JAIL_UID}:${JAIL_GID} (control plane not root?) — commits inside the jail may fail with EACCES.`)
        }
      } else console.error(`[session-jail] obj ${objectiveId}: worktree ${worktreeRoot} has an invalid .git pointer (${r.reason}) — git will NOT work inside the jail.`)
    }
  }

  // `~`-home fix: ensure ~/second-brain, ~/projects, ~/ai-workspace in this
  // account home resolve to the install's real roots before the session starts.
  ensureCanonicalRootLinks(homeDir)

  fs.mkdirSync(TMUX_SCRIPT_DIR, { recursive: true })

  // Write prompt as plain text file — piped to claude via stdin (no stream-json input needed)
  const promptFile = path.join(scriptDirHost, `${sessionId}.prompt.txt`)
  const promptFileGuest = useJail ? `${scriptDirGuest}/${sessionId}.prompt.txt` : promptFile
  // obj 900408: card attachments live at /app/data/uploads/<id>/ on the control
  // plane, which the jail cannot see. Copy them into the HOME bind and point
  // the prompt's paths at the copies, or "look at my screenshot" fails.
  let promptForSession = prompt
  // obj 901075: tell a fresh worker what it ACTUALLY got — the launcher, or
  // that there is no browser and why. A resumed turn already has it in context.
  if ((cardBrowser || browserFallbackReason) && !resumeSessionId) {
    const block = buildCardBrowserPromptBlock(browserPlan ? { granted: true, ownLoopback: browserPlan.policy.loopbackPortRange } : { granted: false, reason: browserRefusal ?? 'not available' })
    promptForSession = `${promptForSession}\n${block.join('\n')}\n`
  }
  if (useJail) {
    stageUploadsIntoJail(objectiveId!, jailHomeHost)
    promptForSession = rewriteUploadPaths(promptForSession, objectiveId!)
  }
  // obj 715532: never hand a worker a credential in its prompt. Known values
  // become [REDACTED:<NAME>] — the worker already has <NAME> in its env.
  fs.writeFileSync(promptFile, redactPromptForWorker(promptForSession))
  // obj 900038: in jail mode the prompt lives in the per-session HOME, so it is
  // handed to the jail uid at 0600. In tmux mode ccuser reads it out of the
  // shared /tmp/cc-scripts, so the historical 0666 is preserved there.
  if (useJail) applyJailOwnership(promptFile, 'jail-read')
  else fs.chmodSync(promptFile, 0o666)

  // Build env exports for the wrapper script. Canonical install roots are
  // merged in (caller env wins on collision) so every session can reference the
  // real vault/projects/workspace via env vars instead of brittle `~` expansion.
  // Isolated sessions (obj 1059): expose the worktree root to the PreToolUse guard.
  // In jail mode the canonical install roots are NOT injected: the frozen
  // mount set does not expose the host home, so PROJECTS_DIR / SECOND_BRAIN_DIR /
  // AI_WORKSPACE_DIR would be dangling pointers inside the jail and reproduce
  // exactly the "path does not exist" false negative they were added to fix
  // (obj 532/553). CC_WORKTREE_ROOT becomes the container-side /workspace.
  // Seat pool v2: the assigned seat's sign-in (seatEnv) replaces the single
  // shared server token; callers that do not assign a seat keep the legacy
  // token. A seat token never travels with an API key, so the CLI cannot fall
  // back to metered billing.
  const signIn = seatEnv ?? (useJail ? sandboxClaudeAuthEnv() : {})
  const fullEnv: Record<string, string> = useJail
    ? { ...env, ...browserEnv, HOME: JAIL_HOME_PATH, CC_WORKTREE_ROOT: JAIL_WORKSPACE_PATH, ...signIn, ...jailGitSafeDirEnv(env, jailGitMount) }
    : { ...canonicalRootEnv(), ...env, ...browserEnv, ...(worktreeRoot ? { CC_WORKTREE_ROOT: worktreeRoot } : {}), ...signIn }
  if (seatEnv?.CLAUDE_CODE_OAUTH_TOKEN) {
    delete fullEnv.ANTHROPIC_API_KEY
    delete fullEnv.ANTHROPIC_AUTH_TOKEN
  }
  // obj 901743: second wall — whatever the caller passed, a connector credential
  // is never exported into the session (jail mode drops it again in renderEnvFile).
  stripConnectorCredentials(fullEnv)
  // obj 901743: GitHub through the host-side broker. The git credential helper
  // and the gh shim are static scripts (no secret); in jail mode they sit in the
  // jail's HOME bind, in tmux mode in a shared dir under /tmp/cc-scripts.
  if (fullEnv.CC_GITHUB_BROKER === '1') {
    const binHost = path.join(scriptDirHost, BROKER_BIN_DIRNAME)
    const binGuest = useJail ? `${scriptDirGuest}/${BROKER_BIN_DIRNAME}` : binHost
    try {
      ensureConnectorBrokerShims(binHost)
      fs.chmodSync(binHost, 0o755)
      Object.assign(fullEnv, connectorBrokerSessionEnv(fullEnv, binGuest))
    } catch (err) {
      console.warn(`[session-manager] GitHub broker helper not installed for ${sessionId}:`, (err as Error).message)
    }
  } else {
    // obj 901971: the gh shim's admin-merge guard covers an unbrokered session
    // too (an install's own bot login can be a repo admin as well).
    const binHost = path.join(scriptDirHost, BROKER_BIN_DIRNAME)
    const binGuest = useJail ? `${scriptDirGuest}/${BROKER_BIN_DIRNAME}` : binHost
    try {
      ensureConnectorBrokerShims(binHost)
      fs.chmodSync(binHost, 0o755)
      Object.assign(fullEnv, ghGuardSessionEnv(fullEnv, binGuest))
    } catch (err) {
      console.warn(`[session-manager] gh admin-merge guard not installed for ${sessionId}:`, (err as Error).message)
    }
  }
  // obj 902428: the reviewer's lockfile installer sits beside its wrapper (no secret in it).
  let testToolingGuest: string | undefined
  if (opts.reviewerTestTooling) {
    const host = path.join(scriptDirHost, `${sessionId}.test-tooling.sh`)
    if (installReviewerTestTooling(host)) {
      if (useJail) applyJailOwnership(host, 'jail-read')
      testToolingGuest = useJail ? `${scriptDirGuest}/${sessionId}.test-tooling.sh` : host
      fullEnv[REVIEWER_TEST_TOOLING_ENV] = testToolingGuest
    }
  }
  const engine = getModelEngine(model)
  // obj 901948: agy runs on the seat's Google subscription sign-in only — no
  // GEMINI_API_KEY / ADC / Vertex switch reaches it, file token storage forced.
  if (engine === 'antigravity') applyAntigravitySessionEnv(fullEnv)
  // obj 901830 (public issue #160): single-quoted via renderEnvExports, not
  // JSON.stringify — see lib/shell-quote.ts for why.
  const envExports = renderEnvExports(fullEnv)

  // Write wrapper script — runs Claude (or Codex), then cleans up.
  // CRITICAL: unset provider API keys so the CLI uses OAuth/subscription auth,
  // not API billing. Codex reads ~/.codex/auth.json when OPENAI_API_KEY is
  // absent; Grok reads ~/.grok/auth.json (SuperGrok) when XAI_API_KEY is absent.
  // Dir holding a hand-installed, newer Claude Code CLI (see the wrapper body).
  // Override with CC_CLI_BIN_DIR; empty string disables the prepend entirely.
  const cliBinDir = process.env.CC_CLI_BIN_DIR ?? '/app/data/cli/node_modules/.bin'
  const scriptFile = path.join(scriptDirHost, `${sessionId}.sh`)
  const scriptFileGuest = useJail ? `${scriptDirGuest}/${sessionId}.sh` : scriptFile
  // Container-side transcript targets. In tmux mode these ARE the caller's paths.
  const jsonlGuest = useJail ? `${scriptDirGuest}/${sessionId}.jsonl` : jsonlPath
  const logGuest = useJail ? `${scriptDirGuest}/${sessionId}.log` : logPath
  const workdirGuest = useJail ? JAIL_WORKSPACE_PATH : workdir
  const budget = effort === 'ultracode' ? 200 : effort === 'high' ? 100 : 50
  // Map objective effort tiers to CLI --effort levels (reviewers pass 'low' directly)
  const effortLevel = effort === 'ultracode' ? 'max' : effort === 'high' ? 'high' : effort === 'low' ? 'low' : 'medium'
  // Engine (claude vs codex) comes from the model's registry row, not the id
  // string — so Codex can run any of its models (gpt-5.5 / 5.4 / 5.4-mini).
  // Build the agent command + runaway caps (turn cap + token ceiling) — see
  // buildClaudeCommand. Pure builder so the caps are unit-testable. (ST3)
  // mcpConfigPath threads main's PR 684 reviewer Playwright gate, and settingsPath
  // threads main's PR 69 obj-1059 PreToolUse worktree guard, through the builder.
  // In jail mode the --mcp-config / --settings overlays are dropped: both live in
  // /tmp/cc-scripts, which the frozen mount set does not expose, and the
  // PreToolUse worktree guard they carry is redundant once the container itself
  // is the filesystem boundary (only /workspace is writable host state).
  const isolatedMcp = useJail ? undefined : overlayGoogleMcpConfig(sessionId, homeDir, env, mcpConfigPath)
  // Wire the session's MCP servers (Google overlay + Playwright reviewer) into Grok / Codex.
  // Claude uses --mcp-config (handled below). Grok reads .grok/config.toml from the CWD
  // (project-scoped, session-isolated via worktree). Codex loads a --profile overlay on top
  // of its base user config (preserving existing n8n-mcp, apify, getleads servers).
  // Both are skipped in jail mode — paths are not mounted inside the container.
  const baseMcpPath = useJail ? undefined : (isolatedMcp ?? mcpConfigPath)
  // obj 900620: remote MCP servers connected in Settings → Integrations for
  // THIS card's workspace (buildSpawnEnv put the descriptor + token env vars in
  // `env`; nothing for another workspace is ever in it). Header values are
  // ${CC_MCP_TOKEN_<id>} references, so the config file holds no credential.
  // Unlike the host-path overlays above, a remote server needs nothing from the
  // host, so in jail mode it is written into the jail's own HOME bind.
  const workspaceMcp = parseSpawnDescriptor(env)
  let effectiveMcpPath = baseMcpPath
  // obj 901029: a browser jail's Playwright MCP config already sits in the HOME bind.
  let jailMcpGuest: string | undefined = useJail ? browserPlan?.jail?.mcpConfigGuestPath : undefined
  if (workspaceMcp.length > 0) {
    if (useJail) {
      const hostPath = path.join(scriptDirHost, `${sessionId}.workspace-mcp.json`)
      if (writeWorkspaceMcpConfig({ outPath: hostPath, basePath: browserPlan?.jail?.mcpConfigHostPath, servers: workspaceMcp }) === hostPath) {
        applyJailOwnership(hostPath, 'jail-read')
        jailMcpGuest = `${scriptDirGuest}/${sessionId}.workspace-mcp.json`
      }
    } else {
      effectiveMcpPath = writeWorkspaceMcpConfig({
        outPath: baseMcpPath ?? path.join(TMUX_SCRIPT_DIR, `${sessionId}.mcp.json`),
        basePath: baseMcpPath,
        servers: workspaceMcp,
        mode: 0o666,
      })
    }
  }
  const grokRulesPath = (!useJail && engine === 'grok')
    ? writeGrokVocabShim(TMUX_SCRIPT_DIR, sessionId)
    : undefined
  if (!useJail && engine === 'grok' && (effectiveMcpPath || workspaceMcp.length > 0)) {
    writeGrokMcpConfig(workdirGuest, effectiveMcpPath, workspaceMcp)
  }
  const codexProfileName = (!useJail && engine === 'codex')
    ? writeCodexMcpProfile(codexConfigHome(homeDir || CODEX_HOME_DIR), sessionId, effectiveMcpPath, workspaceMcp)
    : undefined
  const claudeCmd = buildClaudeCommand({
    engine,
    budget,
    effortLevel,
    model,
    resumeSessionId,
    mcpConfigPath: useJail ? jailMcpGuest : effectiveMcpPath,
    disallowedTools: claudeDisallowedTools(workspaceMcp),
    settingsPath: useJail ? undefined : settingsPath,
    codexProfileName,
    grokRulesPath,
  })
  // obj 715532: stdout goes through the redaction filter before it reaches the
  // jsonl, so a secret the model echoes is stored as [REDACTED:<NAME>]. Skipped
  // in jail mode (the filter lives in /tmp/cc-scripts, not mounted there) and
  // with CC_TRANSCRIPT_REDACT=0; the /output read path still redacts both.
  let sink = `>> ${JSON.stringify(jsonlGuest)}`
  if (!useJail && transcriptFilterEnabled()) {
    try {
      const filterPath = installTranscriptFilter(TMUX_SCRIPT_DIR)
      const keys = redactEnvKeysFor(fullEnv).join(',')
      sink = `2>> ${JSON.stringify(logGuest)} | CC_REDACT_ENV_KEYS=${JSON.stringify(keys)} ${JSON.stringify(process.execPath)} ${JSON.stringify(filterPath)} >> ${JSON.stringify(jsonlGuest)}`
    } catch (err) {
      console.warn(`[session-manager] transcript redaction filter unavailable for ${sessionId}:`, (err as Error).message)
    }
  }
  const piped = sink.startsWith('2>>')
  const stderrSink = piped ? '' : ` 2>> ${JSON.stringify(logGuest)}`
  // Official grok CLI takes the prompt as `-p` (not stdin / --prompt-file).
  // obj 901948: agy takes the prompt as `-p=<text>` too, and a long brief is
  // handed over as a file (one argv string is capped at 128 KiB).
  const runLine = engine === 'grok'
    ? `${claudeCmd} -p "$(cat ${JSON.stringify(promptFileGuest)})" ${sink}${stderrSink}`
    : engine === 'antigravity'
      ? antigravityRunLine(claudeCmd, promptFileGuest, sink, stderrSink)
      : `${claudeCmd} < ${JSON.stringify(promptFileGuest)} ${sink}${stderrSink}`
  if (resumeSessionId) {
    console.log(`[session-manager] Resume spawn for ${sessionId}: ${claudeCmd}`)
  }
  // obj 718944: with a session-trust flag on, the worker must not inherit the
  // server's JWT signing key from the tmux server env (it could mint an owner
  // cookie and forge the VERIFIED sender stamp). buildSpawnEnv sets the marker.
  const unsetSigning = env.CC_STRIP_SIGNING_SECRETS === '1' ? '\nunset JWT_SECRET CC_JWT_SECRET' : ''
  // obj 901330: a scoped bot must not inherit withheld store keys from the tmux server env.
  const unsetWithheld = withheldUnsetLine(fullEnv)
  // obj 901974: tmux mode inherits the tmux server env (every store key the
  // server hydrated at boot). A reviewer wrapper drops all of them, and every
  // inherited secret- or connection-string-shaped name, before its own exports.
  // Jail mode needs none of this: the jail env is exactly the --env-file.
  const unsetReviewer = reviewerEnv && !useJail ? `\n${reviewerUnsetLines(secretStoreKeyNames())}` : ''
  fs.writeFileSync(scriptFile, `#!/bin/bash
unset ANTHROPIC_API_KEY ANTHROPIC_AUTH_TOKEN OPENAI_API_KEY GEMINI_API_KEY GOOGLE_API_KEY XAI_API_KEY GROK_CODE_XAI_API_KEY${unsetSigning}${unsetWithheld}
unset CARD_BROWSER_CF_ACCESS_CLIENT_ID CARD_BROWSER_CF_ACCESS_CLIENT_SECRET
# obj 901743 (issue #136): connector credentials are brokered by the host, never
# held by the session. A tmux server env that carries the server's own copies
# must not hand them on.
unset ${CONNECTOR_CREDENTIAL_ENV.join(' ')}
for __cc_v in $(compgen -e); do case "$__cc_v" in ${MCP_TOKEN_ENV_PREFIX}*) unset "$__cc_v" ;; esac; done; unset __cc_v
# D2 (obj 900540): the secrets-store KEK is the server's alone. A tmux server
# started from a container env that still carries the legacy SECRETS_MASTER_KEY
# must not hand it to a session.
unset SECRETS_MASTER_KEY SECRETS_KEK_FILE SECRETS_KEK_PROVIDER${unsetReviewer}
# Run session work at lower CPU priority so heavy concurrent sessions don't
# starve the control plane — the Node web server + state-poller stay at nice 0
# and the UI keeps responding. Self-renice (raising OWN niceness) needs no
# privilege; the container lacks CAP_SYS_NICE so negative nice is unavailable
# anyway. claude and every subagent it spawns inherit this niceness. (2026-06-22:
# 7 concurrent sessions pegged the 8-core box at load ~40 and the site crawled.)
renice -n 15 -p $$ >/dev/null 2>&1 || true
${envExports}
# Newer-CLI override (2026-09-23, obj 712520). The image's /usr/local/bin/claude is
# only refreshed by a full container rebuild, which kills every live tmux session —
# so a CLI too old for the registry's default model would otherwise be unfixable
# without an outage. If a newer copy has been installed into CC_CLI_BIN_DIR (a
# ccuser-writable dir on the persistent /app/data volume), put it ahead of the
# image's copy. Guarded on the binary actually existing, so this is a no-op in jail
# mode (where /app/data is not mounted) and on a freshly rebuilt image.
CC_CLI_BIN_DIR=${JSON.stringify(cliBinDir)}
if [ -x "$CC_CLI_BIN_DIR/claude" ]; then export PATH="$CC_CLI_BIN_DIR:$PATH"; fi
${buildWorkdirGuard({
  workdirGuest: JSON.stringify(workdirGuest),
  logGuest: JSON.stringify(logGuest),
  jsonlGuest: JSON.stringify(jsonlGuest),
  sessionId,
})}${useJail && testToolingGuest ? reviewerTestToolingPreStep({
  scriptGuest: testToolingGuest,
  logGuest,
  checkoutGuest: `${JAIL_HOME_PATH}/review-checkout`,
  target: opts.reviewerTestTooling?.target ?? null,
}) : ''}
echo "[wrapper] Prompt file size: $(wc -c < ${JSON.stringify(promptFileGuest)})" >> ${JSON.stringify(logGuest)}
${runLine}
EXIT_CODE=${piped ? '${PIPESTATUS[0]}' : '$?'}
rm -f ${JSON.stringify(promptFileGuest)} ${JSON.stringify(scriptFileGuest)}${testToolingGuest ? ` ${JSON.stringify(testToolingGuest)}` : ''}${useJail ? ` ${JSON.stringify(`${scriptDirGuest}/${sessionId}.env`)}` : ''} 2>/dev/null || true
exit $EXIT_CODE
`)
  // obj 900038: the wrapper contains `export KEY='value'` for every injected
  // secret. In jail mode only the jail uid may read it (0600 - bash does not
  // need +x for `bash <file>`). obj 901743: tmux mode is 0700 too (was 0777,
  // which let every account on the host read every session's secrets), owned
  // by ccuser, the account `runuser -u ccuser -- bash <file>` runs it as.
  if (useJail) applyJailOwnership(scriptFile, 'jail-read')
  else secureTmuxWrapper(scriptFile)

  // Record the spawn-segment boundary BEFORE this spawn's wrapper appends to the
  // jsonl, so the death-scan attributes rate limits only to events from THIS
  // segment — not a prior account's events left in the shared jsonl by auto-resume.
  let priorLineCount = 0
  try { priorLineCount = readTranscriptSync(jsonlPath, 'utf-8').split('\n').filter(l => l.trim()).length } catch {}
  spawnSegmentOffset.set(sessionId, priorLineCount)

  if (useJail) {
    // ── SESSION_ISOLATION=docker ──
    // tmux runs INSIDE the jail (PRD §6.3); the control plane keeps docker.sock
    // and attaches with `docker exec -it … tmux attach-session`. FAIL-CLOSED:
    // createSessionJailSync throws on any docker failure and there is NO catch
    // here that falls back to the unsandboxed `tmux new-session` below.
    try { execSync(`docker rm -f ${jailName(objectiveId!)} 2>/dev/null`, { timeout: 15000 }) } catch {}
    if (jailWorkspace!.scratch) {
      ensureJailScratchDir(String(objectiveId!))
      console.log(
        `[session-jail] obj ${objectiveId} has no worktree and workdir ${JSON.stringify(workdir)} is not bindable ` +
        `(${jailWorkspace!.reason}) - mounting per-card scratch ${jailWorkspace!.source} at ${JAIL_WORKSPACE_PATH}.`,
      )
    }
    // obj 902436: a seat login the jail uid cannot read (the Antigravity seat's
    // ~/.gemini is app-user owned, 0700/0600) is bound as a per-card copy handed
    // to the jail uid, staged here after the old jail is gone. Throws (fail
    // closed) when the seat's login dir is missing.
    const jailSeatMount = seatMount?.copyForJailUser
      ? stageSeatLoginForJail({ objectiveId: objectiveId!, sessionId, mount: seatMount }).mount
      : seatMount ? { source: seatMount.source, target: seatMount.target } : undefined
    // obj 900113: on a shared jail network, `localhost:3002` must reach the app.
    const jailNetwork = resolveJailNetwork()
    // obj 900402: optional CLAUDE_CODE_TMPDIR on the disk-backed jail HOME.
    const jailClaudeTmpdir = resolveJailClaudeTmpdir()
    const jailOpts: Parameters<typeof createSessionJailSync>[0] = {
      objectiveId: objectiveId!,
      sessionId,
      worktreePath: jailWorkspace!.source,
      homePath: jailHomeHost,
      env: fullEnv,
      envFilePath: path.join(scriptDirHost, `${sessionId}.env`),
      // obj 901029/901075: a worker given the browser runs the browser image under
      // the browser seccomp profile; a refused one keeps the stock image (no Chromium).
      image: browserPlan?.jail?.image ?? jailImage(),
      seccompProfile: browserPlan?.jail?.seccompProfile,
      seatMount: jailSeatMount,
      network: jailNetwork || undefined,
      claudeTmpdir: jailClaudeTmpdir || undefined,
      gitMount: jailGitMount,
      command: [
        'bash', '-lc',
        buildJailClaudeTmpdirPrefix(jailClaudeTmpdir) +
        (jailNetwork ? buildJailCcForwarderPrefix(resolveJailCcUpstream()) : '') +
        (browserPlan?.jail?.guardPrefix ?? '') +
        `tmux new-session -d -s ${JSON.stringify(tmuxName)} ${JSON.stringify(`bash ${scriptFileGuest}`)}; ` +
        `while tmux has-session -t ${JSON.stringify(tmuxName)} 2>/dev/null; do sleep 5; done`,
      ],
    }
    let handle: ReturnType<typeof createSessionJailSync>
    try {
      handle = createSessionJailSync(jailOpts)
    } catch (err) {
      // obj 901075: fail SOFT on the browser, never on the card. If docker would
      // not start the browser jail (image pulled out from under us, seccomp
      // profile rejected by this daemon, …), re-plan this exact spawn on the
      // stock image with no browser and tell the worker why. Any other jail
      // failure — or a failure of that retry — still throws (fail closed).
      if (!browserPlan) throw err
      dropEnvFile(path.join(scriptDirHost, `${sessionId}.env`))
      // Keep docker's own words, not createSessionJailSync's fail-closed preamble.
      const why = String((err as Error)?.message ?? err).replace(/^session-jail: docker run failed[^]*?\(SESSION_ISOLATION=docker\)\.\s*/, '').split('\n')[0].slice(0, 160)
      const reason = `the browser jail would not start (${why}); this card runs in the stock jail without a browser`
      console.warn(`[card-browser] session ${sessionId}: ${reason}`)
      return spawnInTmux({ ...opts, cardBrowser: false, browserFallbackReason: reason })
    }
    // obj 900038: `--env-file` is consumed once, synchronously, by the daemon
    // at container-create time; the running container reads its env from its own
    // config. The file has no reason to outlive this call, and it was the single
    // largest plaintext-credential exposure on the host.
    dropEnvFile(path.join(scriptDirHost, `${sessionId}.env`))

    // Point the caller's canonical transcript paths at the jail-visible files so
    // every existing reader keeps working without a third mount.
    linkTranscript(jsonlPath, path.join(scriptDirHost, `${sessionId}.jsonl`))
    linkTranscript(logPath, path.join(scriptDirHost, `${sessionId}.log`))
    console.log(
      `[session-jail] ${handle.containerName} (${handle.containerId}) up for session ${sessionId}; ` +
      `attach: ${handle.attach()}`,
    )
    return tmuxName
  }

  // Spawn tmux session as ccuser running the wrapper script
  // Kill any stale tmux session with the same name before spawning (prevents
  // "duplicate session" crash when a follow-up races with a dying process).
  try { execSync(`tmux kill-session -t '${tmuxName}' 2>/dev/null`, { timeout: 5000 }) } catch {}
  execSync(
    `tmux new-session -d -s '${tmuxName}' 'runuser -u ccuser -- bash ${scriptFile}'`,
    { timeout: 10000 }
  )

  return tmuxName
}
