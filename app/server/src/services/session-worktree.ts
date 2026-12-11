/**
 * Git worktree isolation — extracted from session-manager.ts (behavior frozen).
 * HARD RULE: project-scoped sessions edit /tmp/cc-worktree-{id}/, never the live checkout.
 */
import { execFileSync } from 'child_process'
import fs from 'fs'
import path from 'path'
import type { Objective } from '@operationkit/shared'
import { getDb } from '../db/index.js'
import { resolveWorkdir } from './prompt-builder.js'
import { deriveBranchName } from './branch-scope.js'
import { TMUX_SCRIPT_DIR } from './session-tmux.js'
import { bestEffortFetch, resolveGitFetchToken } from './repo-git-auth.js'
import { resolveIsolationMode } from './session-jail.js'
import { JAIL_UID, JAIL_GID } from './jail-workspace.js'
import { repairWorktreePointer, resolveCommonDir, staleWorktreePath } from './worktree-gitdir.js'
import { worktreePathForObjective } from '../lib/worktree-real-changes.js'

export type WorktreeIsolation = { projectDir: string; worktreePath: string; sessionId: string }

/**
 * Compute worktree isolation guard for a session, or undefined if this session
 * isn't isolated. As of obj 1059, isolation applies to EVERY project-scoped
 * session — PR objectives, bugs, AND task workers. `create_pr` no longer gates
 * isolation (it only governs how the branch integrates back: own PR vs merge
 * into a parent's PR). A session with no linked project edits its agent/home
 * workdir and is not isolated.
 */
export function computeIsolation(objective: Objective, sessionId: string): WorktreeIsolation | undefined {
  if (!objective.project) return undefined
  const projectDir = resolveWorkdir(objective)
  if (!projectDir || !projectDir.startsWith('/')) return undefined
  // Only isolate when the resolved workdir is an actual project checkout under
  // the protected projects root — never when resolveWorkdir fell back to HOME or
  // an agent dir (those carry no live-checkout hazard and must stay editable).
  if (!projectDir.startsWith(PROTECTED_PROJECTS_ROOT + '/') && projectDir !== PROTECTED_PROJECTS_ROOT) {
    return undefined
  }
  return {
    projectDir: projectDir.replace(/\/+$/, ''),
    worktreePath: worktreePathForObjective(objective),
    sessionId,
  }
}

// The bind-mounted root that hosts every live project checkout. Editing anything
// under here that is NOT the session's own worktree is the obj-841 hazard.
const PROTECTED_PROJECTS_ROOT = '/home/operator/projects'

/**
 * Resolve the base ref a session's worktree should branch from. Children of a
 * PR-building parent branch off the PARENT's branch so their work converges into
 * the parent's single PR (Decision #4, obj 1059); everything else branches off
 * the latest origin/main. Falls back to HEAD when origin/main is unavailable.
 */
export function resolveWorktreeBase(objective: Objective, projectDir: string): string {
  try {
    if (objective.parent_id != null) {
      const parent = getDb()
        .prepare('SELECT id, title, project, create_pr, branch_name, parent_id FROM objectives WHERE id = ?')
        .get(objective.parent_id) as Objective | undefined
      if (parent && parent.create_pr && parent.project) {
        const parentBranch = deriveBranchName(parent)
        if (parentBranch) {
          // Use the parent branch only if it actually exists (parent spawned first).
          try {
            execFileSync('git', ['-C', projectDir, 'rev-parse', '--verify', '--quiet', parentBranch], { timeout: 5000, stdio: 'pipe' })
            return parentBranch
          } catch {
            // Parent branch not created yet — fall through to origin/main.
          }
        }
      }
    }
  } catch {}
  try {
    execFileSync('git', ['-C', projectDir, 'rev-parse', '--verify', '--quiet', 'origin/main'], { timeout: 5000, stdio: 'pipe' })
    return 'origin/main'
  } catch {
    return 'HEAD'
  }
}

/**
 * Create (idempotently) the per-session git worktree for an isolated session.
 * The worktree is created server-side BEFORE spawn so the session's shell starts
 * INSIDE it — the live checkout is never the cwd. Returns the worktree path, or
 * null if creation failed (caller falls back to a non-isolated spawn rather than
 * blocking work entirely).
 *
 * Idempotent: reuse on resume (worktree dir already present), reuse a branch that
 * already exists (PR reopened), and self-heal a stale registration.
 */
/**
 * Whether `gitDir` is a per-worktree PRIVATE administrative gitdir (safe to
 * chown to the session user) rather than the repo's SHARED common .git dir.
 * `git worktree add` puts each worktree's index/HEAD/logs under
 * `<repo>/.git/worktrees/<name>/`; that path is private to one worktree and must
 * be writable by the ccuser session so it can commit. The shared `<repo>/.git`
 * (no `/worktrees/` segment) must NEVER be chowned — that would hand the whole
 * repository to ccuser. Pure + exported for unit testing the safety invariant.
 */
export function isPrivateWorktreeGitDir(gitDir: string | null | undefined): boolean {
  return !!gitDir && gitDir.includes('/worktrees/')
}

/**
 * Which OS identity a freshly-created worktree must be handed to so the
 * session can actually write to it, as a `chown`-ready `uid:gid` string.
 *
 * obj 900510 root cause: `ensureWorktree` used to chown unconditionally to the
 * literal `ccuser:ccuser` OS account — correct for tmux-mode sessions (which
 * run `runuser -u ccuser`), but WRONG whenever `SESSION_ISOLATION=docker`: a
 * jailed session's worktree is bind-mounted into a sibling container that runs
 * as `JAIL_UID:JAIL_GID` (default 1000:1000, see jail-workspace.ts), a
 * different OS identity than `ccuser`. `resolveJailWorkspace`'s `worktree`
 * branch (jail-workspace.ts:138-140) hands that bind source straight through
 * with NO ownership fix — unlike its own `scratch` branch, which calls
 * `applyJailOwnership`. The jail uid then gets `Permission denied` on every
 * Edit/Write inside `/workspace`, so the worker makes zero tool calls, racks
 * up zero tokens, and the session dies in seconds with an empty transcript —
 * the exact "worktree owned by a different user than the worker process"
 * symptom #900499 hit and worked around with a throwaway /tmp clone.
 * Pure + exported for unit testing; depends only on process.env so it needs no
 * I/O.
 */
export function resolveWorktreeChownTarget(env: NodeJS.ProcessEnv = process.env): string {
  return resolveIsolationMode(env) === 'docker' ? `${JAIL_UID}:${JAIL_GID}` : 'ccuser:ccuser'
}

/**
 * `chown -R <owner> <dir>` with no shell (obj 902541): the owner comes from env
 * and the path from git, so neither is ever parsed by a shell. Best effort, like
 * the old `2>/dev/null || true`: a failure returns false.
 */
export function chownTree(owner: string, dir: string): boolean {
  try {
    execFileSync('chown', ['-R', owner, dir], { timeout: 10000, stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

/**
 * Whether `dir` is the working tree of a git repository. obj 1451: ensureWorktree
 * must refuse to run `git worktree` against a non-repo (e.g. the bare projects
 * root). Cheap `.git` check first (covers both a `.git` dir and a worktree's
 * `.git` pointer file); falls back to `rev-parse` for unusual layouts.
 */
export function isGitRepo(dir: string): boolean {
  try {
    if (fs.existsSync(path.join(dir, '.git'))) return true
    return (
      execFileSync('git', ['-C', dir, 'rev-parse', '--is-inside-work-tree'], {
        timeout: 5000,
        stdio: ['pipe', 'pipe', 'pipe'],
      })
        .toString()
        .trim() === 'true'
    )
  } catch {
    return false
  }
}

export type ExistingWorktreeVerdict =
  | { action: 'ok'; adminDir: string }
  | { action: 'repaired'; adminDir: string; was: string }
  | { action: 'cleared' }
  | { action: 'moved-aside'; movedTo: string; reason: string; detail: string }

/**
 * obj 900829 — the session-start guard. Decide what to do with a directory
 * already sitting at `worktreePath` BEFORE it is handed to a card:
 *   - valid pointer             → 'ok' (reuse)
 *   - stale pointer, repo still has this worktree registered → rewrite it, 'repaired'
 *   - dir with no `.git` at all → removed, 'cleared' (historical behaviour)
 *   - anything else (admin dir pruned, `.git` is a directory, wrong repo)
 *     → renamed to `<path>.stale-<ts>` so uncommitted edits survive, 'moved-aside'
 * The caller recreates the worktree for the last two. Never runs git inside the
 * worktree (session-controlled); only fs reads + the trusted project checkout.
 */
export function validateExistingWorktree(
  worktreePath: string,
  projectDir: string,
  now: Date = new Date(),
): ExistingWorktreeVerdict {
  const commonDir = resolveCommonDir(projectDir)
  const r = repairWorktreePointer(worktreePath, commonDir)
  if (r.action === 'ok') return { action: 'ok', adminDir: r.adminDir }
  if (r.action === 'repaired') return { action: 'repaired', adminDir: r.adminDir, was: r.was }
  if (r.reason === 'missing') {
    fs.rmSync(worktreePath, { recursive: true, force: true })
    return { action: 'cleared' }
  }
  const movedTo = staleWorktreePath(worktreePath, now)
  fs.renameSync(worktreePath, movedTo)
  return { action: 'moved-aside', movedTo, reason: r.reason, detail: r.detail }
}

/** Set branch.<name>.remote/merge in the project config (best-effort, idempotent). */
export function presetBranchUpstream(projectDir: string, branchName: string): void {
  try {
    const remotes = execFileSync('git', ['-C', projectDir, 'remote'], { timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] }).toString().split('\n')
    if (!remotes.map(r => r.trim()).includes('origin')) return
    execFileSync('git', ['-C', projectDir, 'config', `branch.${branchName}.remote`, 'origin'], { timeout: 5000, stdio: 'ignore' })
    execFileSync('git', ['-C', projectDir, 'config', `branch.${branchName}.merge`, `refs/heads/${branchName}`], { timeout: 5000, stdio: 'ignore' })
  } catch (e) {
    console.warn(`[session-manager] could not preset upstream for ${branchName}: ${e instanceof Error ? e.message : e}`)
  }
}

export type GitConfigRunner = (args: string[]) => string

const runGitConfig: GitConfigRunner = (args) =>
  execFileSync('git', args, { timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] }).toString()

/**
 * Trust ONE project checkout for root's git (obj 902465). The server runs git
 * as root on operator-owned repos, which git refuses as "dubious ownership"
 * unless the path is listed in `safe.directory`. This used to append the
 * wildcard `'*'` on every spawn, which also trusted every session-written
 * worktree. Now: the exact project path, added once. Card worktrees are never
 * listed — control-plane git there goes through session-git, which pins its
 * git dir and ignores global config. Best-effort; returns false on failure.
 */
export function ensureProjectSafeDirectory(projectDir: string, git: GitConfigRunner = runGitConfig): boolean {
  if (!projectDir || !path.isAbsolute(projectDir) || /[\n\r]/.test(projectDir)) return false
  let current: string[] = []
  try {
    current = git(['config', '--global', '--get-all', 'safe.directory']).split('\n').map(l => l.trim())
  } catch { /* exit 1 = no entries yet */ }
  if (current.includes(projectDir)) return true
  try {
    git(['config', '--global', '--add', 'safe.directory', projectDir])
    return true
  } catch {
    return false
  }
}

// obj 902556 — the reason the most recent ensureWorktree() call for an
// objective failed, keyed by objective id. ensureWorktree used to log the real
// git error (a stale pointer, a branch already checked out in ANOTHER
// worktree, a permission error, …) with console.error and return bare `null`;
// every caller then threw a generic "ensureWorktree failed" message with no
// hint of WHY, which is also what reaches the unanswered-followup give-up text
// the owner actually reads. Read once by the caller right after a null return;
// cleared at the top of every call so a stale reason never outlives the
// objective's next (possibly successful) attempt.
const worktreeFailureReasons = new Map<number, string>()

/** The git/fs error from the most recent failed `ensureWorktree()` call for this
 * objective, or null when the last call hasn't failed (or hasn't run). */
export function ensureWorktreeFailureReason(objectiveId: number): string | null {
  return worktreeFailureReasons.get(objectiveId) ?? null
}

/** Collapse to one line so the reason survives `noteRetryError`'s first-line-only cut. */
function squashOneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

// obj 902606 (client issue #12) — what the most recent ensureWorktree() call
// for an objective branched from: the base ref, its commit, and whether the
// fetch before it worked. A card once started from a main 46 minutes old and
// missed a merged PR; the fetch failure was silent. The caller (startSession)
// writes this to the session log + activity_log and puts one line in front of
// the worker. Cleared at the top of every call; a reused worktree records nothing.
export interface WorktreeBaseInfo {
  /** The ref the branch was cut from (origin/main, a parent branch, HEAD), or the existing branch when it was reattached. */
  base_ref: string
  /** Full commit sha of base_ref at creation time; null when it could not be read. */
  base_sha: string | null
  /** Whether the fetch right before branching succeeded. */
  fetched: boolean
  /** ISO time of a successful fetch; null when it failed. */
  fetched_at: string | null
  /** The card's branch already existed and was attached as-is (not cut from base_ref now). */
  branch_existed: boolean
}
const worktreeBaseInfos = new Map<number, WorktreeBaseInfo>()

/** Base ref / sha / fetch status of the most recent successful ensureWorktree() that CREATED a worktree for this objective. */
export function worktreeBaseInfo(objectiveId: number): WorktreeBaseInfo | null {
  return worktreeBaseInfos.get(objectiveId) ?? null
}

/** One prompt line naming the base commit; a failed fetch adds the stale-base warning. Pure. */
export function worktreeBasePromptLine(info: WorktreeBaseInfo): string {
  const sha = info.base_sha ? info.base_sha.slice(0, 12) : 'an unreadable commit'
  const head = info.branch_existed
    ? `Your branch already existed and was reattached as-is (at ${sha}).`
    : `You started from ${info.base_ref} at ${sha}`
  if (info.fetched) {
    const when = info.fetched_at ? `${info.fetched_at.slice(0, 16).replace('T', ' ')} UTC` : 'just now'
    return info.branch_existed ? `${head} origin was fetched ${when}.` : `${head} (fetched ${when}).`
  }
  return `${info.branch_existed ? head : `${head}.`} WARNING: fetch failed, base may be stale: run git fetch first and check what origin/main has that you do not (git log --oneline HEAD..origin/main).`
}

function revParseOrNull(projectDir: string, ref: string): string | null {
  try {
    const out = execFileSync('git', ['-C', projectDir, 'rev-parse', '--verify', '--quiet', `${ref}^{commit}`], { timeout: 5000, stdio: 'pipe' })
    const sha = out.toString().trim()
    return /^[0-9a-f]{40,64}$/.test(sha) ? sha : null
  } catch {
    return null
  }
}

export function ensureWorktree(objective: Objective, branchName: string): string | null {
  const projectDir = resolveWorkdir(objective).replace(/\/+$/, '')
  // Root operates on operator-owned repos below: trust THIS checkout (only).
  ensureProjectSafeDirectory(projectDir)
  const worktreePath = `/tmp/cc-worktree-${objective.id}`
  worktreeFailureReasons.delete(objective.id)
  worktreeBaseInfos.delete(objective.id)
  try {
    // obj 1451 — refuse to operate on a non-repo. resolveWorkdir already fails
    // closed for a project-linked objective that maps to nothing, but if it ever
    // resolves to a directory that is not a git repository, running `git worktree`
    // here would fail and the caller would otherwise fall open into the live tree.
    // Bail with null → the caller fails closed (aborts the spawn).
    if (!isGitRepo(projectDir)) {
      const reason = `resolved workdir "${projectDir}" is not a git repository`
      console.error(
        `[session-manager] ensureWorktree: ${reason} for objective ${objective.id} — refusing to create a worktree (fail-closed; no unguarded spawn).`,
      )
      worktreeFailureReasons.set(objective.id, reason)
      return null
    }
    // Already a worktree (resume / re-spawn) — reuse it, but ONLY if its `.git`
    // pointer actually resolves (obj 900829). This used to be a bare existsSync,
    // so a pointer whose admin dir had been pruned (or rewritten) was handed to
    // the card on every restart and git stayed dead inside it forever.
    if (fs.existsSync(worktreePath)) {
      const verdict = validateExistingWorktree(worktreePath, projectDir)
      if (verdict.action === 'ok') return worktreePath
      if (verdict.action === 'repaired') {
        console.warn(`[session-manager] ensureWorktree: repaired stale .git pointer for objective ${objective.id} (${verdict.was}) -> ${verdict.adminDir}`)
        return worktreePath
      }
      if (verdict.action === 'moved-aside') {
        console.warn(`[session-manager] ensureWorktree: worktree for objective ${objective.id} had an unrecoverable .git pointer (${verdict.reason}: ${verdict.detail}); moved to ${verdict.movedTo} (uncommitted edits preserved there) and recreating on branch ${branchName}.`)
      }
      // 'cleared' / 'moved-aside' → fall through and create a fresh worktree.
    }
    // Best-effort refresh only. The base ref (origin/main, or the parent branch)
    // already exists locally — deploys pull main into the checkout — and the
    // server (root) has no GitHub SSH auth, so `fetch origin` fails here. A fetch
    // failure must NOT abort isolation: that would fail open into the live
    // checkout. Refresh when we can; otherwise proceed on local refs.
    // With a stored GitHub token (owner PAT → workspace integration → server env)
    // the fetch authenticates via a credential-helper script that reads the token
    // from the git child's env — never argv, never the remote URL, never logged.
    // No token → the exact unauthenticated command as before. Never fatal.
    const fetched = bestEffortFetch(projectDir, resolveGitFetchToken(objective), { helperDir: TMUX_SCRIPT_DIR }) === true
    const fetchedAt = fetched ? new Date().toISOString() : null
    execFileSync('git', ['-C', projectDir, 'worktree', 'prune'], { timeout: 10000, stdio: 'pipe' })
    const base = resolveWorktreeBase(objective, projectDir)
    // Does the branch already exist (PR reopened / prior spawn)? If so attach to
    // it; otherwise create it off the resolved base.
    let branchExists = false
    try {
      execFileSync('git', ['-C', projectDir, 'rev-parse', '--verify', '--quiet', branchName], { timeout: 5000, stdio: 'pipe' })
      branchExists = true
    } catch {}
    // obj 902606: read the commit BEFORE `worktree add`, so it is exactly what the branch starts from.
    const baseInfo: WorktreeBaseInfo = branchExists
      ? { base_ref: branchName, base_sha: revParseOrNull(projectDir, branchName), fetched, fetched_at: fetchedAt, branch_existed: true }
      : { base_ref: base, base_sha: revParseOrNull(projectDir, base), fetched, fetched_at: fetchedAt, branch_existed: false }
    if (branchExists) {
      execFileSync('git', ['-C', projectDir, 'worktree', 'add', worktreePath, branchName], { timeout: 20000, stdio: 'pipe' })
    } else {
      execFileSync('git', ['-C', projectDir, 'worktree', 'add', '-b', branchName, worktreePath, base], { timeout: 20000, stdio: 'pipe' })
    }
    worktreeBaseInfos.set(objective.id, baseInfo)
    // obj 900829: record the branch's upstream NOW, from the trusted control
    // plane. A jailed session sees the repo's `config` READ-ONLY (it is where a
    // hook path or core.fsmonitor would be planted), so `git push -u` inside the
    // jail cannot write branch.<name>.* itself. With it pre-set, plain
    // `git push` / `git status` work and `-u` has nothing new to record.
    presetBranchUpstream(projectDir, branchName)
    // Hand the new worktree to ccuser so the session (which runs as ccuser via
    // `runuser -u ccuser`) can actually commit. `git worktree add` runs HERE as
    // root and creates root-owned files in THREE places the session must write,
    // all of which the original single chown missed — leaving the session with
    // `Permission denied` and a silent no-op (zero commits, no PR) that short-
    // circuits the harness loop (obj 1234):
    //   1. the working tree at worktreePath (staging),
    //   2. the private admin gitdir <project>/.git/worktrees/<name>/ — index,
    //      HEAD, logs/HEAD; every `git add`/`commit` writes index.lock here,
    //   3. the BRANCH ref + reflog in the SHARED .git: refs/heads/<branch> and
    //      logs/refs/heads/<branch>; committing on the branch appends the reflog
    //      and rewrites the ref (this is the failure obj 1234 hit even after the
    //      admin gitdir was fixed).
    // We deliberately scope (3) to refs/heads + logs/refs/heads only — NOT all of
    // .git — so objects/config stay root-owned; refs are non-sensitive and every
    // other branch's ref is already ccuser-owned, so this just matches steady
    // state. isPrivateWorktreeGitDir guards (2) from ever hitting the shared dir.
    try {
      const chownTarget = resolveWorktreeChownTarget()
      chownTree(chownTarget, worktreePath)
      const adminGitDir = execFileSync(
        'git', ['-C', worktreePath, 'rev-parse', '--absolute-git-dir'],
        { timeout: 5000, stdio: ['pipe', 'pipe', 'pipe'] },
      ).toString().trim()
      if (isPrivateWorktreeGitDir(adminGitDir)) {
        chownTree(chownTarget, adminGitDir)
      }
      // Shared common .git dir (its refs/heads + reflogs hold the branch the
      // session commits on). --git-common-dir resolves to the real <project>/.git
      // even from inside the worktree, whose own .git is just a pointer file.
      const commonDir = execFileSync(
        'git', ['-C', worktreePath, 'rev-parse', '--git-common-dir'],
        { timeout: 5000, stdio: ['pipe', 'pipe', 'pipe'] },
      ).toString().trim()
      const commonAbs = commonDir && !commonDir.startsWith('/') ? path.resolve(projectDir, commonDir) : commonDir
      if (commonAbs && fs.existsSync(commonAbs)) {
        for (const sub of ['refs/heads', 'logs/refs/heads']) {
          const target = path.join(commonAbs, sub)
          if (fs.existsSync(target)) {
            chownTree(chownTarget, target)
          }
        }
      }
    } catch (e) {
      console.warn(`[session-manager] ensureWorktree: chown step failed for objective ${objective.id} (session may be unable to commit): ${e instanceof Error ? e.message : e}`)
    }
    console.log(`[session-manager] Worktree ready for objective ${objective.id}: ${worktreePath} (branch ${branchName}, base ${base})`)
    return worktreePath
  } catch (err) {
    // obj 902556 — prefer the child process's actual stderr (where `git worktree
    // add` puts "already checked out at <path>", "not a valid branch", …) over
    // execFileSync's own wrapper message, which is often just "Command failed:
    // git …" with no reason. Falls back to the error's message when there is no
    // captured stderr (e.g. a plain fs error).
    const execErr = err as NodeJS.ErrnoException & { stderr?: Buffer | string }
    const stderrText = typeof execErr?.stderr === 'string' ? execErr.stderr : execErr?.stderr?.toString() ?? ''
    const reason = squashOneLine(stderrText.trim() || (err instanceof Error ? err.message : String(err)))
    console.error(`[session-manager] ensureWorktree FAILED for objective ${objective.id}: ${reason}`)
    worktreeFailureReasons.set(objective.id, reason)
    worktreeBaseInfos.delete(objective.id)
    return null
  }
}

// ── PreToolUse worktree guard (obj 1059) ──
// The REAL pre-write block. Server-side stream scanning is post-hoc (it sees the
// edit after it lands); a Claude-CLI PreToolUse hook denies the Edit/Write BEFORE
// the bytes hit disk — verified to fire even under --dangerously-skip-permissions.
// One shared guard script + settings file; the per-session worktree root is passed
// via the CC_WORKTREE_ROOT env var in the wrapper.
const WORKTREE_GUARD_PATH = path.join(TMUX_SCRIPT_DIR, 'worktree-guard.sh')
const WORKTREE_HOOK_SETTINGS_PATH = path.join(TMUX_SCRIPT_DIR, 'worktree-hook-settings.json')

export const WORKTREE_GUARD_SCRIPT = `#!/bin/bash
# obj 1059 — PreToolUse guard. Denies Edit/Write/MultiEdit/NotebookEdit to any
# live project checkout (CC_PROTECTED_ROOT, default /home/operator/projects) that is
# NOT inside this session's worktree (CC_WORKTREE_ROOT). Vault, NOTES, home and
# /tmp are untouched. Reads the tool call JSON on stdin; exit 2 => block (stderr
# is fed back to the model as the denial reason).
WT="\${CC_WORKTREE_ROOT:-}"
PROT="\${CC_PROTECTED_ROOT:-/home/operator/projects}"
[ -z "$WT" ] && exit 0   # not an isolated session — nothing to guard
input=$(cat)
fp=$(printf '%s' "$input" | python3 -c '
import sys, json, os
try:
    d = json.load(sys.stdin)
except Exception:
    print(""); sys.exit(0)
ti = d.get("tool_input") or {}
p = ti.get("file_path") or ti.get("notebook_path") or ""
cwd = d.get("cwd") or os.getcwd()
if p and not os.path.isabs(p):
    p = os.path.join(cwd, p)
print(os.path.abspath(p) if p else "")
' 2>/dev/null)
[ -z "$fp" ] && exit 0
wt="\${WT%/}"; prot="\${PROT%/}"
case "$fp" in
  "$wt"|"$wt"/*) exit 0 ;;
  "$prot"|"$prot"/*)
    echo "[worktree-guard] BLOCKED: $fp is in the live checkout ($prot), outside your worktree ($wt). Edit the copy under $wt instead — live-checkout edits bypass review and crash prod when the worktree is cleaned up." >&2
    exit 2 ;;
  *) exit 0 ;;
esac
`

const WORKTREE_HOOK_SETTINGS = JSON.stringify({
  hooks: {
    PreToolUse: [
      {
        matcher: 'Edit|Write|MultiEdit|NotebookEdit',
        hooks: [{ type: 'command', command: WORKTREE_GUARD_PATH }],
      },
    ],
  },
}, null, 2)

/** Write the shared guard + settings assets (idempotent). Returns the settings path. */
export function ensureWorktreeHookAssets(): string {
  fs.mkdirSync(TMUX_SCRIPT_DIR, { recursive: true })
  fs.writeFileSync(WORKTREE_GUARD_PATH, WORKTREE_GUARD_SCRIPT)
  fs.chmodSync(WORKTREE_GUARD_PATH, 0o755)
  fs.writeFileSync(WORKTREE_HOOK_SETTINGS_PATH, WORKTREE_HOOK_SETTINGS)
  fs.chmodSync(WORKTREE_HOOK_SETTINGS_PATH, 0o644)
  return WORKTREE_HOOK_SETTINGS_PATH
}

const WORKTREE_EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit'])

/** Inspect a stream-json line for edits that violate worktree isolation. */
export function checkWorktreeViolation(line: string, jsonlPath: string, logPath: string, isolation: WorktreeIsolation, timestamp: string) {
  let event: { type?: string; message?: { content?: Array<{ type?: string; name?: string; input?: Record<string, unknown> }> } }
  try {
    event = JSON.parse(line)
  } catch {
    return
  }
  if (event.type !== 'assistant' || !Array.isArray(event.message?.content)) return

  for (const block of event.message!.content!) {
    if (block.type !== 'tool_use' || !block.name || !WORKTREE_EDIT_TOOLS.has(block.name)) continue
    const input = block.input || {}
    const rawPath = String(input.file_path || input.notebook_path || '')
    if (!rawPath) continue
    const absolute = path.isAbsolute(rawPath) ? rawPath : path.resolve(isolation.projectDir, rawPath)
    const insideProject = absolute === isolation.projectDir || absolute.startsWith(isolation.projectDir + '/')
    const insideWorktree = absolute === isolation.worktreePath || absolute.startsWith(isolation.worktreePath + '/')
    if (!insideProject || insideWorktree) continue

    const summary = `[worktree-violation] session=${isolation.sessionId} tool=${block.name} path=${absolute} (worktree=${isolation.worktreePath})`
    console.warn(summary)
    fs.appendFileSync(logPath, `[WARNING] ${summary}\n`)
    const warningEvent = JSON.stringify({
      type: 'warning',
      text: `⚠️ Worktree violation: ${block.name} targeted ${absolute}, which is in the deployed checkout. Move this edit to ${isolation.worktreePath} — edits to the main checkout bypass review and crash prod when the worktree is cleaned up.`,
      timestamp,
    })
    fs.appendFileSync(jsonlPath, warningEvent + '\n')
  }
}
