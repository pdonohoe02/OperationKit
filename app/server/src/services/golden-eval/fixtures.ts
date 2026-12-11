// ── Golden set loader (obj 902573) ───────────────────────────────────────────
// Reads the versioned golden set in src/golden-set/: manifest.json (the set
// version, the ordered case list, the score-drop threshold) and one folder per
// case with case.json plus the text files its prompt pulls in. The set lives
// under src/ (not app/server/fixtures/) because only src/ is bind-mounted into
// the running container, so a new case ships with a normal backend deploy and
// never needs an image rebuild.
//
// Every path a case names must stay inside the golden-set folder: a case file
// cannot pull in an arbitrary file from the server.
import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'

export type GoldenCaseKind = 'review' | 'plan' | 'code_fix' | 'decision_summary'

export type GoldenCheck =
  | { type: 'json_field_equals'; path: string; equals: string[]; label: string; required?: boolean }
  | { type: 'json_array_length'; path: string; min: number; label: string; required?: boolean }
  | { type: 'rubric_quality'; path: string; label: string; required?: boolean }
  | { type: 'criteria_results'; path: string; expect: Record<string, 'pass' | 'fail'>; label: string; required?: boolean }
  | { type: 'heading'; name: string; label: string; required?: boolean }
  | { type: 'contains'; pattern: string; label: string; required?: boolean }
  | { type: 'not_contains'; pattern: string; label: string; required?: boolean }
  | { type: 'max_words'; max: number; label: string; required?: boolean }
  | { type: 'code_block'; label: string; required?: boolean }
  | { type: 'test_passes'; label: string; required?: boolean }

export interface GoldenCase {
  id: string
  kind: GoldenCaseKind
  title: string
  what_it_checks: string
  /** The system prompt, already read from `system` or `system_file`. */
  system: string
  /** The user prompt with every {{NAME}} placeholder filled from `files`. */
  prompt: string
  checks: GoldenCheck[]
  /** A case passes when every required check passes AND score >= min_score. */
  min_score: number
  /** Card text rubricQuality compares a review's rubric against. */
  rubric_card?: { title?: string; description?: string; completion_goal?: string }
  /** code_fix only: the tiny project the patched file is tested in. */
  code_fix?: { project_dir: string; target_file: string; test_file: string }
  /** Absolute path of the case folder. */
  dir: string
}

export interface GoldenSet {
  version: number
  scoreDropThreshold: number
  cases: GoldenCase[]
  dir: string
}

const KINDS: GoldenCaseKind[] = ['review', 'plan', 'code_fix', 'decision_summary']
const CHECK_TYPES = new Set([
  'json_field_equals', 'json_array_length', 'rubric_quality', 'criteria_results', 'heading',
  'contains', 'not_contains', 'max_words', 'code_block', 'test_passes',
])
const ID_RE = /^[a-z0-9][a-z0-9-]{0,60}$/

/** Walk up from this module to the `golden-set` folder (works from src/ and dist/). */
export function resolveGoldenSetDir(override?: string): string {
  if (override) return override
  let dir = path.dirname(fileURLToPath(import.meta.url))
  for (let i = 0; i < 8; i++) {
    const candidate = path.join(dir, 'golden-set')
    if (fs.existsSync(path.join(candidate, 'manifest.json'))) return candidate
    const parent = path.dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  throw new Error('golden-eval: could not find the golden-set folder (src/golden-set/manifest.json)')
}

/** Resolve `rel` against `base` and refuse anything that leaves `root`. */
export function insideRoot(root: string, base: string, rel: string): string {
  const abs = path.resolve(base, rel)
  const r = path.resolve(root)
  if (abs !== r && !abs.startsWith(r + path.sep)) throw new Error(`golden-eval: path "${rel}" leaves the golden-set folder`)
  return abs
}

function str(v: unknown, what: string): string {
  if (typeof v !== 'string' || !v.trim()) throw new Error(`golden-eval: ${what} must be a non-empty string`)
  return v
}

function validateCheck(c: unknown, caseId: string): GoldenCheck {
  const o = c as Record<string, unknown>
  if (!o || typeof o !== 'object' || typeof o.type !== 'string' || !CHECK_TYPES.has(o.type)) {
    throw new Error(`golden-eval: case ${caseId} has an unknown check type ${JSON.stringify(o?.type)}`)
  }
  str(o.label, `case ${caseId} check label`)
  if ((o.type === 'contains' || o.type === 'not_contains') && typeof o.pattern === 'string') {
    new RegExp(o.pattern, 'i') // throws on a bad pattern at load time, not mid-run
  }
  if (o.type === 'json_field_equals' && !Array.isArray(o.equals)) {
    throw new Error(`golden-eval: case ${caseId} json_field_equals needs an "equals" list`)
  }
  return o as unknown as GoldenCheck
}

/** Load and validate the whole set. Throws with a plain reason on any bad case. */
export function loadGoldenSet(override?: string): GoldenSet {
  const root = resolveGoldenSetDir(override)
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8')) as {
    golden_set_version?: unknown
    score_drop_threshold?: unknown
    cases?: unknown
  }
  const version = Number(manifest.golden_set_version)
  if (!Number.isInteger(version) || version < 1) throw new Error('golden-eval: manifest golden_set_version must be a whole number ≥ 1')
  const threshold = manifest.score_drop_threshold === undefined ? 0.25 : Number(manifest.score_drop_threshold)
  if (!Number.isFinite(threshold) || threshold <= 0 || threshold > 1) throw new Error('golden-eval: score_drop_threshold must be between 0 and 1')
  if (!Array.isArray(manifest.cases) || manifest.cases.length === 0) throw new Error('golden-eval: manifest cases must be a non-empty list')

  const cases: GoldenCase[] = []
  const seen = new Set<string>()
  for (const idRaw of manifest.cases) {
    const id = str(idRaw, 'case id')
    if (!ID_RE.test(id) || seen.has(id)) throw new Error(`golden-eval: bad or repeated case id "${id}"`)
    seen.add(id)
    const dir = insideRoot(root, root, id)
    const raw = JSON.parse(fs.readFileSync(path.join(dir, 'case.json'), 'utf8')) as Record<string, unknown>
    if (raw.id !== id) throw new Error(`golden-eval: case folder ${id} has id ${JSON.stringify(raw.id)}`)
    const kind = raw.kind as GoldenCaseKind
    if (!KINDS.includes(kind)) throw new Error(`golden-eval: case ${id} has unknown kind ${JSON.stringify(raw.kind)}`)
    const system = typeof raw.system_file === 'string'
      ? fs.readFileSync(insideRoot(root, dir, raw.system_file), 'utf8')
      : str(raw.system, `case ${id} system`)
    let prompt = str(raw.prompt, `case ${id} prompt`)
    const files = (raw.files ?? {}) as Record<string, unknown>
    for (const [name, rel] of Object.entries(files)) {
      if (!/^[A-Z][A-Z0-9_]*$/.test(name)) throw new Error(`golden-eval: case ${id} file key "${name}" must be UPPER_CASE`)
      const text = fs.readFileSync(insideRoot(root, dir, str(rel, `case ${id} file ${name}`)), 'utf8')
      prompt = prompt.split(`{{${name}}}`).join(text.replace(/\n$/, ''))
    }
    const leftover = prompt.match(/\{\{[A-Z][A-Z0-9_]*\}\}/)
    if (leftover) throw new Error(`golden-eval: case ${id} prompt still holds ${leftover[0]}`)
    if (!Array.isArray(raw.checks) || raw.checks.length === 0) throw new Error(`golden-eval: case ${id} needs at least one check`)
    const checks = raw.checks.map(c => validateCheck(c, id))
    let codeFix: GoldenCase['code_fix']
    if (kind === 'code_fix') {
      const cf = raw.code_fix as Record<string, unknown> | undefined
      if (!cf) throw new Error(`golden-eval: code_fix case ${id} needs a code_fix block`)
      const projectDir = insideRoot(root, dir, str(cf.project_dir, `case ${id} project_dir`))
      const target = str(cf.target_file, `case ${id} target_file`)
      const test = str(cf.test_file, `case ${id} test_file`)
      for (const f of [target, test]) {
        if (f.includes('/') || f.includes('\\') || f.startsWith('.')) throw new Error(`golden-eval: case ${id} file "${f}" must be a plain file name`)
        if (!fs.existsSync(path.join(projectDir, f))) throw new Error(`golden-eval: case ${id} is missing ${f}`)
      }
      codeFix = { project_dir: projectDir, target_file: target, test_file: test }
    }
    const minScore = raw.min_score === undefined ? 0.8 : Number(raw.min_score)
    if (!Number.isFinite(minScore) || minScore < 0 || minScore > 1) throw new Error(`golden-eval: case ${id} min_score must be between 0 and 1`)
    cases.push({
      id,
      kind,
      title: str(raw.title, `case ${id} title`),
      what_it_checks: typeof raw.what_it_checks === 'string' ? raw.what_it_checks : '',
      system,
      prompt,
      checks,
      min_score: minScore,
      rubric_card: (raw.rubric_card as GoldenCase['rubric_card']) ?? undefined,
      code_fix: codeFix,
      dir,
    })
  }
  return { version, scoreDropThreshold: threshold, cases, dir: root }
}
