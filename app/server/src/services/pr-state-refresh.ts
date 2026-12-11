/**
 * obj 902673 — the stored pull request state follows GitHub, whoever merged and
 * whatever status the card is in.
 *
 * The bug (L-11, card #902648 / PR 1143): `objective_prs.state` only ever left
 * `open` through `recordPRTerminalState`, and that had two callers:
 *   1. the GitHub `pull_request` closed webhook (routes/github-webhook.ts), and
 *   2. the merge-hold release (services/pr-merge-hold.ts), which asks GitHub
 *      only about cards that are in `review` with a pass verdict and a hold.
 * GitHub sends the closed event once and never again. PR 1143 was merged at
 * 15:24:17 UTC on 2026-12-08 while the server was restarting for a deploy: the
 * delivery got HTTP 502. The card was `working` at that moment, so the hold
 * release did not look at it either, and it was closed minutes later. Nothing
 * was left that would ever read that PR again, so it stayed `open` for good.
 *
 * The fix is this one refresh, run from the same poller hook as the hold
 * release (`sweepMergedPrHolds`): every stored-open PR row is checked against
 * GitHub, for cards in ANY status (done and cancelled included), and a merged
 * or closed answer goes through the same `recordPRTerminalState` the webhook
 * uses. That write fires the `objective_events` trigger, which the loop sweep
 * mirrors as one "pull request merged" timeline event. The state can only move
 * open → merged once, so the event can never repeat.
 *
 * It never changes a card's status. Only the PR state (and the merge
 * bookkeeping `recordPRTerminalState` already does) is written.
 *
 * ── The backlog guard ──
 * The first run also finds rows that went wrong BEFORE this shipped (card
 * #902648 is one). Those are not written one by one as they are found: the
 * whole table is scanned first, and the old rows are corrected together only
 * when they belong to at most {@link PR_STATE_BACKLOG_MAX_CARDS} cards. Above
 * that nothing old is changed: the count is stored in
 * `settings.pr_state_backlog_repair`, one alert is raised, and the repair waits
 * for `settings.pr_state_backlog_repair_approved = '1'`. A merge that happens
 * after the first run is never held back.
 *
 * Cost: one `gh pr view` per stored-open PR, at most {@link PR_STATE_REFRESH_BATCH}
 * per pass; a PR of an unfinished card is re-asked every 5 minutes, a PR of a
 * finished card every 30, and of a finished card untouched for a week every 6 hours. Kill switch: `settings.pr_state_refresh_enabled = '0'`.
 */
import type { Database } from 'better-sqlite3'
import { parseRepoFromPrUrl, recordPRTerminalState } from './objective-prs.js'
import { insertAlert } from './notifier.js'
import { closeCardsForMergedPr } from './merged-pr-close.js'

export type GhExec = (args: string[]) => Promise<string>
export type LivePrState = { state: 'open' | 'merged' | 'closed'; mergedAt: string | null; closedAt: string | null }

export const PR_STATE_REFRESH_ENABLED_KEY = 'pr_state_refresh_enabled'
/** When the refresh first ran on this install (ISO). A merge older than this is "backlog". */
export const PR_STATE_REFRESH_SINCE_KEY = 'pr_state_refresh_since'
/** JSON report of the one-time backlog repair ({@link BacklogReport}). */
export const PR_STATE_BACKLOG_KEY = 'pr_state_backlog_repair'
export const PR_STATE_BACKLOG_APPROVED_KEY = 'pr_state_backlog_repair_approved'
export const PR_STATE_BACKLOG_MAX_CARDS = 50
export const PR_STATE_REFRESH_BATCH = 10
export const PR_STATE_RECHECK_ACTIVE_MS = 5 * 60 * 1000
export const PR_STATE_RECHECK_FINISHED_MS = 30 * 60 * 1000
/** A finished card nobody touched for a week: its still-open PR is most likely abandoned. */
export const PR_STATE_RECHECK_STALE_MS = 6 * 60 * 60 * 1000
export const PR_STATE_STALE_AFTER_MS = 7 * 24 * 60 * 60 * 1000

export interface BacklogReport {
  /** `applied`: the old rows were corrected. `held`: too many cards, nothing old was changed. */
  state: 'applied' | 'held'
  decided_at: string
  /** Cards whose stored PR state disagreed with GitHub when the scan finished. */
  cards: number
  prs: number
  card_ids: number[]
  /** Stored-open PRs GitHub would not let the server read (left as they are). */
  unreadable: number
}

export interface PrStateRefreshResult {
  ran: boolean
  checked: number
  /** PRs whose rows were moved to merged / closed in this pass. */
  corrected: Array<{ repo: string; number: number; state: 'merged' | 'closed'; cards: number[] }>
  /** Old disagreements found and waiting for the scan to finish (or for approval). */
  pending: number
  backlog: BacklogReport | null
}

interface OpenPr { repo: string; number: number; cards: number[]; active: boolean; newest: number; touchedAt: number }
interface Pending { repo: string; number: number; live: LivePrState; cards: number[] }

const lastChecked = new Map<string, number>()
const unreadable = new Set<string>()
const pending = new Map<string, Pending>()

/** Test hook: forget what was checked and what is waiting. */
export function resetPrStateRefresh(): void {
  lastChecked.clear()
  unreadable.clear()
  pending.clear()
}

/** What GitHub says about one PR right now, or null when it could not be read. */
export async function livePrState(gh: GhExec, repo: string, number: number): Promise<LivePrState | null> {
  try {
    const raw = await gh(['pr', 'view', String(number), '--repo', repo, '--json', 'state,mergedAt,closedAt'])
    const j = JSON.parse(raw || '{}') as { state?: string; mergedAt?: string | null; closedAt?: string | null }
    if (j.state === 'MERGED') return { state: 'merged', mergedAt: j.mergedAt ?? null, closedAt: j.closedAt ?? null }
    if (j.state === 'CLOSED') return { state: 'closed', mergedAt: null, closedAt: j.closedAt ?? null }
    if (j.state === 'OPEN') return { state: 'open', mergedAt: null, closedAt: null }
    return null
  } catch {
    return null
  }
}

function setting(db: Database, key: string): string | null {
  try {
    return (db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value?: string } | undefined)?.value ?? null
  } catch {
    return null
  }
}

function writeSetting(db: Database, key: string, value: string): void {
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value)
}

export function readBacklogReport(db: Database): BacklogReport | null {
  try {
    const raw = setting(db, PR_STATE_BACKLOG_KEY)
    return raw ? (JSON.parse(raw) as BacklogReport) : null
  } catch {
    return null
  }
}

/** Every stored-open PR, one entry per (repo, number), unfinished cards first, then newest. */
export function storedOpenPrs(db: Database): OpenPr[] {
  const rows = db
    .prepare(
      `SELECT p.id, p.objective_id, p.repo, p.pr_number, p.pr_url, o.status, o.updated_at
         FROM objective_prs p JOIN objectives o ON o.id = p.objective_id
        WHERE p.state = 'open' AND p.pr_number IS NOT NULL`,
    )
    .all() as Array<{ id: number; objective_id: number; repo: string | null; pr_number: number; pr_url: string | null; status: string; updated_at: string | null }>
  const byKey = new Map<string, OpenPr>()
  for (const r of rows) {
    const repo = r.repo ?? parseRepoFromPrUrl(r.pr_url)
    if (!repo) continue
    const key = `${repo}#${r.pr_number}`
    const pr = byKey.get(key) ?? { repo, number: r.pr_number, cards: [], active: false, newest: 0, touchedAt: 0 }
    if (!pr.cards.includes(r.objective_id)) pr.cards.push(r.objective_id)
    if (r.status !== 'done' && r.status !== 'cancelled') pr.active = true
    pr.newest = Math.max(pr.newest, r.id)
    const touched = Date.parse(`${(r.updated_at ?? '').replace(' ', 'T')}Z`)
    if (Number.isFinite(touched)) pr.touchedAt = Math.max(pr.touchedAt, touched)
    byKey.set(key, pr)
  }
  return [...byKey.values()].sort((a, b) => Number(b.active) - Number(a.active) || b.newest - a.newest)
}

/**
 * obj 902811 (L-27 A3): a tracked PR GitHub now says is MERGED closes its
 * card the same way the `pull_request` webhook does — through the ONE
 * canonical function, `closeCardsForMergedPr` (never a second copy of the
 * eligibility rules: it already holds a card whose latest AI review is
 * `fail`, skips a non-`review`/`ai_review` status, a Strategy and a reserved
 * PR, and closes everything else to `done`). That happens whether or not the
 * card was ever held by `pr_merge_hold` — this is the path for a merge whose
 * webhook delivery was missed or lost, which never got a `pr_merge_hold` row
 * in the first place.
 *
 * Closing happens BEFORE `recordPRTerminalState` moves the PR row off
 * `open`: `closeCardsForMergedPr` is itself idempotent (it only acts on a
 * card still in `review`/`ai_review`), so if the process dies between the
 * two steps, the PR row is still `open` and the NEXT pass retries both — the
 * close is never silently skipped because the state was already recorded.
 */
async function apply(repo: string, number: number, live: LivePrState, cards: number[], out: PrStateRefreshResult): Promise<void> {
  if (live.state === 'open') return
  if (live.state === 'merged') {
    try {
      await closeCardsForMergedPr({ repo, prNumber: number })
    } catch (err) {
      console.error(`[pr-state-refresh] closing cards for ${repo}#${number} failed:`, (err as Error).message)
    }
  }
  const rec = recordPRTerminalState({ repo, prNumber: number, state: live.state, mergedAt: live.mergedAt })
  if (!rec) return
  console.log(`[pr-state-refresh] ${repo}#${number} → ${rec.state} (rows ${rec.rowsUpdated}/${rec.rowsMatched}; cards ${cards.map(c => `#${c}`).join(', ')})`)
  if (rec.rowsUpdated > 0) out.corrected.push({ repo, number, state: rec.state as 'merged' | 'closed', cards })
}

/**
 * One pass. Never throws on a GitHub failure: an unreadable PR is left as it is
 * and asked again later.
 */
export async function refreshOpenPrStates(
  db: Database,
  opts: { gh: GhExec; now?: number; alert?: (a: Parameters<typeof insertAlert>[0]) => unknown },
): Promise<PrStateRefreshResult> {
  const out: PrStateRefreshResult = { ran: false, checked: 0, corrected: [], pending: 0, backlog: readBacklogReport(db) }
  if (setting(db, PR_STATE_REFRESH_ENABLED_KEY) === '0') return out
  out.ran = true
  const now = opts.now ?? Date.now()

  let since = setting(db, PR_STATE_REFRESH_SINCE_KEY)
  if (!since || !Number.isFinite(Date.parse(since))) {
    since = new Date(now).toISOString()
    writeSetting(db, PR_STATE_REFRESH_SINCE_KEY, since)
  }
  const sinceMs = Date.parse(since)
  const approved = () => setting(db, PR_STATE_BACKLOG_APPROVED_KEY) === '1'
  /** Old rows are written straight away once the one-time repair has been applied or approved. */
  const backlogOpen = () => out.backlog?.state === 'applied' || approved()

  const open = storedOpenPrs(db)
  const stillOpen = new Set(open.map(p => `${p.repo}#${p.number}`))
  for (const key of [...pending.keys()]) if (!stillOpen.has(key)) pending.delete(key)

  for (const pr of open) {
    if (out.checked >= PR_STATE_REFRESH_BATCH) break
    const key = `${pr.repo}#${pr.number}`
    if (pending.has(key)) continue
    const last = lastChecked.get(key)
    const every = pr.active
      ? PR_STATE_RECHECK_ACTIVE_MS
      : now - pr.touchedAt > PR_STATE_STALE_AFTER_MS ? PR_STATE_RECHECK_STALE_MS : PR_STATE_RECHECK_FINISHED_MS
    if (last != null && now - last < every) continue
    lastChecked.set(key, now)
    out.checked++
    const live = await livePrState(opts.gh, pr.repo, pr.number)
    if (!live) { unreadable.add(key); continue }
    unreadable.delete(key)
    if (live.state === 'open') continue
    const at = Date.parse(live.mergedAt ?? live.closedAt ?? '')
    const old = !Number.isFinite(at) || at < sinceMs
    if (!old || backlogOpen()) await apply(pr.repo, pr.number, live, pr.cards, out)
    else pending.set(key, { repo: pr.repo, number: pr.number, live, cards: pr.cards })
  }

  // The one-time repair is decided only when every stored-open PR has been asked about.
  const scanned = open.every(p => lastChecked.has(`${p.repo}#${p.number}`))
  if (scanned && (pending.size > 0 || !out.backlog)) {
    const cardIds = [...new Set([...pending.values()].flatMap(p => p.cards))].sort((a, b) => a - b)
    const go = backlogOpen() || cardIds.length <= PR_STATE_BACKLOG_MAX_CARDS
    const report: BacklogReport = {
      state: go ? 'applied' : 'held',
      decided_at: new Date(now).toISOString(),
      cards: cardIds.length,
      prs: pending.size,
      card_ids: cardIds.slice(0, 500),
      unreadable: open.filter(p => unreadable.has(`${p.repo}#${p.number}`)).length,
    }
    const changed = !out.backlog || out.backlog.state !== report.state || out.backlog.cards !== report.cards
    if (go) {
      for (const p of pending.values()) await apply(p.repo, p.number, p.live, p.cards, out)
      pending.clear()
    }
    if (changed) {
      writeSetting(db, PR_STATE_BACKLOG_KEY, JSON.stringify(report))
      console.log(`[pr-state-refresh] backlog: ${report.cards} card(s) / ${report.prs} PR(s) had a stored state that disagreed with GitHub → ${report.state}`)
      if (!go) {
        try {
          ;(opts.alert ?? insertAlert)({
            severity: 'normal',
            title: `${report.cards} cards show a pull request as open that GitHub says is merged or closed`,
            message:
              `That is more than ${PR_STATE_BACKLOG_MAX_CARDS}, so nothing old was changed. ` +
              `To correct them all, set ${PR_STATE_BACKLOG_APPROVED_KEY} to 1 in settings. New merges are not affected.`,
            source: 'pr-state-refresh',
            dedup_key: 'pr-state-refresh:backlog-held',
          })
        } catch { /* the stored report is the record */ }
      }
    }
    out.backlog = report
  }
  out.pending = pending.size
  return out
}
