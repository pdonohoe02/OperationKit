/**
 * A `fail` review verdict is sticky (obj 901975, audit finding C11).
 *
 * Incident: on #719987 review iteration 3 was `fail`. A later reconcile sweep
 * spawned another reviewer that re-checked only PART of the work, wrote `pass`,
 * and the card went to done. The criteria that had failed were never looked at
 * again.
 *
 * Rule: a `pass` that follows a `fail` only replaces it when it is a FULL
 * re-review of what failed. Concretely, every criterion the earlier review marked
 * `[FAIL]` must be marked `[PASS]` in the new one. When the earlier fail named no
 * criterion, every criterion it reported on must be `[PASS]` now. A pass that
 * leaves any of them unchecked is a PARTIAL pass: the fail stands, the card is
 * parked in `review` for a person, and an alert is raised. A fresh full review
 * clears it the normal way.
 *
 * When neither review has criterion lines there is nothing to compare, and the
 * pass is accepted as before (the ordinary fix → re-review loop).
 *
 * Pure: the caller reads the prior `objective_reviews` row and the current
 * criteria_results JSON (both the PR-harness `id` shape and the rubric-parse
 * `criterion_id` shape are accepted).
 */

export interface CriterionStatusRow {
  id: string
  status: string
}

/** Parse a criteria_results JSON column into `{id, status}` rows. Never throws. */
export function criterionStatuses(json: string | null | undefined): CriterionStatusRow[] {
  if (!json) return []
  try {
    const parsed = JSON.parse(json) as unknown
    if (!Array.isArray(parsed)) return []
    const out: CriterionStatusRow[] = []
    for (const c of parsed as Array<{ id?: unknown; criterion_id?: unknown; status?: unknown }>) {
      if (!c || typeof c !== 'object') continue
      const id = String(c.criterion_id ?? c.id ?? '').trim()
      if (!id) continue
      out.push({ id, status: String(c.status ?? '').toLowerCase() })
    }
    return out
  } catch {
    return []
  }
}

export interface PassOverFailDecision {
  /** true = the fail stands; do not record this pass. */
  hold: boolean
  /** Criteria the earlier fail needs re-checked that this pass did not mark PASS. */
  unchecked: string[]
  /** One line for findings / alert / logs. Empty when `hold` is false. */
  reason: string
}

/**
 * A single criterion id placeholder as literally used by a `[FAIL] <id>:` line
 * may itself name more than one locked criterion, e.g. `[FAIL] c1/c2: both the
 * API and the UI are broken` (obj 902704: #902704's iteration-1 review emitted
 * `c1/c2`, and iteration-2's `[PASS] c1` + `[PASS] c2` lines — reported
 * individually — were literal-string-compared against the compound label
 * `c1/c2` and never matched, so a full passing re-review was held as a false
 * "partial pass").
 *
 * This splits that compound label into its atomic ids. A bare hyphenated slug
 * (`touched-area-health`, `ac-1`, `c-1`) carries none of these separator
 * characters and is returned unchanged.
 */
const COMPOUND_PLACEHOLDER = '\u0000'
function expandCompoundId(rawId: string): string[] {
  const trimmed = rawId.trim()
  if (!trimmed) return []
  const marked = trimmed
    .replace(/[/,+&]/g, COMPOUND_PLACEHOLDER)
    .replace(/\s+and\s+/gi, COMPOUND_PLACEHOLDER)
  if (!marked.includes(COMPOUND_PLACEHOLDER)) return [trimmed]
  return marked
    .split(COMPOUND_PLACEHOLDER)
    .map(part => part.trim().replace(/^[.:;'"`]+|[.:;'"`]+$/g, ''))
    .filter(Boolean)
}

/** Case- and whitespace-insensitive key for comparing one atomic criterion id. */
function normalizeId(id: string): string {
  return id.trim().toLowerCase()
}

/**
 * Decide whether a `pass` may overwrite the earlier verdict.
 *
 * @param prior   the latest earlier review row for the card (iteration below the
 *                current one), or null when there is none.
 * @param currentCriteriaJson criteria_results of the review that just said pass.
 */
export function decidePassOverFail(
  prior: { verdict: string | null; criteria_results: string | null; iteration?: number | null } | null,
  currentCriteriaJson: string | null | undefined,
): PassOverFailDecision {
  const ok: PassOverFailDecision = { hold: false, unchecked: [], reason: '' }
  if (!prior || prior.verdict !== 'fail') return ok

  const priorRows = criterionStatuses(prior.criteria_results)
  const failedBefore = [...new Set(priorRows.filter(r => r.status === 'fail').map(r => r.id))]
  // A fail with no [FAIL] line still has to be fully re-reviewed: everything it
  // reported on (pass, fail or skipped) must pass now.
  const required = failedBefore.length > 0 ? failedBefore : [...new Set(priorRows.map(r => r.id))]
  if (required.length === 0) return ok

  // Every atomic id ANY passing current row names, expanded the same way (so a
  // current compound pass like `c1/c2` also satisfies prior separate fails `c1`
  // and `c2`).
  const passedAtoms = new Set<string>()
  for (const row of criterionStatuses(currentCriteriaJson)) {
    if (row.status !== 'pass') continue
    for (const atom of expandCompoundId(row.id)) passedAtoms.add(normalizeId(atom))
  }

  // A required id that was itself a compound fail label is satisfied only when
  // EVERY atom it names has a passing match now; a still-missing atom is
  // reported on its own (not the whole original compound), so `unchecked`
  // reads `c2`, not `c1/c2`, when only `c1` was re-checked.
  const unchecked: string[] = []
  const seen = new Set<string>()
  for (const id of required) {
    for (const atom of expandCompoundId(id)) {
      const key = normalizeId(atom)
      if (passedAtoms.has(key) || seen.has(key)) continue
      seen.add(key)
      unchecked.push(atom)
    }
  }
  if (unchecked.length === 0) return ok

  const iter = prior.iteration ? ` (review ${prior.iteration})` : ''
  return {
    hold: true,
    unchecked,
    reason:
      `The earlier review${iter} was FAIL. This review said pass but did not re-check ` +
      `${unchecked.map(id => `\`${id}\``).join(', ')}, so it is a partial pass and cannot overwrite the fail. ` +
      'A full new review (every failed criterion marked PASS) or a person is needed.',
  }
}
