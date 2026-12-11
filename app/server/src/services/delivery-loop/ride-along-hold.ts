/**
 * Delivery loop: ONE Needs-you decision for commits the loop cannot vouch for
 * (obj 902739).
 *
 * Before: a commit on the deploy line that was no loop merge, had no stored
 * independent PASS and failed (or could not get) the ride-along review made the
 * loop refuse `ride_along` again every 30 minutes (delivery_loop_audit 150-164),
 * so one hand merge blocked every loop deploy until someone deployed over SSH.
 *
 * Now the set of such commits gets ONE plain decision for the admin who runs the
 * loop: "Deploy anyway" or "Hold". While it is open the loop waits quietly (no
 * refusal, no chat line). The answer is read back here:
 *  - Deploy anyway (option A) — those exact commits may ride along in a loop
 *    deploy. A person who may answer decisions (the browser decide route: owner /
 *    admin) is the authority, the same as a manual deploy.
 *  - Hold (option B, or an answer in the person's own words) — the loop keeps
 *    waiting on that set; it asks again only when a NEW unaccounted commit appears.
 *  - Withdrawn — asked again on the next pass.
 *
 * The decision sits on a small server card ("Deploy held …", status done with
 * job_disposition needs_review, the same shape as a job that ended by asking), so
 * the Needs-you stale sweep keeps it open. The card is never started by the loop.
 */
import type Database from 'better-sqlite3'
import { raiseDecision } from '../decisions.js'
import { defaultModelIdIn } from '../model-registry.js'
import { loopOwnerPerson, type DeliveryLoopSettings } from './settings.js'

export const RIDE_ALONG_DEPLOY_KEY = 'A'
export const RIDE_ALONG_HOLD_KEY = 'B'
export const RIDE_ALONG_ORIGIN = 'delivery-loop'

export interface HoldRow {
  id: number
  repo: string
  target_sha: string
  commits_json: string
  objective_id: number | null
  decision_id: number | null
  answer: string | null
  answered_by: string | null
}

export type RideAlongHoldState =
  | { state: 'allowed'; holdIds: number[] }
  | { state: 'open'; decisionId: number | null; objectiveId: number | null }
  | { state: 'held'; decisionId: number | null; answeredBy: string | null }
  | { state: 'none'; remaining: string[] }

const commitsOf = (r: HoldRow): string[] => {
  try {
    const v = JSON.parse(r.commits_json) as unknown
    return Array.isArray(v) ? v.map(s => String(s).toLowerCase()) : []
  } catch {
    return []
  }
}

/** Read each open hold's decision and record its answer. Returns the rows for `repo`. */
export function syncHoldAnswers(db: Database.Database, repo: string): HoldRow[] {
  const rows = db.prepare('SELECT * FROM delivery_loop_ride_along_holds WHERE lower(repo) = lower(?) ORDER BY id').all(repo) as HoldRow[]
  for (const r of rows) {
    if (r.answer != null || r.decision_id == null) continue
    const d = db.prepare('SELECT state, chosen, decided_by FROM decisions WHERE id = ?').get(r.decision_id) as { state: string; chosen: string | null; decided_by: string | null } | undefined
    let answer: string | null = null
    if (!d || d.state === 'withdrawn') answer = 'withdrawn'
    else if (d.state === 'decided') answer = String(d.chosen ?? '').toUpperCase() === RIDE_ALONG_DEPLOY_KEY ? 'deploy' : 'hold'
    if (!answer) continue
    db.prepare("UPDATE delivery_loop_ride_along_holds SET answer = ?, answered_by = ?, answered_at = datetime('now') WHERE id = ? AND answer IS NULL").run(answer, d?.decided_by ?? null, r.id)
    r.answer = answer
    r.answered_by = d?.decided_by ?? null
  }
  return rows
}

/**
 * Where the unaccounted commits stand. Pure over the holds table (after syncing
 * answers): all covered by "deploy anyway" answers = allowed; covered by an open
 * ask = open; covered by a "hold" answer = held; anything new = none (ask).
 */
export function rideAlongHoldState(db: Database.Database, repo: string, unknown: readonly string[]): RideAlongHoldState {
  const rows = syncHoldAnswers(db, repo)
  const want = [...new Set(unknown.map(s => s.toLowerCase()))]
  const allowedBy = new Map<string, number>()
  for (const r of rows) if (r.answer === 'deploy') for (const c of commitsOf(r)) allowedBy.set(c, r.id)
  const remaining = want.filter(c => !allowedBy.has(c))
  if (!remaining.length) return { state: 'allowed', holdIds: [...new Set(want.map(c => allowedBy.get(c)!))] }
  const covers = (r: HoldRow) => { const s = new Set(commitsOf(r)); return remaining.every(c => s.has(c)) }
  const open = [...rows].reverse().find(r => r.answer == null && covers(r))
  if (open) return { state: 'open', decisionId: open.decision_id, objectiveId: open.objective_id }
  const held = [...rows].reverse().find(r => r.answer === 'hold' && covers(r))
  if (held) return { state: 'held', decisionId: held.decision_id, answeredBy: held.answered_by }
  return { state: 'none', remaining }
}

/** The briefing for one set. Plain words, under about 200. */
export function rideAlongBriefing(repo: string, live: string, target: string, commits: readonly string[]) {
  const list = commits.slice(0, 5).map(s => s.slice(0, 12)).join(', ') + (commits.length > 5 ? ` and ${commits.length - 5} more` : '')
  return {
    context: `The delivery loop wants to deploy ${repo} main ${target.slice(0, 12)} (live is ${live.slice(0, 12)}). ${commits.length} commit(s) on that line came from no PR the loop merged or could independently pass: ${list}. Usually a person or an admin merge outside the loop. Until you answer, the loop waits instead of refusing every 30 minutes.`,
    question: `Deploy these ${commits.length} commit(s) to the live server along with the loop's merges?`,
    options: [
      {
        key: RIDE_ALONG_DEPLOY_KEY,
        label: 'Deploy anyway',
        pros: ['The loop deploys again on its next pass', 'update.sh takes a backup first and rolls back on its own if a check fails'],
        cons: ['These commits were not independently reviewed by the loop'],
        next: 'The loop deploys main on its next pass (within a few minutes) and posts the result on the cards.',
      },
      {
        key: RIDE_ALONG_HOLD_KEY,
        label: 'Hold',
        pros: ['Nothing unreviewed reaches the live server'],
        cons: ['No loop deploy until these commits are reverted or deployed by hand'],
        next: 'The loop stays paused for these commits and asks again only if a new unreviewed commit lands.',
      },
    ],
    recommended: RIDE_ALONG_DEPLOY_KEY,
    recommended_why: 'They are already on main and the deploy backs up and rolls back on its own if any check fails.',
  }
}

/**
 * Raise the ONE decision for `commits` (a hold card + the decision + the hold
 * row). Returns the decision id, or an error in plain words. Never throws.
 */
export function raiseRideAlongDecision(
  db: Database.Database,
  settings: Pick<DeliveryLoopSettings, 'repo' | 'workspaces'>,
  live: string,
  target: string,
  commits: readonly string[],
): { ok: true; decisionId: number; objectiveId: number } | { ok: false; why: string } {
  const workspace = settings.workspaces[0] ?? ''
  if (!workspace) return { ok: false, why: 'the delivery loop has no workspace to raise the decision in' }
  const owner = loopOwnerPerson(db)
  const sorted = [...new Set(commits.map(c => c.toLowerCase()))].sort()
  try {
    const tx = db.transaction(() => {
      const card = Number(db.prepare(
        `INSERT INTO objectives (model, title, description, agent_context, workspace, category, type, status, origin, created_by, assigned_user_id, job_disposition, job_review_note, skip_ai_review)
         VALUES (?, ?, ?, 'general', ?, 'operations', 'task', 'done', ?, ?, ?, 'needs_review', ?, 1)`,
      ).run(
        defaultModelIdIn(db),
        `Deploy held: ${sorted.length} commit(s) on ${settings.repo} main need your go-ahead`,
        `The delivery loop filed this card to hold ONE decision. It is never started. Commits on the deploy line no loop merge, independent PASS or admin Dev merge accounts for: ${sorted.map(c => c.slice(0, 12)).join(', ')}. Target ${target}, live ${live}.`,
        workspace, RIDE_ALONG_ORIGIN, owner, owner,
        `Delivery loop waiting: ${sorted.length} unreviewed commit(s) between live ${live.slice(0, 12)} and ${target.slice(0, 12)}.`,
      ).lastInsertRowid)
      const r = raiseDecision(db, { objective_id: card, workspace, source: 'job_disposition', agent_slug: null, actor: { type: 'system', job: 'delivery-loop' }, briefing: rideAlongBriefing(settings.repo, live, target, sorted) })
      if (!r.ok) throw new Error(r.errors.join('; '))
      db.prepare('INSERT INTO delivery_loop_ride_along_holds (repo, target_sha, commits_json, objective_id, decision_id) VALUES (?, ?, ?, ?, ?)').run(settings.repo, target, JSON.stringify(sorted), card, r.decision.id)
      return { decisionId: r.decision.id, objectiveId: card }
    })
    return { ok: true, ...tx() }
  } catch (err) {
    return { ok: false, why: `the decision could not be raised: ${(err as Error).message.slice(0, 200)}` }
  }
}
