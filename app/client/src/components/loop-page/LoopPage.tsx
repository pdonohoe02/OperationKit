import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import { Link, useLocation, useNavigate, useParams } from 'react-router-dom'
import { ArrowLeft, ArrowRightLeft, ChevronLeft, MessageSquareQuote, RotateCcw, Users, XCircle } from 'lucide-react'
import { NEEDS_YOU_LABELS, isNeedsYouReason, type DecisionView } from '@operationkit/shared'
import { Button, EmptyState, Field, Modal, PageContainer, Select, Skeleton, StatusChip, Textarea, cn } from '../ui'
import { toast } from '../ui/Toaster'
import { BotAvatarMini } from '../BotAvatarMini'
import { ago } from '../agent-chat/BotLiveStatus'
import { DecisionBriefing } from '../decisions/DecisionBriefing'
import { notifyNeedsYouChanged } from '../decisions/DecisionQA'
import { InlineDecision, useOpenDecisions } from '../decisions/InlineDecision'
import { useWebSocket } from '../../hooks/useWebSocket'
import { api, ApiError } from '../../lib/api'
import { avatarKey, useBotAvatars, type BotAvatarInfo } from '../../lib/botAvatars'
import { LOOPS_ROUTE, feedBackRoute } from '../../lib/routes'
import { notifyLoopsChanged } from '../loops/loops-api'
import { LOOP_FYI_LABEL, formatLoopId, parseLoopId } from '../../../../shared/loops'
import { closeLoop } from '../loops/closeLoops'
import { forgetCardLoops } from './cardLoops'
import { LoopCardsSection } from './LoopCardsSection'
import { LoopReviewActions, LoopReviewPanel } from './LoopReviewPanel'
import { LoopStatusPill } from './LoopStatusPill'
import { LoopTimeline } from './LoopTimeline'
import { UnstickButton } from './UnstickButton'
import { dayAndTime, loopSummaryLine, originLink, type LoopDetail, type LoopEventView } from './loopView'

/* The loop page, /loops/:id (obj 902223, card 7 of docs/design/LOOPS.md §9.3;
   Calm redesign 5/9, obj 902313, Figma 36:3910 / dark 70:3139 / mobile 38:651).

   Top to bottom: Loops / title breadcrumb → the title with its status chip
   (needs you orange, ready for review violet) and one summary line → owner bot
   with Hand off, helpers → Goal vs done when the loop waits for sign-off (§9.4)
   → goal beside who asked → needs you (each open decision is one row that opens
   its pop-up; cards that need a person) → cards (grouped, live) → timeline →
   decisions attached → the review footer (Close loop / Send back with a note).

   Reads `GET /api/loops/:id`. Live: a linked card's `objective_updated`
   broadcast refetches (debounced), plus a slow poll. Close / send back / drop /
   reopen are browser-only person actions (§10.2); the server decides who may,
   `viewer.can_close` only hides buttons that would be refused. Nothing here
   turns loops on: with `loops_enabled` off every read is 403 and the page says
   so. */

type PersonAction = 'close' | 'send-back' | 'drop' | 'reopen'

const ACTION_TEXT: Record<PersonAction, { title: string; button: string; noteLabel: string; noteRequired: boolean; done: string }> = {
  close: { title: 'Close this loop', button: 'Close loop', noteLabel: 'Note (optional)', noteRequired: false, done: 'Loop closed' },
  'send-back': { title: 'Send this loop back', button: 'Send back', noteLabel: 'What is still missing?', noteRequired: true, done: 'Sent back to the bot' },
  drop: { title: 'Drop this loop', button: 'Drop loop', noteLabel: 'Why is this not being done?', noteRequired: true, done: 'Loop dropped' },
  reopen: { title: 'Reopen this loop', button: 'Reopen', noteLabel: 'Note (optional)', noteRequired: false, done: 'Loop reopened' },
}

const POLL_MS = 30_000

/** The Calm small-caps section label, as a literal heading (the app map reads its words). */
const LABEL = 'text-caption font-medium uppercase tracking-eyebrow text-secondary'

function humanError(e: unknown): string {
  return e instanceof Error ? e.message : 'Something went wrong'
}

/**
 * A loop's page. `/loops/:id` reads the id from the route. The Feed's foldable
 * two-pane view (obj 902317) passes `id` and `pane`: the same page in the right
 * pane, one column wide, no breadcrumb (the Feed list is beside it).
 *
 * The Feed's drill-in (obj 902414, below 1280px) passes `id` and `onBack`: the
 * whole page, full-width, with a Back button where the breadcrumb was.
 * `onMissing` tells it the loop is gone (404), so the Feed can go back to its
 * list and say so instead of showing an empty page.
 */
export function LoopPage({ id, pane = false, onBack, onMissing }: {
  id?: number
  pane?: boolean
  /** Drill-in: Back to the list it was opened from (replaces the breadcrumb). */
  onBack?: () => void
  /** The loop was not found, or this person cannot see it (HTTP 404). */
  onMissing?: () => void
} = {}) {
  const params = useParams<{ id: string }>()
  const navigate = useNavigate()
  const location = useLocation()
  const loopId = id ?? parseLoopId(params.id ?? '')
  const [detail, setDetail] = useState<LoopDetail | null>(null)
  const [error, setError] = useState<{ status: number; message: string } | null>(null)
  // Every decision on this loop: open ones (still on the loop) sit under Needs you, decided ones under Decisions attached.
  const [allDecisions, setAllDecisions] = useState<DecisionView[]>([])
  const [reviewDecision, setReviewDecision] = useState<number | null>(null)
  const [older, setOlder] = useState<LoopEventView[]>([])
  const [olderCursor, setOlderCursor] = useState<number | null | undefined>(undefined)
  const [loadingOlder, setLoadingOlder] = useState(false)
  const [action, setAction] = useState<PersonAction | null>(null)
  const [handoff, setHandoff] = useState(false)
  const bots = useBotAvatars()
  // A ref, so a new callback each render does not refetch the loop.
  const onMissingRef = useRef(onMissing)
  onMissingRef.current = onMissing

  const load = useCallback(async () => {
    if (!loopId) return
    try {
      const d = await api.get<LoopDetail>(`/loops/${loopId}`)
      setDetail(d)
      setError(null)
      // Ask for the loop's decisions only when it has some: an open one, or a decision on its timeline.
      if (d.decisions.length > 0 || d.timeline.events.some(e => e.decision_id != null)) {
        try {
          const r = await api.get<{ decisions: DecisionView[] }>(`/decisions?loop_id=${loopId}`)
          setAllDecisions(r.decisions ?? [])
        } catch {
          setAllDecisions([])
        }
      } else {
        setAllDecisions([])
      }
    } catch (e) {
      const status = e instanceof ApiError ? e.status : 0
      setError({ status, message: humanError(e) })
      if (status === 404) onMissingRef.current?.()
    }
  }, [loopId])

  useEffect(() => {
    setDetail(null)
    setOlder([])
    setOlderCursor(undefined)
    void load()
    const t = setInterval(() => { void load() }, POLL_MS)
    return () => clearInterval(t)
  }, [load])

  // Live card status (design §9.3): refetch when a linked card changes.
  const cardIds = useMemo(() => new Set((detail?.cards ?? []).map(c => c.id)), [detail])
  const refetchTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => () => { if (refetchTimer.current) clearTimeout(refetchTimer.current) }, [])
  useWebSocket(msg => {
    if (msg.type !== 'objective_updated') return
    const id = (msg.payload as { id?: number } | undefined)?.id
    if (id == null || !cardIds.has(id)) return
    if (refetchTimer.current) clearTimeout(refetchTimer.current)
    refetchTimer.current = setTimeout(() => { void load() }, 800)
  }, detail?.workspace)

  // obj 902452: the open decisions to answer here: the loop's own and every one on a card it links
  // (`detail.decisions` already holds both; a card's own `decision_ids` covers one the loop list
  // misses). Each is read by id, because a card decision raised before the card joined the loop
  // has no loop_id and is not in `/decisions?loop_id=` — that gap left #902433 with only "Open card".
  const openDecisionIds = useMemo(() => [
    ...(detail?.decisions ?? []).map(x => x.id),
    ...(detail?.cards ?? []).flatMap(c => (c.group === 'needs_you' ? c.decision_ids ?? [] : [])),
  ], [detail])
  const { decisions, remove: forgetDecision } = useOpenDecisions(openDecisionIds)
  const decided = useMemo(() => allDecisions.filter(x => x.state === 'decided'), [allDecisions])

  const botInfo = useCallback((slug: string): BotAvatarInfo | null => bots.get(avatarKey(slug)) ?? null, [bots])
  const botName = useCallback((slug: string) => botInfo(slug)?.name ?? slug, [botInfo])
  const personName = useCallback((id: string) => {
    if (detail?.requested_by && String(detail.requested_by.id) === id) return detail.requested_by.username ?? 'The person who asked'
    if (detail?.closed_by && String(detail.closed_by.id) === id) return detail.closed_by.username ?? 'A person'
    return 'A person'
  }, [detail])

  async function loadOlder() {
    if (!detail) return
    const cursor = olderCursor === undefined ? detail.timeline.next_before : olderCursor
    if (cursor == null) return
    setLoadingOlder(true)
    try {
      const r = await api.get<{ events: LoopEventView[]; next_before: number | null }>(`/loops/${detail.id}/timeline?before=${cursor}`)
      setOlder(prev => [...prev, ...r.events])
      setOlderCursor(r.next_before)
    } catch (e) {
      toast.error('Could not load older items', { description: humanError(e) })
    } finally {
      setLoadingOlder(false)
    }
  }

  const crumbs = (title: string) => (
    <nav aria-label="Breadcrumb" className="flex min-w-0 flex-wrap items-center gap-1.5 text-caption text-secondary">
      <Link to={LOOPS_ROUTE} className="rounded-sm hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-focus">Loops</Link>
      <span aria-hidden="true">/</span>
      <span className="min-w-0 truncate text-primary">{title}</span>
    </nav>
  )
  // Drill-in (obj 902414): Back at the start of the header, where the breadcrumb was.
  const backButton = onBack ? (
    <Button
      size="sm"
      variant="ghost"
      aria-label="Back to the feed"
      data-testid="feed-back"
      onClick={onBack}
      className="-ml-2 self-start"
      leftIcon={<ChevronLeft aria-hidden="true" className="h-4 w-4" />}
    >
      Back
    </Button>
  ) : null
  // A closed or dropped loop (obj 902675): the way back to the Feed, beside Reopen. In the Feed's
  // drill-in it is the same Back as the header's; on the loop's own page it opens the Feed with
  // the filters it had when this loop was opened from it.
  const backToFeed = () => {
    if (onBack) onBack()
    else navigate(feedBackRoute((location.state as { feedSearch?: unknown } | null)?.feedSearch))
  }
  const lead = (title: string) => backButton ?? (!pane && crumbs(title))
  const header = (title: string) => (
    <header className="mb-6 flex flex-col gap-3">
      {lead(title)}
      <h1 className="text-title text-primary sm:text-page-title">{title}</h1>
    </header>
  )

  if (!loopId) {
    return (
      <PageContainer>
        {header('Loop')}
        <EmptyState title="That is not a loop number" description="Loop links look like /loops/12." />
      </PageContainer>
    )
  }

  if (!detail) {
    return (
      <PageContainer>
        {header(formatLoopId(loopId))}
        {error ? (
          <div role="alert" data-testid="loop-page-error" className="rounded-xl border border-line-default bg-raised px-4 py-6 text-center text-body-sm text-primary">
            {error.status === 404
              ? `Loop ${formatLoopId(loopId)} was not found, or you cannot see it.`
              : error.status === 403
                ? `Loops are not available to you here: ${error.message}`
                : <>Could not load the loop: {error.message} <button type="button" className="ml-1 text-accent-text hover:underline" onClick={() => void load()}>Try again</button></>}
          </div>
        ) : (
          <div className="space-y-3" aria-busy="true" aria-label="Loading the loop">
            <Skeleton className="h-16 w-full" />
            <Skeleton className="h-32 w-full" />
            <Skeleton className="h-48 w-full" />
          </div>
        )}
      </PageContainer>
    )
  }

  const d = detail
  const owner = botInfo(d.owner_bot)
  const canEdit = !!d.viewer?.can_edit && (d.state === 'open' || d.state === 'review')
  const canClose = !!d.viewer?.can_close
  const canUnstick = !!d.can_unstick && !!d.viewer?.can_edit && d.state === 'open'
  const origin = originLink(d.origin_ref, d.owner_bot)
  const lastGoalChange = (d.goal_changes ?? []).at(-1)
  // A card in Needs you for a reason that is not a decision (its decision is answered above).
  const cardsOtherAsk = d.cards.filter(c => c.group === 'needs_you' && c.needs_you.some(r => r !== 'decision'))
  const timeline = [...d.timeline.events, ...older]
  const hasMore = (olderCursor === undefined ? d.timeline.next_before : olderCursor) != null
  const inReview = d.state === 'review'
  const reviewing = decisions.find(x => x.id === reviewDecision) ?? null

  return (
    <PageContainer width="default" className={pane ? 'max-w-none sm:py-5' : 'max-w-[1040px]'}>
      {/* 1. Header: Loops / title, the title with its status chip, one summary line, then owner (Hand off), helpers. */}
      <section className="mb-6 flex flex-col gap-3" data-testid="loop-header" data-loop-id={d.id}>
        {lead(d.title)}
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
          <h1 className={cn('min-w-0 break-words text-title text-primary', !pane && 'sm:text-page-title')}>{d.title}</h1>
          <LoopStatusPill status={d.display_status} label={d.status_label} />
          {d.completion_kind === 'fyi' && <span data-testid="loop-fyi" className="text-caption text-secondary">{LOOP_FYI_LABEL}</span>}
        </div>
        <p className="text-body-sm text-secondary" data-testid="loop-summary-line">{loopSummaryLine(d, botName(d.owner_bot))}</p>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-caption text-secondary">
          <span className="font-mono text-tertiary">{d.ref}</span>
          <span className="inline-flex items-center gap-1" data-testid="loop-owner">
            {owner && <BotAvatarMini info={owner} />}
            Owner: <Link to={`/chat/${encodeURIComponent(d.owner_bot)}`} className="text-primary hover:text-accent-text">{botName(d.owner_bot)}</Link>
          </span>
          {canEdit && (
            <Button size="xs" variant="ghost" leftIcon={<ArrowRightLeft className="h-3 w-3" />} onClick={() => setHandoff(true)} data-testid="loop-handoff-open">Hand off</Button>
          )}
          {d.helpers.length > 0 && (
            <span className="inline-flex flex-wrap items-center gap-1" data-testid="loop-helpers">
              <Users className="h-3 w-3 text-tertiary" aria-hidden="true" /> Helpers:
              {d.helpers.map(h => {
                const info = botInfo(h)
                return <span key={h} className="inline-flex items-center gap-1 text-primary">{info && <BotAvatarMini info={info} />}{botName(h)}</span>
              })}
            </span>
          )}
          <span className="text-tertiary">{d.workspace}</span>
          {d.health === 'stuck' && d.stuck_reason && d.state === 'open' && <span className="text-sig-bad-text" data-testid="loop-stuck-reason">Stuck: {d.stuck_reason}</span>}
          {/* obj 902669: the same wake the sweep queues, right away. Shown on a Stuck loop; a loop that needs a person has it in the note below. */}
          {canUnstick && !d.needs_person_reason && (
            <UnstickButton loopId={d.id} loopRef={d.ref} onDone={() => { void load() }} />
          )}
          {canClose && (d.state === 'open' || d.state === 'review') && (
            <Button size="xs" variant="ghost" leftIcon={<XCircle className="h-3 w-3" />} onClick={() => setAction('drop')} className="ml-auto" data-testid="loop-drop-open">Drop</Button>
          )}
        </div>
        {d.state === 'open' && d.unstick_stage && d.unstick_stage !== 'person' && d.unstick_stage !== 'handled' && (
          <p className="text-caption text-secondary" data-testid="loop-unstick-waking">
            {botName(d.owner_bot)} was woken to unstick this loop{d.unstick_stage === 'fallback' ? ' (the fallback bot)' : ''}. Its answer will show on the timeline.
          </p>
        )}
        {d.state === 'open' && d.needs_person_reason && (
          <div className="flex flex-wrap items-center gap-2 rounded-lg bg-sig-needs-tint px-3 py-2 text-body-sm text-primary" data-testid="loop-needs-person">
            <span className="min-w-0 flex-1">
              <span className="font-medium text-sig-needs-text">This loop needs you.</span> The bots could not get it moving: {d.needs_person_reason}
            </span>
            {canUnstick && <UnstickButton loopId={d.id} loopRef={d.ref} label="Try Unstick again" size="sm" onDone={() => { void load() }} />}
          </div>
        )}
        {(d.state === 'closed' || d.state === 'dropped') && (
          <div className="flex flex-wrap items-center gap-2 rounded-lg bg-inset px-3 py-2 text-body-sm text-primary" data-testid="loop-ended">
            <span>
              {d.state === 'closed' ? 'Closed' : 'Dropped'}
              {d.closed_by?.username ? ` by ${d.closed_by.username}` : ''}
              {d.closed_at ? ` ${ago(d.closed_at)}` : ''}
              {d.close_note ? `: ${d.close_note}` : '.'}
            </span>
            {/* In the Feed's side pane the list is already beside the loop: no button there. */}
            {(canClose || !pane) && (
              <div className="ml-auto flex flex-wrap items-center gap-2">
                {canClose && (
                  <Button size="sm" leftIcon={<RotateCcw className="h-3.5 w-3.5" />} onClick={() => setAction('reopen')} data-testid="loop-reopen-open">Reopen</Button>
                )}
                {!pane && (
                  <Button size="sm" variant="primary" leftIcon={<ArrowLeft className="h-3.5 w-3.5" />} onClick={backToFeed} data-testid="loop-back-to-feed">Back to Loops</Button>
                )}
              </div>
            )}
          </div>
        )}
      </section>

      {/* 2. Goal vs done (Figma 36:3910): above everything else while the loop waits for sign-off. */}
      {inReview && <LoopReviewPanel detail={d} ownerName={botName(d.owner_bot)} stacked={pane} />}

      {/* 3. Goal and context, beside who asked. In review the goal sits in the panel above. */}
      <div className={cn('mb-8 grid gap-4', !inReview && !pane && 'md:grid-cols-2')}>
        {!inReview && (
          <section className="flex min-w-0 flex-col gap-2 rounded-xl border border-line-default bg-raised p-4 sm:p-5" aria-labelledby="loop-goal-title" data-testid="loop-goal">
            <h2 id="loop-goal-title" className={LABEL}>Goal · what you asked for</h2>
            <p className="whitespace-pre-wrap break-words text-body-strong text-primary">{d.goal}</p>
            {lastGoalChange && (
              <details className="text-caption text-secondary" data-testid="loop-goal-changed">
                <summary className="cursor-pointer select-none hover:text-primary">
                  Goal changed by {lastGoalChange.actor_type === 'bot' ? botName(lastGoalChange.actor) : personName(lastGoalChange.actor)} on {new Date(lastGoalChange.at).toLocaleDateString()}
                  {(d.goal_changes ?? []).length > 1 ? ` (${(d.goal_changes ?? []).length} changes)` : ''}
                </summary>
                <ol className="mt-1 space-y-1 border-l border-line-default pl-3">
                  {(d.goal_changes ?? []).map(g => (
                    <li key={g.id}><span className="text-tertiary">Before {new Date(g.at).toLocaleDateString()}:</span> <span className="whitespace-pre-wrap text-primary">{g.old_goal}</span></li>
                  ))}
                </ol>
              </details>
            )}
            {d.context && <p className="whitespace-pre-wrap break-words text-body-sm text-secondary">{d.context}</p>}
          </section>
        )}
        <section className="flex min-w-0 flex-col gap-2 rounded-xl border border-line-default bg-raised p-4 sm:p-5" aria-labelledby="loop-asked-title" data-testid="loop-asked-by">
          <h2 id="loop-asked-title" className="flex flex-wrap items-center gap-1.5 text-caption font-medium uppercase tracking-eyebrow text-secondary">
            <MessageSquareQuote className="h-3.5 w-3.5" aria-hidden="true" />
            {d.requested_by ? `Asked by ${d.requested_by.username ?? 'a person'}` : d.origin_kind === 'wake' ? 'Started by High Agency' : 'Started by the bot'}
            <span className="font-normal normal-case tracking-normal text-tertiary">· {ago(d.created_at)}</span>
          </h2>
          {/* In review the request is already quoted beside the goal above. */}
          {inReview ? null : d.origin_excerpt ? (
            <blockquote className="whitespace-pre-wrap break-words border-l-2 border-line-strong pl-3 text-body-sm text-primary">{d.origin_excerpt}</blockquote>
          ) : (
            <p className="text-body-sm text-tertiary">No request text was kept.</p>
          )}
          {origin && <Link to={origin.to} className="w-fit text-caption text-accent-text hover:underline" data-testid="loop-origin-link">{origin.label}</Link>}
          {d.origin_why && <p className="text-body-sm text-secondary"><span className="text-tertiary">Why, as {botName(d.owner_bot)} read it:</span> {d.origin_why}</p>}
        </section>
      </div>

      {/* 4. Needs you: hidden when empty. Every decision shows HERE with its question and answer
          buttons (obj 902452: never just "Open card"); "Full briefing" opens its pop-up. A card is
          listed on its own only for a reason that is not a decision (blocked, a secret, its ceiling). */}
      {(decisions.length > 0 || cardsOtherAsk.length > 0 || d.hidden_decisions > 0) && (
        <section className="mb-8 flex flex-col gap-2" aria-labelledby="loop-needs-title" data-testid="loop-needs-you">
          <div className="flex items-center gap-2">
            <h2 id="loop-needs-title" className="text-heading text-primary">Needs you</h2>
            <StatusChip tone="needs">{decisions.length + cardsOtherAsk.length}</StatusChip>
          </div>
          {decisions.length > 0 && (
            <div className="divide-y divide-line-default rounded-xl border border-line-default bg-raised">
              {decisions.map(dec => {
                const card = dec.objective_id != null ? d.cards.find(c => c.id === dec.objective_id) : undefined
                return (
                  <div key={dec.id} data-testid="loop-decision" data-decision-id={dec.id}>
                    <InlineDecision
                      decision={dec}
                      from={botName(dec.agent_slug ?? d.owner_bot)}
                      label={card ? <Link to={`/o/${card.id}`} className="hover:text-accent-text"><span className="tabular-nums text-tertiary">#{card.id}</span> {card.title}</Link> : undefined}
                      onOpenFull={() => setReviewDecision(dec.id)}
                      onAnswered={() => { forgetDecision(dec.id); void load() }}
                    />
                  </div>
                )
              })}
            </div>
          )}
          {cardsOtherAsk.length > 0 && (
            <ul className="divide-y divide-line-default rounded-xl border border-line-default bg-raised">
              {cardsOtherAsk.map(c => (
                <li key={c.id} className="flex flex-wrap items-center gap-2 px-3 py-2.5 text-body-sm" data-testid="loop-needs-card" data-card-id={c.id}>
                  <Link to={`/o/${c.id}`} className="min-w-0 flex-1 truncate text-primary hover:text-accent-text"><span className="tabular-nums text-tertiary">#{c.id}</span> {c.title}</Link>
                  <span className="text-caption text-secondary">{otherAskText(c)}</span>
                  <Link to={`/o/${c.id}`} className="text-caption text-accent-text hover:underline">Open card</Link>
                </li>
              ))}
            </ul>
          )}
          {d.hidden_decisions > 0 && (
            <p className="text-caption text-tertiary">{d.hidden_decisions} open decision{d.hidden_decisions === 1 ? '' : 's'} on cards you cannot open.</p>
          )}
        </section>
      )}

      {/* 5. Cards */}
      <div className="mb-8">
        <LoopCardsSection loopId={d.id} cards={d.cards} hiddenCards={d.hidden_cards} canEdit={canEdit} onChanged={() => { notifyLoopsChanged(); void load() }} botName={botName} />
      </div>

      {/* 6. Timeline */}
      <section aria-labelledby="loop-timeline-title" className="mb-8 flex flex-col gap-3">
        <h2 id="loop-timeline-title" className={LABEL}>Timeline</h2>
        <LoopTimeline events={timeline} hasMore={hasMore} loadingMore={loadingOlder} onLoadMore={() => void loadOlder()} botName={botName} personName={personName} />
      </section>

      {/* 7. Decisions attached: what was already decided on this loop. */}
      {decided.length > 0 && (
        <section aria-labelledby="loop-decided-title" className="mb-8 flex flex-col gap-2" data-testid="loop-decisions-attached">
          <h2 id="loop-decided-title" className={LABEL}>Decisions attached</h2>
          <ul className="flex flex-col gap-1">
            {decided.map(dec => (
              <li key={dec.id} className="flex flex-col" data-testid="loop-decided" data-decision-id={dec.id}>
                <span className="text-body-sm font-medium text-primary">{decidedChoice(dec)}</span>
                <span className="text-caption text-secondary">{decidedMeta(dec)}</span>
              </li>
            ))}
          </ul>
        </section>
      )}

      {/* The review footer: Close loop / Send back, pinned to the bottom while the loop waits for review. */}
      {inReview && canClose && (
        <LoopReviewActions onClose={() => setAction('close')} onSendBack={() => setAction('send-back')} />
      )}

      {reviewing && (
        <Modal open onClose={() => setReviewDecision(null)} labelledBy="loop-decision-title" size="lg">
          <div className="max-h-[80dvh] overflow-y-auto p-5" data-testid="loop-decision-dialog">
            <p className="text-caption text-secondary">Loop: {d.title} · from {botName(reviewing.agent_slug ?? d.owner_bot)}</p>
            <h2 id="loop-decision-title" className="mb-3 mt-1 text-heading text-primary">{reviewing.briefing.question || 'A decision is waiting'}</h2>
            <DecisionBriefing
              decision={reviewing}
              botName={botName(reviewing.agent_slug ?? d.owner_bot)}
              stickyActions
              onChange={next => {
                setAllDecisions(prev => prev.map(x => (x.id === next.id ? next : x)))
                if (next.state !== 'open') { setReviewDecision(null); forgetDecision(next.id); notifyNeedsYouChanged(); notifyLoopsChanged(); void load() }
              }}
            />
          </div>
        </Modal>
      )}
      {action && (
        <PersonActionModal
          loop={d}
          action={action}
          onCancel={() => setAction(null)}
          onDone={next => {
            setAction(null)
            forgetCardLoops(d.cards.map(c => c.id))
            if (next) setDetail(prev => (prev ? { ...prev, ...next, viewer: prev.viewer } : prev))
            notifyNeedsYouChanged()
            notifyLoopsChanged()
            void load()
          }}
        />
      )}
      {handoff && (
        <HandoffModal
          loop={d}
          bots={bots}
          onCancel={() => setHandoff(false)}
          onDone={() => { setHandoff(false); notifyLoopsChanged(); void load() }}
        />
      )}
    </PageContainer>
  )
}

/** Why a card waits on a person when it is not a decision: "Blocked", "Over its spend ceiling". */
function otherAskText(c: LoopDetail['cards'][number]): string {
  return c.needs_you.filter(r => r !== 'decision').map(r => (isNeedsYouReason(r) ? NEEDS_YOU_LABELS[r] : r.replace(/_/g, ' '))).join(', ')
}

/** What was chosen on a decided decision: the option's words, else the person's own answer. */
function decidedChoice(dec: DecisionView): string {
  const option = dec.briefing.options.find(o => o.key === dec.chosen)
  return option?.label ?? (dec.decision_note?.trim() || dec.chosen || 'Decided')
}

/** "Asked: Merge without a deploy? · Decided by operator · Today · 8:52 AM" */
function decidedMeta(dec: DecisionView): string {
  return [
    dec.briefing.question ? `Asked: ${dec.briefing.question}` : null,
    dec.decided_by ? `Decided by ${dec.decided_by}` : 'Decided',
    dec.decided_at ? dayAndTime(dec.decided_at) : null,
  ].filter(Boolean).join(' · ')
}

function PersonActionModal({ loop, action, onCancel, onDone }: {
  loop: LoopDetail
  action: PersonAction
  onCancel: () => void
  onDone: (next: Partial<LoopDetail> | null) => void
}) {
  const t = ACTION_TEXT[action]
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // obj 902832: Close also marks the loop's safe review cards done, unless the box is unticked.
  const eligible = action === 'close' ? loop.close_cards?.eligible ?? [] : []
  const held = action === 'close' ? loop.close_cards?.held ?? [] : []
  const [alsoCards, setAlsoCards] = useState(true)
  async function submit(e: FormEvent) {
    e.preventDefault()
    if (t.noteRequired && !note.trim()) { setError('A note is required, so the bot knows what to do next.'); return }
    setBusy(true)
    setError(null)
    try {
      if (action === 'close') {
        const r = await closeLoop(loop, { closeReviewCards: alsoCards && eligible.length > 0, note: note.trim(), notify: false, after: () => onDone(null) })
        onDone((r.loop as Partial<LoopDetail> | undefined) ?? null)
        return
      }
      const r = await api.post<{ loop?: Partial<LoopDetail> }>(`/loops/${loop.id}/${action}`, { note: note.trim() || undefined })
      toast.success(`${t.done}: ${loop.ref}`)
      onDone(r?.loop ?? null)
    } catch (err) {
      setError(humanError(err))
    } finally {
      setBusy(false)
    }
  }
  return (
    <Modal open onClose={onCancel} labelledBy="loop-action-title" size="md">
      <form noValidate onSubmit={e => void submit(e)} className="p-5" data-testid="loop-action-modal" data-action={action}>
        <h2 id="loop-action-title" className="text-heading text-primary">{t.title}</h2>
        <p className="mt-1 text-body-sm text-secondary">{loop.ref} {loop.title}</p>
        <div className="mt-4">
          <Field label={t.noteLabel} required={t.noteRequired}>
            <Textarea rows={3} value={note} onChange={e => setNote(e.target.value)} autoFocus data-testid="loop-action-note" />
          </Field>
        </div>
        {eligible.length > 0 && (
          <label className="mt-3 flex items-start gap-2 text-body-sm text-primary" data-testid="loop-close-cards-option">
            <input
              type="checkbox"
              className="mt-0.5 h-4 w-4 accent-[color:var(--accent-solid)]"
              checked={alsoCards}
              onChange={e => setAlsoCards(e.target.checked)}
              data-testid="loop-close-cards-checkbox"
            />
            <span>Also mark {eligible.length} review {eligible.length === 1 ? 'card' : 'cards'} done</span>
          </label>
        )}
        {held.length > 0 && (
          <div className="mt-3 text-body-sm text-secondary" data-testid="loop-close-held">
            <p>{held.length === 1 ? 'This card stays open:' : 'These cards stay open:'}</p>
            <ul className="mt-1 list-disc pl-5">
              {held.map(h => (
                <li key={h.id} className="[overflow-wrap:anywhere]">#{h.id} {h.title}: {h.reasons.join(', ')}</li>
              ))}
            </ul>
          </div>
        )}
        {error && <p role="alert" className="mt-2 text-body-sm text-sig-bad-text">{error}</p>}
        <div className="mt-4 flex justify-end gap-2">
          <Button type="button" variant="ghost" onClick={onCancel}>Cancel</Button>
          <Button type="submit" variant={action === 'drop' ? 'danger' : 'primary'} loading={busy} data-testid="loop-action-submit">{t.button}</Button>
        </div>
      </form>
    </Modal>
  )
}

function HandoffModal({ loop, bots, onCancel, onDone }: {
  loop: LoopDetail
  bots: Map<string, BotAvatarInfo>
  onCancel: () => void
  onDone: () => void
}) {
  const options = useMemo(() => {
    const seen = new Map<string, BotAvatarInfo>()
    for (const b of bots.values()) if (b.slug !== loop.owner_bot && !seen.has(b.slug)) seen.set(b.slug, b)
    return [...seen.values()].sort((a, b) => a.name.localeCompare(b.name)).map(b => ({ value: b.slug, label: b.name }))
  }, [bots, loop.owner_bot])
  const [toBot, setToBot] = useState('')
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  async function submit(e: FormEvent) {
    e.preventDefault()
    if (!toBot) { setError('Pick the bot that takes over.'); return }
    setBusy(true)
    setError(null)
    try {
      await api.post(`/loops/${loop.id}/handoff`, { to_bot: toBot, note: note.trim() || undefined })
      toast.success(`${loop.ref} handed off`)
      onDone()
    } catch (err) {
      setError(humanError(err))
    } finally {
      setBusy(false)
    }
  }
  return (
    <Modal open onClose={onCancel} labelledBy="loop-handoff-title" size="md">
      <form noValidate onSubmit={e => void submit(e)} className="p-5" data-testid="loop-handoff-modal">
        <h2 id="loop-handoff-title" className="text-heading text-primary">Hand off {loop.ref}</h2>
        <p className="mt-1 text-body-sm text-secondary">The new owner runs the loop from here. The current owner stays on as a helper.</p>
        <div className="mt-4 space-y-3">
          <Field label="New owner">
            <Select value={toBot} onChange={v => setToBot(v)} options={options} placeholder="Pick a bot" />
          </Field>
          <Field label="Note for the new owner (optional)">
            <Textarea rows={3} value={note} onChange={e => setNote(e.target.value)} />
          </Field>
        </div>
        {error && <p role="alert" className="mt-2 text-body-sm text-sig-bad-text">{error}</p>}
        <div className="mt-4 flex justify-end gap-2">
          <Button type="button" variant="ghost" onClick={onCancel}>Cancel</Button>
          <Button type="submit" variant="primary" loading={busy}>Hand off</Button>
        </div>
      </form>
    </Modal>
  )
}

export default LoopPage
