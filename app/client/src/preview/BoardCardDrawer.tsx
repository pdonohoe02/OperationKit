import { useEffect, useMemo, useState, type MouseEvent } from 'react'
import { Building2, ExternalLink, Folder, GitPullRequest, Pencil } from 'lucide-react'
import type { Objective, ObjectiveStatus } from '@operationkit/shared'
import type { DecisionView } from '../../../shared/decision-briefing'
import { Button, CardDrawer, IconButton, SectionLabel, Timeline, TimelineRow, type TimelineKind } from '../components/ui'
import { api } from '../lib/api'
import { useNavigate } from '../context/nav'
import { actionStatusOf, statusActionsFor } from '../lib/statusActions'
import { boardLaneOf, LANE_META, type BoardLane } from '../lib/boardColumns'
import { actionErrorMessage, formatAbsoluteTime, formatRelativeTime, serverTimeMs } from '../lib/format'
import { loopRoute, needsYouDecisionRoute } from '../lib/routes'
import { ownerOf } from '../components/OwnerTag'
import { useCardLoop } from '../components/loop-page/cardLoops'
import { cardChipOf } from './PreviewCard'
import { InlineDecisionList } from '../components/decisions/InlineDecision'

/* ─────────────────────────────────────────────────────────
   Board card drawer (Calm redesign, obj 902312, Figma 36:3175; dark 70:3188,
   Clay 70:3235). Opens from a board card on the right (a bottom sheet on a
   phone) and is built on the shared CardDrawer (32:1453):

     status chip · title · "Owner · #id · opened 2d ago"
     GOAL               the card's completion goal (else its brief)
     WHY IT NEEDS YOU   orange lane only: what the person has to do
     SUMMARY            the last session summary
     PART OF THIS LOOP  the loop it is in + Operator's one sentence (comment 6)
     DETAILS            pull request, project, organization
     ACTIVITY           Timeline rows from data the server already has:
                        card events (worker progress, opened, last change),
                        decisions on the card, and its sub-cards
     footer             Close · Edit · Open full card · the status moves
                        (Send back / Mark done / Start / Reopen …)

   "Open full card" opens the existing card viewer (chat, terminal, review
   controls, briefs), so nothing the old click did is more than one step away.
   ───────────────────────────────────────────────────────── */

interface ProgressPeek {
  events?: Array<{ id: number; label: string | null; note: string | null; created_at: string }>
}

interface TimelineItem {
  key: string
  kind: TimelineKind
  text: string
  at: string
  cardId?: number
  refLabel?: string
  onOpenRef?: () => void
}

const MAX_ROWS = 12

/** "Today · 9:14 AM", "Yesterday · 4:10 PM", "Wed · 11:02 AM", "Nov 2 · 8:00 AM". */
export function timelineTime(iso: string, now: Date = new Date()): string {
  // SQLite writes UTC with no zone ("2026-12-06 14:03:00"): read it as UTC.
  const ms = serverTimeMs(iso)
  if (ms == null) return ''
  const t = new Date(ms)
  const time = t.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })
  const day = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()
  const days = Math.round((day(now) - day(t)) / 86_400_000)
  if (days === 0) return `Today · ${time}`
  if (days === 1) return `Yesterday · ${time}`
  if (days > 1 && days < 7) return `${t.toLocaleDateString(undefined, { weekday: 'short' })} · ${time}`
  return `${t.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })} · ${time}`
}

/** What the person has to do for a card in the orange lane, in plain words. */
export function needsYouReasonText(o: Objective): string[] {
  const out: string[] = []
  // obj 902605: the last run stopped early — say exactly why ("Stopped: ran out of memory (cap 12g).").
  if (o.status !== 'working' && o.last_end_sentence) out.push(o.last_end_sentence)
  if (o.ai_review_verdict === 'fail') out.push('The AI review failed. Read its findings, then send it back or mark it done.')
  if (o.ai_review_verdict === 'blocked') out.push('The AI review could not check the work. Look at it yourself.')
  if (o.has_blockers === true || Number(o.has_blockers) > 0) out.push('The bot is blocked and waiting on you.')
  if (Array.isArray(o.needs_secret) && o.needs_secret.length > 0) {
    out.push(`It is waiting on ${o.needs_secret.length === 1 ? 'a secret' : `${o.needs_secret.length} secrets`}: ${o.needs_secret.map(s => s.name).join(', ')}.`)
  }
  if (o.job_disposition === 'needs_review') out.push('The job finished by asking you something. Its question is in Needs you.')
  return out
}

/** The drawer's timeline rows, newest first. Pure, so it is tested on its own. */
export function buildCardTimeline(
  o: Objective,
  opts: {
    lane: BoardLane | null
    progress?: ProgressPeek | null
    decisions?: DecisionView[] | null
    subCards?: Objective[]
    onOpenCard?: (c: Objective) => void
    onOpenDecision?: (d: DecisionView) => void
  },
): TimelineItem[] {
  const items: TimelineItem[] = []
  if (o.created_at) {
    items.push({
      key: 'opened',
      kind: 'event',
      text: o.created_by_username ? `Card opened by ${o.created_by_username}` : 'Card opened',
      at: o.created_at,
    })
  }
  if (o.updated_at && opts.lane && o.updated_at !== o.created_at) {
    items.push({ key: 'now', kind: 'event', text: `Last change · now in ${LANE_META[opts.lane].label}`, at: o.updated_at })
  }
  for (const e of opts.progress?.events ?? []) {
    const text = [e.label, e.note].filter(Boolean).join(': ')
    if (text) items.push({ key: `p${e.id}`, kind: 'event', text, at: e.created_at })
  }
  for (const d of opts.decisions ?? []) {
    const open = () => opts.onOpenDecision?.(d)
    items.push({ key: `d${d.id}`, kind: 'decision', text: `Asked: ${d.briefing.question}`, at: d.created_at, onOpenRef: open })
    if (d.state === 'decided' && d.decided_at) {
      const opt = d.briefing.options.find(x => x.key === d.chosen)
      const choice = opt?.label ?? (d.decision_note || d.chosen || 'an answer')
      items.push({ key: `d${d.id}-done`, kind: 'decision', text: `Decided: ${choice}`, at: d.decided_at, onOpenRef: open })
    }
  }
  for (const c of opts.subCards ?? []) {
    items.push({
      key: `c${c.id}`,
      kind: 'card',
      text: `${c.title.replace(/^worker:\s*/i, '')} · ${cardChipOf(c).label}`,
      at: c.updated_at || c.created_at,
      cardId: c.id,
      onOpenRef: opts.onOpenCard ? () => opts.onOpenCard!(c) : undefined,
    })
  }
  return items
    .filter(i => serverTimeMs(i.at) != null)
    .sort((a, b) => (serverTimeMs(b.at) ?? 0) - (serverTimeMs(a.at) ?? 0))
    .slice(0, MAX_ROWS)
}

function ClampedText({ text, testId }: { text: string; testId: string }) {
  const [open, setOpen] = useState(false)
  const long = text.length > 320 || text.split('\n').length > 6
  return (
    <div className="flex flex-col items-start gap-1">
      <p data-testid={testId} className={`whitespace-pre-line break-words text-body text-primary [overflow-wrap:anywhere] ${open || !long ? '' : 'line-clamp-6'}`}>
        {text}
      </p>
      {long && (
        <Button size="xs" variant="ghost" onClick={() => setOpen(v => !v)} className="-ml-2 text-secondary">
          {open ? 'Show less' : 'Show all'}
        </Button>
      )}
    </div>
  )
}

export function BoardCardDrawer({
  objective: initial,
  subCards,
  onClose,
  onChangeStatus,
  onOpenFull,
  onEdit,
  onOpenCard,
  workspaceLabel,
}: {
  objective: Objective
  /** The card's sub-cards as the board knows them. */
  subCards?: Objective[]
  onClose: () => void
  onChangeStatus: (id: number, status: ObjectiveStatus) => void | Promise<void>
  /** Opens the full card viewer (chat, terminal, review controls). */
  onOpenFull: (o: Objective) => void
  onEdit?: (o: Objective) => void
  /** Open another card (a sub-card) in this drawer. */
  onOpenCard?: (o: Objective) => void
  workspaceLabel?: (slug: string) => string
}) {
  const navigate = useNavigate()
  const [detail, setDetail] = useState<Objective | null>(null)
  const [progress, setProgress] = useState<ProgressPeek | null>(null)
  const [decisions, setDecisions] = useState<DecisionView[] | null>(null)
  const [busy, setBusy] = useState<ObjectiveStatus | null>(null)
  const [moveError, setMoveError] = useState<string | null>(null)

  // The board list is slim (no brief / goal / summary): hydrate the full row,
  // and read the card's events and decisions. All best-effort — the drawer
  // renders from the board's row while they load, and a refused read just
  // leaves its rows out.
  useEffect(() => {
    let cancelled = false
    setDetail(null)
    setProgress(null)
    setDecisions(null)
    api.get<Objective>(`/objectives/${initial.id}`)
      .then(row => { if (!cancelled) setDetail(row) })
      .catch(() => {})
    api.get<ProgressPeek>(`/objectives/${initial.id}/progress?limit=8`)
      .then(p => { if (!cancelled) setProgress(p) })
      .catch(() => {})
    api.get<{ decisions?: DecisionView[] }>(`/decisions?objective_id=${initial.id}`)
      .then(r => { if (!cancelled) setDecisions(Array.isArray(r?.decisions) ? r.decisions : []) })
      .catch(() => {})
    return () => { cancelled = true }
  }, [initial.id])

  // Live scalars from the board (status, PR …) win over the one-off read.
  const o: Objective = useMemo(() => {
    if (!detail) return initial
    const live = Object.fromEntries(Object.entries(initial).filter(([, v]) => v !== undefined))
    return { ...detail, ...live } as Objective
  }, [detail, initial])

  const lane = boardLaneOf(o, subCards)
  const chip = cardChipOf(o, lane)
  const owner = ownerOf(o)
  const loop = useCardLoop(o.id)
  const goal = (o.completion_goal || o.description || '').trim()
  const summary = (o.last_session_summary || '').trim()
  const reasons = lane === 'needs' ? needsYouReasonText(o) : []
  // obj 902452: the card's pending decision, pinned above the goal with its answer buttons.
  const openDecisionIds = useMemo(() => (decisions ?? []).filter(d => d.state === 'open').map(d => d.id), [decisions])
  const actions = statusActionsFor(actionStatusOf(o))

  const timeline = useMemo(() => buildCardTimeline(o, {
    lane,
    progress,
    decisions,
    subCards,
    onOpenCard,
    onOpenDecision: d => navigate(needsYouDecisionRoute(d.id)),
  }), [o, lane, progress, decisions, subCards, onOpenCard, navigate])

  // The owner bot, as the design shows it ("Operation Kit · #902197 · opened 2d ago");
  // a card handed to a person still names the bot that did the work.
  const ownerName = owner.kind === 'bot' || owner.kind === 'external' ? owner.label : owner.handed_off_from_bot ?? owner.label
  const meta = [ownerName, `#${o.id}`, o.created_at ? `opened ${formatRelativeTime(o.created_at)}` : null]
    .filter(Boolean)
    .join(' · ')

  const move = async (target: ObjectiveStatus) => {
    setBusy(target)
    setMoveError(null)
    try {
      await onChangeStatus(o.id, target)
    } catch (e) {
      setMoveError(actionErrorMessage(e, 'Could not change the card. Try again.'))
    } finally {
      setBusy(null)
    }
  }

  const openLoop = (e?: MouseEvent) => {
    if (!loop) return
    // Plain click = in-app navigation; a modified click opens a new tab as usual.
    if (e && (e.metaKey || e.ctrlKey || e.shiftKey || e.button === 1)) return
    e?.preventDefault()
    navigate(loopRoute(loop.id))
  }

  const hasDetails = !!(o.pr_url || o.project_name || o.project || o.workspace)

  return (
    <CardDrawer
      open
      onClose={onClose}
      title={o.title}
      tone={chip.tone}
      statusLabel={chip.label}
      meta={meta}
      pinned={openDecisionIds.length > 0 ? (
        <section className="-mx-1 empty:hidden" data-testid="drawer-decision">
          <InlineDecisionList ids={openDecisionIds} from={() => ownerName} className="rounded-lg border border-sig-needs-text/30 bg-sig-needs-tint" />
        </section>
      ) : undefined}
      goal={goal ? <ClampedText text={goal} testId="drawer-goal" /> : undefined}
      loop={loop ? { title: loop.title, href: loopRoute(loop.id), onOpen: openLoop } : undefined}
      activity={
        timeline.length > 0 ? (
          <Timeline label="Activity">
            {timeline.map(i => (
              <TimelineRow
                key={i.key}
                kind={i.kind}
                time={timelineTime(i.at)}
                cardId={i.cardId}
                refLabel={i.refLabel}
                onOpenRef={i.onOpenRef}
              >
                <span title={formatAbsoluteTime(i.at)}>{i.text}</span>
              </TimelineRow>
            ))}
          </Timeline>
        ) : (
          <p className="text-body-sm text-secondary">Nothing has happened on this card yet.</p>
        )
      }
      actions={
        <>
          <div className="mr-auto flex flex-wrap items-center gap-1">
            <Button size="sm" variant="ghost" onClick={onClose}>Close</Button>
            {onEdit && (
              <IconButton size="sm" label="Edit card" onClick={() => onEdit(o)} className="text-secondary">
                <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
              </IconButton>
            )}
            <Button
              size="sm"
              variant="secondary"
              onClick={() => onOpenFull(o)}
              data-testid="drawer-open-full"
              title="Open the full card: chat, terminal, review and briefs"
              leftIcon={<ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />}
            >
              Open full card
            </Button>
          </div>
          {/* Least emphasis first, so the primary move (Mark done) sits at the far right. */}
          {[...actions].reverse().map(a => (
            <Button
              key={a.target}
              size="sm"
              variant={a.variant}
              loading={busy === a.target}
              disabled={busy != null}
              onClick={() => void move(a.target)}
              data-testid={`drawer-move-${a.target}`}
            >
              {a.label}
            </Button>
          ))}
        </>
      }
    >
      {moveError && (
        <p role="alert" data-testid="drawer-move-error" className="rounded-md bg-sig-bad-tint px-3 py-2 text-body-sm text-sig-bad-text">{moveError}</p>
      )}
      {reasons.length > 0 && (
        <section className="flex flex-col gap-1.5 rounded-lg bg-sig-needs-tint px-3 py-2.5" data-testid="drawer-needs-you">
          <SectionLabel>Why it needs you</SectionLabel>
          <ul className="flex flex-col gap-1 text-body-sm text-sig-needs-text">
            {reasons.map(r => <li key={r}>{r}</li>)}
          </ul>
        </section>
      )}
      {summary && (
        <section className="flex flex-col gap-1.5">
          <SectionLabel>Summary</SectionLabel>
          <ClampedText text={summary} testId="drawer-summary" />
        </section>
      )}
      {hasDetails && (
        <section className="flex flex-col gap-1.5">
          <SectionLabel>Details</SectionLabel>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-body-sm text-secondary">
            {o.pr_url && (
              <a href={o.pr_url} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 text-accent-text hover:underline">
                <GitPullRequest className="h-3.5 w-3.5" aria-hidden="true" />
                Pull request #{o.pr_number ?? ''}
              </a>
            )}
            {(o.project_name || o.project) && (
              <span className="inline-flex min-w-0 items-center gap-1">
                <Folder className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span className="truncate">{o.project_name || o.project}</span>
              </span>
            )}
            {o.workspace && (
              <span className="inline-flex min-w-0 items-center gap-1">
                <Building2 className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span className="truncate">{workspaceLabel ? workspaceLabel(o.workspace) : o.workspace}</span>
              </span>
            )}
          </div>
        </section>
      )}
    </CardDrawer>
  )
}
