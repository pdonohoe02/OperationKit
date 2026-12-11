/**
 * The loop page's data shapes and pure view rules (obj 902223, card 7 of
 * docs/design/LOOPS.md §9.3–§9.5). No React here, so every rule has a unit
 * test (`loopView.test.ts`).
 *
 * The page reads `GET /api/loops/:id` (routes/loops.ts → services/loops/feed.ts
 * `loopDetailFor`). Every status comes from the shared `loopDisplayStatus()`
 * on the server; nothing here re-decides a loop's status.
 */
import { parseCardNumberQuery } from '../../../../shared/card-number'
import type { LoopCardCounts, LoopCardGroup, LoopCloseCards, LoopDisplayStatus, LoopOutcome, LoopState } from '../../../../shared/loops'
import { BOTS_HANDLING_LABELS, type BotsHandlingKind } from '../../../../shared/person-ask'
import type { ChipTone } from '../ui/StatusChip'

export interface LoopPrState {
  pr_number: number
  pr_url: string | null
  repo: string | null
  /** objective_prs.state, mirrored from GitHub (webhook + reconciler): open | merged | closed. */
  state: string
}

export interface LoopCardView {
  id: number
  title: string
  status: string
  group: LoopCardGroup
  needs_you: string[]
  /** obj 902432: what the bots are handling on this card without asking (shown, never an ask). */
  bots_handling?: BotsHandlingKind | null
  /** obj 902452: the card's open answerable decisions; a Needs-you row shows them with their buttons. */
  decision_ids?: number[]
  parent_id: number | null
  pr_url: string | null
  pr_number: number | null
  prs: LoopPrState[]
  final_summary: string | null
  inherited_from: number | null
  linked_by: string | null
  linked_at: string | null
  updated_at: string | null
}

export interface LoopEventView {
  id: number
  loop_id: number
  at: string
  actor_type: 'person' | 'bot' | 'system'
  actor: string
  kind: string
  body?: string | null
  objective_id?: number | null
  decision_id?: number | null
  pr_url?: string | null
  meta?: Record<string, unknown> | null
  /** The item is about a card this viewer cannot open: no card id, body or meta. */
  hidden_card?: boolean
}

export interface LoopGoalChange {
  id: number
  at: string
  actor_type: string
  actor: string
  old_goal: string | null
  new_goal: string | null
}

export interface LoopDetail {
  id: number
  ref: string
  workspace: string
  title: string
  goal: string
  context: string | null
  state: LoopState
  display_status: LoopDisplayStatus
  status_label: string
  health: 'ok' | 'stuck'
  stuck_reason: string | null
  stuck_since: string | null
  /** obj 902669: where the loop is on the unstick path; `person` = no bot could take it. */
  unstick_stage?: 'owner' | 'fallback' | 'handled' | 'person' | null
  /** Why it needs a person, in plain words (stage `person`). */
  needs_person_reason?: string | null
  /** The loop is stuck (or needs a person after the bots failed): Unstick can be pressed. */
  can_unstick?: boolean
  owner_bot: string
  helpers: string[]
  requested_by: { id: number; username: string | null } | null
  origin_kind: string
  origin_ref: string | null
  origin_excerpt: string | null
  origin_why: string | null
  card_counts: LoopCardCounts
  open_decisions: number
  completion_summary: string | null
  completion_outcomes: LoopOutcome[] | null
  completed_at: string | null
  closed_at: string | null
  closed_by: { id: number; username: string | null } | null
  close_note: string | null
  sent_back_count: number
  created_at: string
  updated_at: string
  cards: LoopCardView[]
  hidden_cards: number
  decisions: Array<{ id: number; objective_id: number | null; loop_id: number | null; created_at: string | null }>
  hidden_decisions: number
  goal_changes?: LoopGoalChange[]
  timeline: { events: LoopEventView[]; next_before: number | null }
  viewer?: { can_close: boolean; can_edit: boolean }
  /** obj 902832: 'fyi' = the owner bot completed it as an FYI (no card shipped a change). */
  completion_kind?: string | null
  /** obj 902832: the review cards a close would mark done / leave open. Null unless the viewer may close a loop in review. */
  close_cards?: LoopCloseCards | null
}

/**
 * The Calm chip for a loop's display status (Figma 31:110; Operator, comment 9):
 * needs you ORANGE, ready for review VIOLET, working on the accent, stuck red,
 * done green, dropped grey. The words are the chip's own, sentence case.
 */
export const LOOP_CHIP: Record<LoopDisplayStatus, { tone: ChipTone; label: string }> = {
  needs_you: { tone: 'needs', label: 'Needs you' },
  review: { tone: 'review', label: 'Ready for review' },
  working: { tone: 'working', label: 'Working' },
  stuck: { tone: 'bad', label: 'Stuck' },
  closed: { tone: 'ok', label: 'Done' },
  dropped: { tone: 'neutral', label: 'Dropped' },
}

/** The Calm chip tone for a linked card's group on the loop page: needs you orange, in review violet, working on the accent. */
export const CARD_GROUP_TONE: Record<LoopCardGroup, ChipTone> = {
  needs_you: 'needs',
  bots_handling: 'working',
  working: 'working',
  queued: 'neutral',
  review: 'review',
  done: 'ok',
  cancelled: 'neutral',
}

/** Dot / text / ring classes per display status (the small loop chip on cards and decisions), on the Calm signals. */
export const LOOP_STATUS_TONE: Record<LoopDisplayStatus, { dot: string; text: string; ring: string }> = {
  needs_you: { dot: 'bg-sig-needs', text: 'text-sig-needs-text', ring: 'border-transparent bg-sig-needs-tint' },
  stuck: { dot: 'bg-sig-bad', text: 'text-sig-bad-text', ring: 'border-transparent bg-sig-bad-tint' },
  working: { dot: 'bg-accent-solid', text: 'text-accent-text', ring: 'border-transparent bg-accent-tint' },
  review: { dot: 'bg-sig-review', text: 'text-sig-review-text', ring: 'border-transparent bg-sig-review-tint' },
  closed: { dot: 'bg-sig-ok', text: 'text-sig-ok-text', ring: 'border-transparent bg-sig-ok-tint' },
  dropped: { dot: 'bg-[color:var(--text-tertiary)]', text: 'text-secondary', ring: 'border-transparent bg-inset' },
}

/** Card groups on the loop page, top to bottom (design §9.3 item 5). `review` sits with Working. */
export const CARD_GROUP_ORDER: ReadonlyArray<{ key: 'needs_you' | 'bots_handling' | 'working' | 'queued' | 'done' | 'cancelled'; label: string; groups: LoopCardGroup[] }> = [
  { key: 'needs_you', label: 'Needs you', groups: ['needs_you'] },
  // obj 902432: a hiccup the bots are sorting out is shown here, not as an ask.
  { key: 'bots_handling', label: 'Bots handling', groups: ['bots_handling'] },
  { key: 'working', label: 'Working', groups: ['working', 'review'] },
  { key: 'queued', label: 'Queued', groups: ['queued'] },
  { key: 'done', label: 'Done', groups: ['done'] },
  { key: 'cancelled', label: 'Cancelled', groups: ['cancelled'] },
]

/**
 * Cards of one group in display order with their indent: an inherited child
 * sits under its parent when the parent is in the same list (design §9.3
 * "Inherited children are indented under their parent"). Otherwise it is a top
 * row. Order: parents by id, each followed by its subtree.
 */
export function cardTree(cards: LoopCardView[]): Array<{ card: LoopCardView; depth: number }> {
  const ids = new Set(cards.map(c => c.id))
  const parentOf = (c: LoopCardView) => {
    const p = c.inherited_from ?? c.parent_id
    return p != null && p !== c.id && ids.has(p) ? p : null
  }
  const kids = new Map<number, LoopCardView[]>()
  const roots: LoopCardView[] = []
  for (const c of [...cards].sort((a, b) => a.id - b.id)) {
    const p = parentOf(c)
    if (p == null) roots.push(c)
    else kids.set(p, [...(kids.get(p) ?? []), c])
  }
  const out: Array<{ card: LoopCardView; depth: number }> = []
  const seen = new Set<number>()
  const walk = (c: LoopCardView, depth: number) => {
    if (seen.has(c.id)) return
    seen.add(c.id)
    out.push({ card: c, depth })
    for (const k of kids.get(c.id) ?? []) walk(k, Math.min(depth + 1, 3))
  }
  for (const r of roots) walk(r, 0)
  // A parent cycle has no root: show those cards flat rather than lose them.
  for (const c of cards) if (!seen.has(c.id)) walk(c, 0)
  return out
}

/** obj 902432: the one-line "bots handling" note under a card ("Reviewer could not check it; bots are retrying"). */
export function botsHandlingNote(c: Pick<LoopCardView, 'bots_handling'>): string | null {
  return c.bots_handling ? BOTS_HANDLING_LABELS[c.bots_handling] ?? null : null
}

export function groupedCards(cards: LoopCardView[]): Array<{ key: string; label: string; rows: Array<{ card: LoopCardView; depth: number }> }> {
  return CARD_GROUP_ORDER.map(g => ({ key: g.key, label: g.label, rows: cardTree(cards.filter(c => g.groups.includes(c.group))) }))
    .filter(g => g.rows.length > 0)
}

// ── timeline ────────────────────────────────────────────────────────────────

export type TimelineItem =
  | { type: 'event'; event: LoopEventView }
  | { type: 'card_moves'; key: string; events: LoopEventView[]; to: string | null }

/** The status a mirrored card move went to, when its meta says so. */
export function cardMoveTarget(e: LoopEventView): string | null {
  const m = e.meta ?? {}
  for (const k of ['to', 'status', 'new_status']) {
    const v = (m as Record<string, unknown>)[k]
    if (typeof v === 'string' && v) return v
  }
  return null
}

/**
 * Newest-first timeline with mirrored card moves grouped (design §9.3 item 6:
 * "3 cards moved to done", so updates stay readable). Consecutive
 * `card_status` items with the same target status fold into one; a single one
 * stays a plain item.
 */
export function groupTimeline(events: LoopEventView[]): TimelineItem[] {
  const out: TimelineItem[] = []
  for (const e of events) {
    const last = out[out.length - 1]
    if (e.kind === 'card_status') {
      const to = cardMoveTarget(e)
      if (last && last.type === 'card_moves' && last.to === to) {
        last.events.push(e)
        continue
      }
      if (last && last.type === 'event' && last.event.kind === 'card_status' && cardMoveTarget(last.event) === to) {
        out[out.length - 1] = { type: 'card_moves', key: `moves-${last.event.id}`, events: [last.event, e], to }
        continue
      }
    }
    out.push({ type: 'event', event: e })
  }
  return out
}

/** One line for a timeline item that has no body of its own. */
export function eventHeadline(e: LoopEventView): string {
  const card = e.objective_id != null ? `#${e.objective_id}` : 'a card'
  const meta = (e.meta ?? {}) as Record<string, unknown>
  const children = Array.isArray(meta.children) ? meta.children.length : 0
  switch (e.kind) {
    case 'created': return 'Started the loop'
    case 'update': return 'Posted an update'
    case 'helper_reply': return 'Helper replied'
    case 'card_linked':
      if (e.hidden_card) return 'Linked a card you cannot open'
      return children ? `Linked ${card} and ${children} child card${children === 1 ? '' : 's'}` : `Linked ${card}`
    case 'card_unlinked': return e.hidden_card ? 'Unlinked a card you cannot open' : `Unlinked ${card}`
    case 'card_status': {
      if (e.hidden_card) return 'A card you cannot open moved'
      const to = cardMoveTarget(e)
      return to ? `${card} moved to ${to}` : `${card} changed`
    }
    case 'decision_raised': return e.decision_id != null ? `Raised decision #${e.decision_id}` : 'Raised a decision'
    case 'decision_answered': return e.decision_id != null ? `Decision #${e.decision_id} answered` : 'A decision was answered'
    case 'helper_added': return `Added helper ${typeof meta.bot === 'string' ? meta.bot : ''}`.trim()
    case 'helper_removed': return `Removed helper ${typeof meta.bot === 'string' ? meta.bot : ''}`.trim()
    case 'handoff': return `Handed off${typeof meta.to === 'string' ? ` to ${meta.to}` : ''}`
    case 'goal_changed': return 'Changed the goal'
    case 'marked_complete': return 'Marked the loop complete'
    case 'sent_back': return 'Sent the loop back'
    case 'closed': return 'Closed the loop'
    case 'dropped': return 'Dropped the loop'
    case 'reopened': return 'Reopened the loop'
    case 'stuck': return 'Marked stuck'
    case 'unstuck': return 'No longer stuck'
    case 'unstick_wake': {
      const bot = typeof meta.bot === 'string' ? meta.bot : 'the owner bot'
      return meta.trigger === 'button' ? `Pressed Unstick: ${bot} woken to unstick` : `${bot} woken to unstick`
    }
    case 'unstick_failed': return 'Unstick did not work'
    case 'needs_person': return 'Needs a person'
    default: return e.kind.replace(/_/g, ' ')
  }
}

// ── review view ─────────────────────────────────────────────────────────────

export interface ReviewPr {
  url: string
  label: string
  state: 'merged' | 'open' | 'closed' | 'unknown'
  cardId: number | null
}

/**
 * Every PR the review should show: the linked cards' PRs (with their GitHub
 * state) plus any outcome `pr_urls` not already among them (state unknown when
 * no linked card carries it). Deduped by URL.
 */
export function reviewPrs(detail: Pick<LoopDetail, 'cards' | 'completion_outcomes'>): ReviewPr[] {
  const out = new Map<string, ReviewPr>()
  for (const c of detail.cards) {
    const prs = c.prs.length ? c.prs : c.pr_url ? [{ pr_number: c.pr_number ?? 0, pr_url: c.pr_url, repo: null, state: 'unknown' }] : []
    for (const p of prs) {
      if (!p.pr_url) continue
      const state = p.state === 'merged' || p.state === 'open' || p.state === 'closed' ? p.state : 'unknown'
      const prev = out.get(p.pr_url)
      if (prev && prev.state !== 'unknown') continue
      out.set(p.pr_url, { url: p.pr_url, label: `${p.repo ? `${p.repo.split('/').pop()} ` : ''}PR ${p.pr_number || prNumberOf(p.pr_url) || ''}`.trim(), state, cardId: c.id })
    }
  }
  for (const o of detail.completion_outcomes ?? []) {
    for (const url of o.pr_urls ?? []) {
      if (!out.has(url)) out.set(url, { url, label: `PR ${prNumberOf(url) ?? ''}`.trim(), state: 'unknown', cardId: null })
    }
  }
  return [...out.values()]
}

export function prNumberOf(url: string): number | null {
  const m = /\/pull\/(\d+)/.exec(url)
  return m ? Number(m[1]) : null
}

/** An outcome line with nothing to check: no evidence text, no card, no PR. */
export function outcomeLacksEvidence(o: LoopOutcome): boolean {
  return !(o.evidence ?? '').trim() && !(o.card_ids?.length) && !(o.pr_urls?.length)
}

export interface ReviewWarning {
  key: 'unmerged_pr' | 'unknown_pr' | 'cancelled_card' | 'goal_changed' | 'no_evidence' | 'hidden_cards'
  text: string
}

/** The warnings above Close / Send back (design §9.4). */
export function reviewWarnings(detail: Pick<LoopDetail, 'cards' | 'completion_outcomes' | 'goal_changes' | 'hidden_cards'>): ReviewWarning[] {
  const out: ReviewWarning[] = []
  const prs = reviewPrs(detail)
  const unmerged = prs.filter(p => p.state === 'open' || p.state === 'closed')
  if (unmerged.length) {
    out.push({ key: 'unmerged_pr', text: `${unmerged.length} PR${unmerged.length === 1 ? ' is' : 's are'} not merged: ${unmerged.map(p => p.label).join(', ')}.` })
  }
  const unknown = prs.filter(p => p.state === 'unknown')
  if (unknown.length) {
    out.push({ key: 'unknown_pr', text: `${unknown.length} PR${unknown.length === 1 ? '' : 's'} named in the outcomes ${unknown.length === 1 ? 'is' : 'are'} not on a linked card, so the merged state is not known: ${unknown.map(p => p.label).join(', ')}.` })
  }
  const cancelled = detail.cards.filter(c => c.status === 'cancelled')
  if (cancelled.length) {
    out.push({ key: 'cancelled_card', text: `${cancelled.length} linked card${cancelled.length === 1 ? ' was' : 's were'} cancelled: ${cancelled.map(c => `#${c.id}`).join(', ')}.` })
  }
  if ((detail.goal_changes ?? []).length) {
    out.push({ key: 'goal_changed', text: 'The goal was changed after the loop started. Check the original goal on the left.' })
  }
  const bare = (detail.completion_outcomes ?? []).filter(outcomeLacksEvidence)
  if (bare.length) {
    out.push({ key: 'no_evidence', text: `${bare.length} outcome line${bare.length === 1 ? ' has' : 's have'} no evidence.` })
  }
  if (detail.hidden_cards > 0) {
    out.push({ key: 'hidden_cards', text: `${detail.hidden_cards} linked card${detail.hidden_cards === 1 ? '' : 's'} you cannot open ${detail.hidden_cards === 1 ? 'is' : 'are'} not shown.` })
  }
  return out
}

/** The goal the loop started with: the first change's old goal, else the current goal. */
export function originalGoal(detail: Pick<LoopDetail, 'goal' | 'goal_changes'>): string {
  const first = (detail.goal_changes ?? [])[0]
  return first?.old_goal ?? detail.goal
}

// ── the asking message ──────────────────────────────────────────────────────

/**
 * Where the quoted request links to (design §9.3 item 2). `chat:<id>` → the
 * owner bot's chat; `card:<id>` / `wake:<id>` → that card; `decision:<id>` →
 * the Needs You page. Anything else has no link.
 */
export function originLink(originRef: string | null, ownerBot: string): { to: string; label: string } | null {
  if (!originRef) return null
  const m = /^(chat|card|wake|decision):(\d+)$/.exec(originRef.trim())
  if (!m) return null
  const id = Number(m[2])
  switch (m[1]) {
    case 'chat': return { to: `/chat/${encodeURIComponent(ownerBot)}`, label: 'Open the chat' }
    case 'card':
    case 'wake': return { to: `/o/${id}`, label: `Open card #${id}` }
    case 'decision': return { to: '/needs-you', label: `Decision #${id}` }
    default: return null
  }
}

// ── Link cards ──────────────────────────────────────────────────────────────

/**
 * Card numbers typed or pasted into "Link cards": `901075`, `#901075`, a
 * pasted `/o/901075` link, separated by commas, spaces or new lines. Returns
 * the numbers (deduped, in order) and the tokens that are not card numbers.
 */
export function parseCardList(text: string): { ids: number[]; bad: string[] } {
  const ids: number[] = []
  const bad: string[] = []
  for (const tok of text.split(/[\s,;]+/).map(t => t.trim()).filter(Boolean)) {
    const id = parseCardNumberQuery(tok)
    if (id == null) bad.push(tok)
    else if (!ids.includes(id)) ids.push(id)
  }
  return { ids, bad }
}

/** "Today · 9:41 AM", "Yesterday · 4:10 PM", "Wed · 11:02 AM" within the week, else "Dec 1 · 11:02 AM" (Calm timeline rows). */
export function dayAndTime(iso: string | null | undefined, now = Date.now()): string {
  if (!iso) return ''
  const d = new Date(iso.includes('T') ? iso : `${iso.replace(' ', 'T')}Z`)
  if (Number.isNaN(d.getTime())) return ''
  const t = new Date(now)
  const startOfToday = new Date(t.getFullYear(), t.getMonth(), t.getDate()).getTime()
  const day = 86_400_000
  const time = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
  const ms = d.getTime()
  const label = ms >= startOfToday
    ? 'Today'
    : ms >= startOfToday - day
      ? 'Yesterday'
      : ms >= startOfToday - 6 * day
        ? d.toLocaleDateString([], { weekday: 'short' })
        : d.toLocaleDateString([], { month: 'short', day: 'numeric' })
  return `${label} · ${time}`
}

function whenPhrase(iso: string, now: number): string {
  const d = new Date(iso.includes('T') ? iso : `${iso.replace(' ', 'T')}Z`)
  if (Number.isNaN(d.getTime())) return ''
  const t = new Date(now)
  const startOfToday = new Date(t.getFullYear(), t.getMonth(), t.getDate()).getTime()
  const day = 86_400_000
  const ms = d.getTime()
  if (ms >= startOfToday) return `at ${d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`
  if (ms >= startOfToday - day) return 'yesterday'
  if (ms >= startOfToday - 6 * day) return `on ${d.toLocaleDateString([], { weekday: 'short' })}`
  return `on ${d.toLocaleDateString([], { month: 'short', day: 'numeric' })}`
}

function startedPhrase(iso: string, now: number): string {
  const d = new Date(iso.includes('T') ? iso : `${iso.replace(' ', 'T')}Z`)
  if (Number.isNaN(d.getTime())) return ''
  const t = new Date(now)
  const startOfToday = new Date(t.getFullYear(), t.getMonth(), t.getDate()).getTime()
  const days = Math.ceil((startOfToday - d.getTime()) / 86_400_000)
  if (days <= 0) return 'started today'
  if (days === 1) return 'started yesterday'
  return `started ${days} days ago`
}

/**
 * The one line under a loop's title (Figma 36:3910): who did what, how many
 * cards, when it started.
 *   review   "Operation Kit marked this loop complete at 9:41 AM · 3 cards · started 2 days ago"
 *   open     "Owned by Operation Kit · 3 cards · started 2 days ago"
 *   closed   "Closed on Tue · 3 cards · started 9 days ago"
 */
export function loopSummaryLine(
  d: Pick<LoopDetail, 'state' | 'completed_at' | 'closed_at' | 'created_at' | 'card_counts'>,
  ownerName: string,
  now = Date.now(),
): string {
  const n = d.card_counts.total
  const cards = n === 0 ? 'no cards yet' : `${n} card${n === 1 ? '' : 's'}`
  let lead: string
  if (d.state === 'review') lead = `${ownerName} marked this loop complete${d.completed_at ? ` ${whenPhrase(d.completed_at, now)}` : ''}`
  else if (d.state === 'closed' || d.state === 'dropped') lead = `${d.state === 'closed' ? 'Closed' : 'Dropped'}${d.closed_at ? ` ${whenPhrase(d.closed_at, now)}` : ''}`
  else lead = `Owned by ${ownerName}`
  return [lead, cards, startedPhrase(d.created_at, now)].filter(Boolean).join(' · ')
}
