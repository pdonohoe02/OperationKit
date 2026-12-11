import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode } from 'react'
import { useLocation, useNavigate, useSearchParams } from 'react-router-dom'
import { ChevronDown, ChevronRight, History } from 'lucide-react'
import { LoopBulkCloseBar, LoopCloseControls, useLoopCloseSelection } from '../loops/closeLoops'
import {
  NEEDS_YOU_LABELS,
  OWN_ANSWER_CHOICE,
  chosenLabel,
  stackAfterAnswer,
  stackMove,
  type DecidedHistoryItem,
  type DecisionView,
  type HumanBlockerCard,
  type HumanBlockerLoop,
  type HumanBlockersResponse,
} from '@operationkit/shared'
import { api } from '../../lib/api'
import { useAuth } from '../../context/AuthContext'
import { loopRoute, FEED_ROUTE, NEEDS_YOU_DECISION_PARAM } from '../../lib/routes'
import { Alert, DecisionItem, LoopFeedItem, Skeleton, type ChipTone } from '../ui'
import { ago, clock } from '../agent-chat/BotLiveStatus'
import { DecisionBriefing } from './DecisionBriefing'
import { SavedAnswers } from './SavedAnswers'
import { AskedAt } from './AskedAt'
import { DecisionPopup, AUTO_ADVANCE_MS, whoAsked, type QueueItem } from './DecisionPopup'
import { LoopChip } from '../loop-page/LoopChip'
import { singleWorkspace, useLoopFeed, useLoopsSummary, type LoopFeedItem as LoopRow } from '../loops/loops-api'
import { ChiefOfStaffBox, useChatBots } from './ChiefOfStaffBox'
import { refreshNeedsYouQueue } from './needsYouStore'
import { decisionWhat, displayName, greeting, cardsText, lastActionText, loopCardTotal, summaryLine } from './home-view'
import { useDrillIn } from '../../lib/foldLayout'
import { cn } from '../ui/cn'
import { NeedsAccessRows, useAccessNeeds } from './AccessConnect'

export { AUTO_ADVANCE_MS }

/* Needs you — the home of the Calm redesign (obj 902311, card 3/9; Figma
   "Home / Needs you" 35:2, dark 70:3085, Clay 70:3213; phone 38:2).

     Good morning, Operator
     3 decisions need you. 2 loops are ready to close. 4 are running.
     Decisions 3        each tied to its LOOP: question, one-line what,
                        bot · loop: name · when, orange Needs you, Review
     Ready to close 2   loops their bot marked complete: violet Ready for review + goal
     Running 4          loops at work: goal line + the last action
     To General · it hands your request to the right bot   [box]

   Review opens the decision pop-up (DecisionPopup), never the chat (Operator,
   comment 1). Data: GET /api/decisions/queue (unchanged, obj 901084) and the
   loops feed GET /api/loops?status=… (obj 902222). Ready to close and Running
   exist only while settings.loops_enabled is on; with loops off the home is
   the decisions list. Token classes only, so light, dark and Clay all match.

   Drill-in (obj 902375; Operator on his phone, Surface Duo and iPad): below
   1280px (lib/foldLayout.ts useDrillIn) Review opens the decision IN the page,
   full-width, list hidden (DecisionPopup `inline`), with Back and previous /
   next across the top. Answering moves on to the next decision by itself;
   after the last one the list comes back with a short "all caught up" line.
   From 1280px Review opens the centred pop-up, as before. Either way the
   open decision is in the URL (`?decision=<id>`): a link opens it, and the
   browser's Back returns to the list. On the short outer screen of a foldable
   the greeting steps aside so the decisions start at the top. */

interface QueueResponse {
  items: QueueItem[]
  count: number
  cleared: number
}

const POLL_MS = 30_000
/** The query parameter that names the open decision (`/needs-you?decision=12`, lib/routes.ts). */
const DECISION_PARAM = NEEDS_YOU_DECISION_PARAM

/** `?decision=12` → 12; anything else → null. */
export function decisionParam(params: URLSearchParams): number | null {
  const n = Number(params.get(DECISION_PARAM))
  return Number.isInteger(n) && n > 0 ? n : null
}
/** Rows per section before "View all". */
export const HOME_ROWS = 5

function SectionHead({
  title,
  count,
  action,
  id,
  countTone = 'neutral',
}: {
  title: string
  count?: number
  action?: ReactNode
  id: string
  countTone?: 'neutral' | 'needs' | 'review'
}) {
  return (
    <div className="flex items-center gap-2 pb-1">
      <h2 id={id} className="text-heading text-primary">{title}</h2>
      {typeof count === 'number' && count > 0 && (
        <span
          data-count-tone={countTone}
          className={cn(
            'inline-grid h-5 min-w-5 place-items-center rounded-pill px-1.5 text-caption font-medium tabular',
            countTone === 'needs'
              ? 'bg-sig-needs-tint text-sig-needs-text'
              : countTone === 'review'
                ? 'bg-sig-review-tint text-sig-review-text'
                : 'bg-inset text-secondary',
          )}
        >
          {count}
        </span>
      )}
      {action && <span className="ml-auto">{action}</span>}
    </div>
  )
}

function ViewAll({ href, onClick, label }: { href?: string; onClick?: (e: MouseEvent<Element>) => void; label?: string }) {
  const cls = 'rounded-sm text-label text-accent-text hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-focus'
  return href
    ? <a href={href} onClick={onClick} className={cls}>{label ?? 'View all'}</a>
    : <button type="button" onClick={onClick} className={cls}>{label ?? 'View all'}</button>
}

function EmptyLine({ children }: { children: ReactNode }) {
  return <p className="border-b border-line-default px-1 py-3 text-body-sm text-tertiary sm:px-3">{children}</p>
}

/** The chip a loop row shows: violet Ready for review, accent Working, amber Stuck / orange Needs you. */
export function loopTone(l: Pick<LoopRow, 'display_status'>): ChipTone {
  switch (l.display_status) {
    case 'review': return 'review'
    case 'needs_you': return 'needs'
    case 'stuck': return 'warn'
    case 'working': return 'working'
    case 'closed': return 'ok'
    default: return 'neutral'
  }
}

/** Plain left click → in-app navigation; modified clicks keep the real link. */
function inApp(navigate: (to: string) => void, to: string) {
  return (e: MouseEvent<Element>) => {
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return
    e.preventDefault()
    navigate(to)
  }
}

export function NeedsYouPage({
  workspace,
  autoAdvanceMs = AUTO_ADVANCE_MS,
  pollMs = POLL_MS,
}: {
  workspace?: string
  autoAdvanceMs?: number
  pollMs?: number
}) {
  const ws = singleWorkspace(workspace)
  const navigate = useNavigate()
  const accessNeeds = useAccessNeeds({ workspace: ws, pollMs })
  const location = useLocation()
  const { user } = useAuth()
  const [items, setItems] = useState<QueueItem[] | null>(null)
  const [blockerCards, setBlockerCards] = useState<HumanBlockerCard[]>([])
  const [blockerLoops, setBlockerLoops] = useState<HumanBlockerLoop[]>([])
  const [loadError, setLoadError] = useState<string | null>(null)
  const [answered, setAnswered] = useState(0)
  const [cleared, setCleared] = useState(0)
  const [allDecisions, setAllDecisions] = useState(false)
  // Phone, Duo and tablet: the open decision takes the page (obj 902375).
  const drill = useDrillIn()
  // The short line the list shows when it comes back: all answered, or the open one went away.
  const [notice, setNotice] = useState<string | null>(null)

  // ── the open decision lives in the URL ──────────────────────────────────
  const [params, setParams] = useSearchParams()
  const openId = decisionParam(params)
  // Opened from the list on this page: Back pops that history entry, so the
  // browser's Back and ours agree. Opened from a link: Back replaces instead.
  const fromList = (location.state as { fromList?: boolean } | null)?.fromList === true
  const withDecision = useCallback((id: number | null) => (p: URLSearchParams) => {
    const next = new URLSearchParams(p)
    if (id == null) next.delete(DECISION_PARAM)
    else next.set(DECISION_PARAM, String(id))
    return next
  }, [])
  /** Review: a new history entry, so the browser's Back returns to the list. */
  const openDecision = useCallback((id: number) => {
    setNotice(null)
    setParams(withDecision(id), { state: { fromList: true } })
  }, [setParams, withDecision])
  /** Next / previous / the one after an answer: the same entry, so Back still means "the list". */
  const showDecision = useCallback((id: number) => {
    setParams(withDecision(id), { replace: true, state: location.state })
  }, [setParams, withDecision, location.state])
  // The decision this page is already moving away from (answered, or Back was
  // pressed). The list can reload before the URL moves on (a browser Back
  // lands a moment later), so the "it went away" check below skips it.
  const leaving = useRef<number | null>(null)
  useEffect(() => {
    if (openId !== leaving.current) leaving.current = null
  }, [openId])
  /** Back to the list. */
  const closeDecision = useCallback(() => {
    leaving.current = openId
    if (fromList) navigate(-1)
    else setParams(withDecision(null), { replace: true })
  }, [openId, fromList, navigate, setParams, withDecision])

  const load = useCallback(async (): Promise<QueueItem[] | null> => {
    const qs = ws ? `?workspace=${encodeURIComponent(ws)}` : ''
    try {
      const r = await api.get<QueueResponse>(`/decisions/queue${qs}`)
      setItems(r.items)
      setLoadError(null)
      if (r.cleared) setCleared(c => c + r.cleared)
      // obj 902547 + L-27 A5: keep the shared workspace-scoped count and non-decision blockers in lockstep.
      void refreshNeedsYouQueue(ws)
      api.get<HumanBlockersResponse>(`/decisions/queue/blockers${qs}`)
        .then(b => {
          setBlockerCards(Array.isArray(b?.cards) ? b.cards : [])
          setBlockerLoops(Array.isArray(b?.loops) ? b.loops : [])
        })
        .catch(() => {
          setBlockerCards([])
          setBlockerLoops([])
        })
      return r.items
    } catch (e) {
      setLoadError(e instanceof Error ? e.message : 'Could not load what needs you')
      return null
    }
  }, [ws])

  useEffect(() => {
    void load()
  }, [load])

  // Keep the list fresh while the person is looking at it (not while a decision is open).
  useEffect(() => {
    if (openId != null) return
    const t = setInterval(() => void load(), pollMs)
    return () => clearInterval(t)
  }, [load, pollMs, openId])

  // Loops: asked only while they are on (the summary hook probes the switch first).
  const { summary, enabled: loopsOn } = useLoopsSummary({ workspace: ws })
  const ready = useLoopFeed(loopsOn ? { workspace: ws, status: ['review'], limit: HOME_ROWS } : null)
  const running = useLoopFeed(loopsOn ? { workspace: ws, status: ['working', 'stuck'], limit: HOME_ROWS } : null)
  const bots = useChatBots()
  const botName = (slug: string) => bots.agents.find(a => a.slug === slug)?.name ?? slug

  const ids = useMemo(() => (items ?? []).map(i => i.decision.id), [items])
  const open = items?.find(i => i.decision.id === openId) ?? null
  const position = open ? ids.indexOf(open.decision.id) + 1 : 0

  // The open decision is not waiting (answered elsewhere, went stale, an old
  // link): back to the list, saying so.
  useEffect(() => {
    if (openId == null || !items || open || leaving.current === openId) return
    setNotice('That decision is no longer waiting for you.')
    closeDecision()
  }, [openId, items, open, closeDecision])

  const updateDecision = useCallback((d: DecisionView) => {
    setItems(prev => (prev ?? []).map(i => (i.decision.id === d.id ? { ...i, decision: d } : i)))
  }, [])

  /**
   * After a result: reload, then show the decision that was behind the
   * answered one. None left: back to the list with a short confirmation.
   */
  const advance = useCallback(async (answeredId: number) => {
    const before = ids
    leaving.current = answeredId
    const loaded = await load()
    if (loaded == null) {
      // A failed reload is not "nothing left": keep this screen and say what went wrong.
      leaving.current = null
      throw new Error('Could not check for the next decision. Check your connection and press Next again.')
    }
    const fresh = loaded
    const next = stackAfterAnswer(before, answeredId, fresh.map(i => i.decision.id))
    if (next != null) {
      showDecision(next)
    } else {
      setNotice('All caught up. No decisions are waiting.')
      closeDecision()
    }
  }, [ids, load, showDecision, closeDecision])

  const move = useCallback((dir: 'next' | 'prev') => {
    const next = stackMove(ids, openId, dir)
    if (next != null) showDecision(next)
  }, [ids, openId, showDecision])

  const decisionsCount = items?.length ?? 0
  const readyCount = summary ? (summary.closable_review ?? summary.counts.review) : ready.loops.length
  const runningCount = summary ? summary.counts.working + summary.counts.stuck : running.loops.length
  const blockersCount = blockerCards.length + blockerLoops.length
  const name = user ? displayName(user.username) : ''
  const shown = allDecisions ? items ?? [] : (items ?? []).slice(0, HOME_ROWS)

  const loopRows = (rows: LoopRow[], kind: 'ready' | 'running') =>
    rows.map(l => {
      const owner = botName(l.owner_bot)
      const total = loopCardTotal(l)
      const meta = kind === 'ready'
        ? [`${owner} marked it complete`, cardsText(total), l.completed_at ? clockOrAgo(l.completed_at) : null]
        : [owner, cardsText(total), lastActionText(l), l.last_activity_at ? ago(l.last_activity_at) : null]
      return (
        <Fragment key={l.id}>
        <LoopFeedItem
          title={l.title}
          goal={l.goal}
          tone={loopTone(l)}
          statusLabel={l.display_status === 'review' ? 'Ready for review' : l.status_label}
          meta={meta}
          href={loopRoute(l.id)}
          onOpen={inApp(navigate, loopRoute(l.id))}
        />
        {/* obj 902832: close a ready loop from here, with Undo. */}
        {kind === 'ready' && l.can_close && (
          <div data-testid="home-ready-close" className="flex justify-end border-b border-line-default px-1 py-2 sm:px-3">
            <LoopCloseControls loop={l} sel={closeSel} />
          </div>
        )}
        </Fragment>
      )
    })
  const closeSel = useLoopCloseSelection()

  return (
    <div data-testid="needs-you-page" data-layout={drill ? (open ? 'drill-detail' : 'drill-list') : 'single'} className="flex h-full min-h-0 flex-col">
      {/* The list stays mounted while a decision has the page, so Back finds it where it was. */}
      <div data-testid="needs-you-list" className={cn('flex min-h-0 min-w-0 flex-1 flex-col', drill && open && 'hidden')}>
      <div data-testid="page-scroller" className="relative min-h-0 flex-1 overflow-y-auto overflow-x-clip">
        <div className="mx-auto w-full min-w-0 max-w-[760px] px-4 py-6 sm:px-6 sm:py-10">
          {notice && (
            <Alert
              tone="verify"
              className="mb-6"
              data-testid="needs-you-notice"
              action={<button type="button" className="rounded-sm px-1 text-label text-secondary hover:text-primary" onClick={() => setNotice(null)}>Dismiss</button>}
            >
              {notice}
            </Alert>
          )}
          <header className="mb-8 short:hidden">
            <h1 data-testid="home-greeting" className="text-title text-primary sm:text-page-title">
              {greeting()}{name ? `, ${name}` : ''}
            </h1>
            <p data-testid="home-summary" className="mt-1 text-body text-secondary">
              {items === null
                ? 'Checking what needs you…'
                : summaryLine({ decisions: decisionsCount, ready: readyCount, running: runningCount, loopsOn: loopsOn === true })}
            </p>
          </header>

          {/* ── Decisions ── */}
          <section aria-labelledby="home-decisions" data-testid="home-decisions" className="mb-8">
            <SectionHead
              id="home-decisions"
              title="Decisions"
              count={decisionsCount}
              action={decisionsCount > HOME_ROWS ? (
                <ViewAll label={allDecisions ? 'Show fewer' : 'View all'} onClick={() => setAllDecisions(v => !v)} />
              ) : undefined}
            />
            <div className="border-t border-line-default">
              {items === null ? (
                loadError ? (
                  <Alert tone="alarm" className="mt-3">
                    {loadError}{' '}
                    <button type="button" className="ml-1 text-accent-text hover:underline" onClick={() => void load()}>Try again</button>
                  </Alert>
                ) : (
                  <div className="space-y-2 py-3" aria-busy="true" aria-label="Loading what needs you">
                    <Skeleton className="h-14 w-full" />
                    <Skeleton className="h-14 w-full" />
                  </div>
                )
              ) : decisionsCount === 0 ? (
                <div data-testid="stack-empty">
                  <EmptyLine>
                    {answered > 0
                      ? `Nothing needs you right now. You answered ${answered} decision${answered === 1 ? '' : 's'}.`
                      : 'Nothing needs you right now. When a bot needs you to decide something, it lands here.'}
                  </EmptyLine>
                  {cleared > 0 && (
                    <p className="px-1 py-2 text-caption text-tertiary sm:px-3">{cleared} stale ask{cleared === 1 ? ' was' : 's were'} cleared: the work finished, so no answer was needed.</p>
                  )}
                </div>
              ) : (
                shown.map(i => {
                  const d = i.decision
                  const where = i.loop ? `loop: ${i.loop.title}` : i.card ? `card #${i.card.id} ${i.card.title}` : null
                  // obj 902656: asks from one loop (or card) are ONE item with sub-questions;
                  // their answers reach the bot together.
                  const g = i.group
                  const row = (
                    <DecisionItem
                      key={d.id}
                      question={d.briefing.question || 'A decision is waiting'}
                      summary={decisionWhat(d) || undefined}
                      meta={[g ? `Question ${g.index} of ${g.size}` : '', whoAsked(i), g ? '' : where ?? '']}
                      when={<AskedAt iso={d.created_at} />}
                      onReview={() => openDecision(d.id)}
                    />
                  )
                  if (!g) return row
                  return (
                    <div key={d.id} data-testid="decision-group-item" data-group={g.key} className={cn(g.index > 1 && 'pl-4')}>
                      {g.index === 1 && (
                        <p data-testid="decision-group-head" className="px-1 pt-3 text-label text-secondary sm:px-3">
                          {g.size} questions from {where ?? 'one piece of work'} · answer each; they go to the bot together
                        </p>
                      )}
                      {row}
                    </div>
                  )
                })
              )}
            </div>
          </section>

          {/* ── Needs access (obj 902654): every card waiting on a connection, one click each ── */}
          {accessNeeds.items && accessNeeds.items.length > 0 && (
            <section aria-labelledby="home-access" data-testid="home-access" className="mb-8">
              <SectionHead id="home-access" title="Needs access" count={accessNeeds.items.length} countTone="needs" />
              <div className="border-t border-line-default">
                <NeedsAccessRows items={accessNeeds.items} onChanged={() => { void accessNeeds.reload(); void refreshNeedsYouQueue(ws) }} />
              </div>
            </section>
          )}

          {/* ── Blocked work (L-27 A5+C4(A)): non-decision true blockers counted in the orange badge ── */}
          {blockersCount > 0 && (
            <section aria-labelledby="home-blockers" data-testid="home-blockers" className="mb-8">
              <SectionHead id="home-blockers" title="Blocked work" count={blockersCount} countTone="needs" />
              <ul className="divide-y divide-line-default border-y border-line-default" data-testid="home-blockers-list">
                {blockerCards.map(c => (
                  <li key={`card-${c.id}`} data-testid="home-blocker-card" data-card={c.id} className="flex flex-wrap items-center gap-2 px-1 py-3 text-body-sm sm:px-3">
                    <a href={`/o/${c.id}`} onClick={inApp(navigate, `/o/${c.id}`)} className="min-w-0 flex-1 break-words font-medium text-primary hover:underline">
                      <span className="font-mono text-secondary">#{c.id}</span> {c.title}
                    </a>
                    <span className="inline-flex items-center rounded-pill bg-sig-needs-tint px-2 py-0.5 text-caption font-medium text-sig-needs-text">
                      {c.needs_secret_names?.length
                        ? `Needs secret: ${c.needs_secret_names.join(', ')}`
                        : c.reasons.map(r => NEEDS_YOU_LABELS[r]).join(', ')}
                    </span>
                  </li>
                ))}
                {blockerLoops.map(l => (
                  <li key={`loop-${l.id}`} data-testid="home-blocker-loop" data-loop={l.id} className="flex flex-wrap items-center gap-2 px-1 py-3 text-body-sm sm:px-3">
                    <a href={loopRoute(l.id)} onClick={inApp(navigate, loopRoute(l.id))} className="min-w-0 flex-1 break-words font-medium text-primary hover:underline">
                      <span className="font-mono text-secondary">{l.ref}</span> {l.title}
                    </a>
                    <span className="inline-flex items-center rounded-pill bg-sig-needs-tint px-2 py-0.5 text-caption font-medium text-sig-needs-text">
                      {l.reason || 'Needs you to unstick'}
                    </span>
                  </li>
                ))}
              </ul>
            </section>
          )}

          {loopsOn === true && (
            <>
              {/* ── Ready to close ── */}
              <section aria-labelledby="home-ready" data-testid="home-ready" className="mb-8">
                <SectionHead id="home-ready" title="Ready to close" count={readyCount} countTone="review" action={readyCount > 0 ? <ViewAll href={FEED_ROUTE} onClick={inApp(navigate, FEED_ROUTE)} /> : undefined} />
                <div className="border-t border-line-default">
                  {ready.loading && ready.loops.length === 0 ? (
                    <div className="py-3"><Skeleton className="h-14 w-full" /></div>
                  ) : ready.error ? (
                    <EmptyLine>{ready.error}</EmptyLine>
                  ) : ready.loops.length === 0 ? (
                    <EmptyLine>No loops are waiting for you to close them.</EmptyLine>
                  ) : (
                    <>
                      <LoopBulkCloseBar ids={ready.loops.filter(l => l.can_close).map(l => l.id)} sel={closeSel} />
                      {loopRows(ready.loops, 'ready')}
                    </>
                  )}
                </div>
              </section>

              {/* ── Running ── */}
              <section aria-labelledby="home-running" data-testid="home-running" className="mb-8">
                <SectionHead id="home-running" title="Running" count={runningCount} action={runningCount > 0 ? <ViewAll href={FEED_ROUTE} onClick={inApp(navigate, FEED_ROUTE)} /> : undefined} />
                <div className="border-t border-line-default">
                  {running.loading && running.loops.length === 0 ? (
                    <div className="py-3"><Skeleton className="h-14 w-full" /></div>
                  ) : running.error ? (
                    <EmptyLine>{running.error}</EmptyLine>
                  ) : running.loops.length === 0 ? (
                    <EmptyLine>No loops are running.</EmptyLine>
                  ) : loopRows(running.loops, 'running')}
                </div>
              </section>
            </>
          )}

          <SavedAnswers refreshKey={answered} workspace={ws} />
          <RecentDecisions refreshKey={answered} workspace={ws} />
        </div>
      </div>

      {/* ── To General (Operator, comment 3) ── */}
      <div className="shrink-0 border-t border-line-default bg-canvas">
        <div className="mx-auto w-full max-w-[760px] px-4 py-3 sm:px-6 sm:py-4">
          <ChiefOfStaffBox bots={bots} />
        </div>
      </div>
      </div>

      <DecisionPopup
        inline={drill}
        onBack={drill ? closeDecision : undefined}
        item={open}
        position={position}
        total={ids.length}
        onClose={closeDecision}
        onMove={move}
        onDecided={() => setAnswered(n => n + 1)}
        onAdvance={advance}
        onDecisionChange={updateDecision}
        autoAdvanceMs={autoAdvanceMs}
      />
    </div>
  )
}

/** "9:41 AM" today, else "Dec 3". */
function clockOrAgo(iso: string): string {
  const d = new Date(iso.includes('T') ? iso : `${iso.replace(' ', 'T')}Z`)
  if (Number.isNaN(d.getTime())) return ''
  return d.toDateString() === new Date().toDateString() ? clock(iso) : ago(iso)
}

interface HistoryItem extends DecidedHistoryItem {
  card: (NonNullable<DecidedHistoryItem['card']> & { bot_name?: string | null }) | null
  loop?: (NonNullable<DecidedHistoryItem['loop']> & { owner_bot_name?: string | null }) | null
}

/**
 * "Your recent decisions" (obj 901139). Operator approved a decision, found it again
 * under his previous decisions, and it only said "Decided" with no way back to the
 * card. Each row here names the card, links its thread, and opens to the full
 * briefing, the choice (or own answer), the outcome line and every link it
 * mentioned (the PRs of a "merge these PRs" ask).
 */
export function RecentDecisions({ refreshKey = 0, limit = 15, workspace }: { refreshKey?: number; limit?: number; workspace?: string }) {
  const [items, setItems] = useState<HistoryItem[] | null>(null)
  const [openId, setOpenId] = useState<number | null>(null)
  useEffect(() => {
    let alive = true
    const qs = workspace ? `limit=${limit}&workspace=${encodeURIComponent(workspace)}` : `limit=${limit}`
    api
      .get<{ items: HistoryItem[] }>(`/decisions/queue/history?${qs}`)
      .then(r => { if (alive) setItems(r.items) })
      .catch(() => { if (alive) setItems([]) })
    return () => { alive = false }
  }, [refreshKey, limit, workspace])
  if (!items?.length) return null
  const replace = (d: DecisionView) => setItems(prev => (prev ?? []).map(i => (i.decision.id === d.id ? { ...i, decision: d } : i)))
  return (
    <section className="mb-4" aria-labelledby="recent-decisions-title" data-testid="recent-decisions">
      <h2 id="recent-decisions-title" className="flex items-center gap-1.5 pb-1 text-heading text-primary">
        <History className="h-4 w-4 text-tertiary" aria-hidden="true" /> Your recent decisions
      </h2>
      <ul className="divide-y divide-line-default border-y border-line-default">
        {items.map(i => {
          const d = i.decision
          const open = openId === d.id
          const label = d.chosen === OWN_ANSWER_CHOICE ? 'Own answer' : (chosenLabel(d.briefing, d.chosen) ?? 'Decided')
          return (
            <li key={d.id} data-testid="recent-decision" data-decision-id={d.id}>
              <button
                type="button"
                aria-expanded={open}
                aria-controls={`recent-${d.id}`}
                onClick={() => setOpenId(open ? null : d.id)}
                className="flex w-full min-w-0 items-start gap-2 px-1 py-2.5 text-left hover:bg-hover sm:px-3"
              >
                {open ? <ChevronDown className="mt-0.5 h-4 w-4 shrink-0 text-fg-3" aria-hidden="true" /> : <ChevronRight className="mt-0.5 h-4 w-4 shrink-0 text-fg-3" aria-hidden="true" />}
                <span className="min-w-0 flex-1">
                  <span className="block break-words text-sm text-fg-0">{d.briefing.question || 'No question given'}</span>
                  <span className="mt-0.5 block truncate text-xs text-fg-2">
                    {label}{i.card ? <> · <span className="font-mono">#{i.card.id}</span> {i.card.title}</> : null}
                  </span>
                </span>
                <span className="shrink-0 text-xs text-fg-3">{ago(d.decided_at ?? d.updated_at)}</span>
              </button>
              {/* obj 902223: the loop chip sits outside the toggle button (a link inside a button is invalid). */}
              {(i.loop || d.loop_id != null) && (
                <div className="-mt-1 pb-2 pl-9 pr-3">
                  <LoopChip id={i.loop?.id ?? (d.loop_id as number)} title={i.loop?.title ?? null} testId="recent-loop-chip" />
                </div>
              )}
              {open && (
                <div id={`recent-${d.id}`} className="px-3 pb-3">
                  <DecisionBriefing decision={d} onChange={replace} botName={i.card?.bot_name ?? i.card?.bot ?? i.loop?.owner_bot_name ?? i.loop?.owner_bot ?? undefined} compact />
                </div>
              )}
            </li>
          )
        })}
      </ul>
    </section>
  )
}
