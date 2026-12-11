/**
 * Delivery loop: the daily board cleanup (obj 902598).
 *
 * Cancels ONLY cards that are clearly superseded, in the loop's workspaces:
 *  - same PR: an open card (queue / review, not working) whose PR is the PR of
 *    a card that is already `done`;
 *  - same title: an open card with no open PR of its own whose normalized
 *    title equals a `done` card's whose PR the loop merged.
 * Never touched: a starred card (when the board has a `starred` column), a
 * Strategy, a project card, a production-issue card, a money-path card, a
 * working card, and anything outside the loop's workspaces. At most
 * MAX_CANCELS_PER_DAY a day. Every cancel goes through the normal status
 * handler (`runStatusChange`) and leaves a card line + an audit row.
 */
import type Database from 'better-sqlite3'
import { normalizeTitle } from '../../lib/title-normalize.js'
import { isProductionIssueCard } from '../../lib/production-issue.js'
import { isMoneyPath } from '../merge-lane.js'

export const MAX_CANCELS_PER_DAY = 10

export interface CleanupCard {
  id: number
  title: string
  status: string
  type: string | null
  workspace: string | null
  pr_url: string | null
  pr_number: number | null
  is_strategy: number | boolean | null
  description?: string | null
  project?: string | null
  origin?: string | null
  starred?: number | null
}

export interface CleanupCandidate {
  id: number
  reason: string
  supersededBy: number
}

const OPEN = new Set(['queue', 'review'])

function prKey(c: Pick<CleanupCard, 'pr_url'>): string | null {
  const m = /github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)/i.exec(c.pr_url ?? '')
  return m ? `${m[1].toLowerCase()}#${m[2]}` : null
}

/** A card the cleanup may never cancel. Pure. */
export function protectedFromCleanup(c: CleanupCard): boolean {
  return !!c.starred || !!c.is_strategy || c.type === 'project' || isProductionIssueCard(c) || isMoneyPath(c)
}

/**
 * Which open cards are clearly superseded. Pure. `loopMergedPrKeys` = the
 * `owner/repo#N` keys of PRs this loop merged; `openPrKeys` = PRs still open on GitHub.
 */
export function cleanupCandidates(open: readonly CleanupCard[], done: readonly CleanupCard[], loopMergedPrKeys: ReadonlySet<string>, openPrKeys: ReadonlySet<string>): CleanupCandidate[] {
  const out: CleanupCandidate[] = []
  const doneByPr = new Map<string, number>()
  const doneByTitle = new Map<string, number>()
  for (const d of done) {
    const k = prKey(d)
    if (k) doneByPr.set(k, d.id)
    if (k && loopMergedPrKeys.has(k)) doneByTitle.set(`${d.workspace}|${normalizeTitle(d.title)}`, d.id)
  }
  for (const c of open) {
    if (!OPEN.has(c.status) || protectedFromCleanup(c)) continue
    const k = prKey(c)
    if (k && doneByPr.has(k) && doneByPr.get(k) !== c.id) {
      out.push({ id: c.id, reason: `its PR ${k} belongs to card #${doneByPr.get(k)}, which is done`, supersededBy: doneByPr.get(k)! })
      continue
    }
    if (k && openPrKeys.has(k)) continue
    const t = doneByTitle.get(`${c.workspace}|${normalizeTitle(c.title)}`)
    if (t && t !== c.id && normalizeTitle(c.title)) out.push({ id: c.id, reason: `card #${t} with the same title shipped (its PR was merged by the delivery loop)`, supersededBy: t })
  }
  return out
}

/** Rows for the pure function, from the loop's workspaces only. */
export function readCleanupRows(db: Database.Database, workspaces: readonly string[]): { open: CleanupCard[]; done: CleanupCard[]; loopMerged: Set<string> } {
  if (!workspaces.length) return { open: [], done: [], loopMerged: new Set() }
  const cols = new Set((db.prepare('PRAGMA table_info(objectives)').all() as Array<{ name: string }>).map(c => c.name))
  const star = cols.has('starred') ? 'starred' : 'NULL AS starred'
  const ph = workspaces.map(() => '?').join(',')
  const base = `SELECT id, title, status, type, workspace, pr_url, pr_number, is_strategy, description, project, origin, ${star} FROM objectives WHERE deleted_at IS NULL AND lower(workspace) IN (${ph})`
  const open = db.prepare(`${base} AND status IN ('queue', 'review')`).all(...workspaces) as CleanupCard[]
  const done = db.prepare(`${base} AND status = 'done' AND updated_at >= datetime('now', '-30 days')`).all(...workspaces) as CleanupCard[]
  const loopMerged = new Set((db.prepare('SELECT repo, pr_number FROM delivery_loop_merges').all() as Array<{ repo: string; pr_number: number }>).map(r => `${r.repo.toLowerCase()}#${r.pr_number}`))
  return { open, done, loopMerged }
}
