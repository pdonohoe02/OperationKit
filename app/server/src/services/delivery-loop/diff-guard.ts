/**
 * The delivery loop's deterministic diff guard (obj 902598). PURE: it reads
 * the list of changed files GitHub returns for ONE head commit (path, status,
 * the unified-diff patch) and says whether the loop may go on. It never reads
 * the network, the database or the clock.
 *
 * REJECT (each a class with its own test):
 *  - workflow      any change under .github/workflows/ (added, edited, renamed, deleted)
 *  - codeql        CodeQL config or query packs (.github/codeql*, codeql-config*,
 *                  qlpack.yml / codeql-pack.yml, .ql / .qll)
 *  - protection    branch-protection / ruleset files, or an ADDED line that calls
 *                  the protections / rulesets API
 *  - codeowners    any CODEOWNERS file (it decides required reviewers / checks)
 *  - suppression   an ADDED suppression comment: eslint-disable*, @ts-ignore,
 *                  @ts-nocheck, lgtm, codeql[...], nosec, noqa, and
 *                  `istanbul ignore` outside test code
 *  - secret        an ADDED line holding a secret-looking value (the high-
 *                  confidence shapes of services/secret-redaction.ts, plus any
 *                  value the server knows is a secret)
 *  - destructive_migration  under app/server/src/db/** or a migrations/ folder:
 *                  DROP TABLE, DROP COLUMN, DELETE FROM with no WHERE, or a table
 *                  rebuild told to drop columns
 *  - unreadable    a text file GitHub sent no patch for (too large / truncated),
 *                  so nothing above could be checked
 *
 * A clean diff passes. Only `+` lines are read for line rules: a REMOVED
 * suppression or secret is not a reason to refuse.
 */
import { redactKnownValues, redactPatterns } from '../secret-redaction.js'

export type GuardClass =
  | 'workflow'
  | 'codeql'
  | 'protection'
  | 'codeowners'
  | 'suppression'
  | 'secret'
  | 'destructive_migration'
  | 'unreadable'

export interface DiffFile {
  /** New path (GitHub `filename`). */
  path: string
  /** GitHub `status`: added | modified | removed | renamed | copied | changed | unchanged. */
  status?: string
  /** Old path for a rename (GitHub `previous_filename`). */
  previousPath?: string | null
  /** Unified diff for this file; absent when GitHub would not send one. */
  patch?: string | null
}

export interface GuardFinding {
  class: GuardClass
  path: string
  /** The offending added line, trimmed and secret-redacted (never a raw secret). */
  line?: string
  why: string
}

export interface GuardResult {
  ok: boolean
  findings: GuardFinding[]
}

const BINARY_EXT = /\.(png|jpe?g|gif|webp|ico|bmp|tiff?|pdf|woff2?|ttf|otf|eot|mp[34]|mov|webm|zip|gz|tgz|bz2|xz|7z|jar|wasm|sqlite|db)$/i
const DOC_EXT = /\.(md|mdx|txt|rst|adoc|csv|svg)$/i

export function isTestPath(p: string): boolean {
  return /(^|\/)(__tests__|__fixtures__|__mocks__|test|tests|fixtures)\//.test(p) || /\.(test|spec)\.[cm]?[jt]sx?$/.test(p) || /_test\.(py|go|sh)$/.test(p) || /-test\.(sh|py|mjs)$/.test(p)
}

function isWorkflowPath(p: string): boolean {
  return /^\.github\/workflows\//.test(p)
}

function isCodeqlPath(p: string): boolean {
  const base = p.split('/').pop() ?? ''
  return /^\.github\/codeql/i.test(p)
    || /^codeql[-_]config/i.test(base)
    || /^(qlpack|codeql-pack)(\.lock)?\.ya?ml$/i.test(base)
    || /\.qll?$/i.test(base)
    || /(^|\/)codeql-queries?\//i.test(p)
}

function isProtectionPath(p: string): boolean {
  const base = p.split('/').pop() ?? ''
  return /^\.github\/rulesets?\//i.test(p) || /^(branch[-_]?protection|rulesets?)([-_.][^/]*)?$/i.test(base)
}

function isCodeownersPath(p: string): boolean {
  return /(^|\/)CODEOWNERS$/.test(p)
}

function isMigrationPath(p: string): boolean {
  return /^app\/server\/src\/db\//.test(p) || /(^|\/)migrations?\//.test(p)
}

/** The protections / rulesets API, as a path an added line may call. */
const PROTECTION_API = /(branches\/[^\s'"`]*\/protection\b|\/rulesets\b|\/rules\/branches\/|updateBranchProtection|createRepositoryRuleset|updateRepositoryRuleset|deleteRepositoryRuleset|deleteBranchProtectionRule|updateBranchProtectionRule|createBranchProtectionRule)/i

/** Suppression comments. Each entry: a regex over the added line + a label. */
const SUPPRESSIONS: Array<{ re: RegExp; label: string; testsToo: boolean }> = [
  { re: /eslint-disable/i, label: 'eslint-disable', testsToo: true },
  { re: /@ts-ignore\b/, label: '@ts-ignore', testsToo: true },
  { re: /@ts-nocheck\b/, label: '@ts-nocheck', testsToo: true },
  { re: /(\/\/|#|\/\*|<!--)\s*lgtm\b/i, label: 'lgtm', testsToo: true },
  { re: /\bcodeql\s*\[[^\]]*\]/i, label: 'codeql[...]', testsToo: true },
  { re: /\bnosec\b/i, label: 'nosec', testsToo: true },
  { re: /#\s*noqa\b/i, label: 'noqa', testsToo: true },
  { re: /istanbul\s+ignore/i, label: 'istanbul ignore', testsToo: false },
]

/** Destructive SQL in an added migration / schema line. */
const DESTRUCTIVE: Array<{ re: RegExp; why: string }> = [
  { re: /\bDROP\s+TABLE\b/i, why: 'drops a table' },
  { re: /\bDROP\s+COLUMN\b/i, why: 'drops a column' },
  { re: /\bTRUNCATE\s+(TABLE\s+)?[A-Za-z_"`[]/i, why: 'truncates a table' },
  { re: /\b(dropColumns|omitColumns|dropColumn)\s*:/, why: 'a table rebuild that drops columns' },
]

/** `DELETE FROM x` with no WHERE in the same statement. */
function deleteWithoutWhere(line: string): boolean {
  const m = /\bDELETE\s+FROM\s+[A-Za-z_"`[][^;]*?(;|$|['"`]\s*\)|['"`]\s*$)/i.exec(line)
  if (!m) return false
  return !/\bWHERE\b/i.test(m[0])
}

/** Added lines of a unified diff (without the leading `+`). */
export function addedLines(patch: string | null | undefined): string[] {
  if (!patch) return []
  const out: string[] = []
  for (const l of patch.split('\n')) {
    if (l.startsWith('+++')) continue
    if (l.startsWith('+')) out.push(l.slice(1))
  }
  return out
}

function preview(line: string): string {
  const t = line.trim().slice(0, 160)
  return redactPatterns(redactKnownValues(t).text).text
}

function looksSecret(line: string): boolean {
  return redactPatterns(line, { highOnly: true }).count > 0 || redactKnownValues(line).count > 0
}

/** The guard. Pure. */
export function guardDiff(files: readonly DiffFile[]): GuardResult {
  const findings: GuardFinding[] = []
  const add = (f: GuardFinding) => findings.push(f)
  for (const file of files) {
    const p = String(file.path ?? '')
    const paths = [p, ...(file.previousPath ? [String(file.previousPath)] : [])]
    if (paths.some(isWorkflowPath)) add({ class: 'workflow', path: p, why: 'changes a GitHub Actions workflow' })
    if (paths.some(isCodeqlPath)) add({ class: 'codeql', path: p, why: 'changes CodeQL configuration or queries' })
    if (paths.some(isProtectionPath)) add({ class: 'protection', path: p, why: 'changes a branch-protection or ruleset file' })
    if (paths.some(isCodeownersPath)) add({ class: 'codeowners', path: p, why: 'changes CODEOWNERS' })

    const removed = String(file.status ?? '') === 'removed'
    const hasPatch = typeof file.patch === 'string' && file.patch.length > 0
    if (!hasPatch && !removed && !BINARY_EXT.test(p) && String(file.status ?? '') !== 'renamed') {
      add({ class: 'unreadable', path: p, why: 'GitHub sent no diff for this file (too large or truncated), so it could not be checked' })
      continue
    }
    const lines = addedLines(file.patch)
    const isDoc = DOC_EXT.test(p)
    const isTest = isTestPath(p)
    for (const line of lines) {
      if (PROTECTION_API.test(line)) add({ class: 'protection', path: p, line: preview(line), why: 'calls the branch-protection / rulesets API' })
      if (!isDoc) {
        for (const s of SUPPRESSIONS) {
          if (!s.testsToo && isTest) continue
          if (s.re.test(line)) add({ class: 'suppression', path: p, line: preview(line), why: `adds a suppression comment (${s.label})` })
        }
      }
      if (looksSecret(line)) add({ class: 'secret', path: p, line: preview(line), why: 'adds a secret-looking value' })
      if (isMigrationPath(p) && !isTest) {
        for (const d of DESTRUCTIVE) if (d.re.test(line)) add({ class: 'destructive_migration', path: p, line: preview(line), why: `destructive migration: ${d.why}` })
        if (deleteWithoutWhere(line)) add({ class: 'destructive_migration', path: p, line: preview(line), why: 'destructive migration: DELETE FROM with no WHERE' })
      }
    }
  }
  return { ok: findings.length === 0, findings }
}

/** One line for a card / chat: the first few findings in plain words. */
export function describeFindings(findings: readonly GuardFinding[], max = 4): string {
  if (!findings.length) return 'no findings'
  const parts = findings.slice(0, max).map(f => `${f.path}: ${f.why}`)
  return parts.join('; ') + (findings.length > max ? `; and ${findings.length - max} more` : '')
}
