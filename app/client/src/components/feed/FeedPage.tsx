import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode } from 'react'
import { Link, Navigate, useLocation, useNavigate, useSearchParams } from 'react-router-dom'
import { CheckCircle2, Repeat } from 'lucide-react'
import { useAuth } from '../../context/AuthContext'
import { api } from '../../lib/api'
import { FEED_ASKED_PARAM, FEED_BOT_PARAM, FEED_LOOP_PARAM, NEEDS_YOU_ROUTE, loopRoute } from '../../lib/routes'
import { Alert, Button, EmptyState, LoopFeedItem, PageContainer, PageHeader, SectionLabel, Select, Skeleton, StatusChip, cn } from '../ui'
import { ago } from '../agent-chat/BotLiveStatus'
import type { AgentsResponse } from '../agent-chat/types'
import { singleWorkspace } from '../loops/loops-api'
import { requestersOf } from '../loops/loop-view'
import { LoopBulkCloseBar, LoopCloseControls, useLoopCloseSelection } from '../loops/closeLoops'
import { LOOP_FYI_LABEL } from '../../../../shared/loops'
import {
  canObserve,
  useLoadMoreSentinel,
  useLoopFeedPages,
  useLoopsEnabled,
  type FeedGroup,
  type PinnedFeedItem,
} from './feed-api'
import { FEED_CHIP, FEED_GROUP_LABEL, cardsText, feedMeta, outsideDecisionsText, pinnedAsk, pinnedSummary, rowDecisionsText, unstickNote } from './feed-view'
import { UnstickButton } from '../loop-page/UnstickButton'
import { useDrillIn, useFoldTwoPane } from '../../lib/foldLayout'
import { LoopPage } from '../loop-page/LoopPage'
import { InlineDecisionList } from '../decisions/InlineDecision'
import { useAnsweredDecisionIds } from '../decisions/needsYouStore'

/* The Feed (obj 902316, Calm redesign 8/9; Operator, 2026-12-05): a top-level page
   that is just loops. It replaced the old org-wide Loops list (/loops now
   redirects here; a loop's own page stays at /loops/<id>).

     Needs a decision  pinned: loops with an open decision, newest first, each
                       with Review (opens the loop, where the decision is
                       answered; card 3's decision pop-up will take over here)
     everything else   open loops, then ready to close, then closed, each by
                       last worked on, most recent first

   Only the first page is fetched; the next one loads as the end of the list
   scrolls into view (IntersectionObserver), never everything at once. Filters:
   owner bot, who asked, Mine. Gated by settings.loops_enabled like every loops
   surface: while it is off the page says so and asks for nothing else.

   obj 902670: the Needs you badge counts every open decision, the Feed only
   lists loops. So a line over the list says how many of the badge's decisions
   no loop row shows ("7 decisions are not on an open loop") and opens Needs
   you. Loop rows + that line = the badge; with none the line is absent.

   Drill-in (obj 902414, the same pattern as Bots and Needs you, obj 902375):
   below 1280px (phone, Surface Duo single or opened flat, tablets) picking a
   loop opens it IN the Feed, full-width, list hidden, with Back at the start of
   its header. The open loop is in the URL (`/feed?loop=<id>`), so a link opens
   it and the browser's Back returns to the list, which stayed mounted: the
   pages already loaded and the scroll position are where they were. A link to
   a loop that is gone shows the list with a short note. From 1280px nothing
   changed: a loop opens on its own page (/loops/<id>), or in the right pane
   when the window spans two screens. */

const ANY = '__any'

/** `?loop=12` → 12; missing → null; anything else (`?loop=abc`) → 'bad'. */
export function feedLoopParam(params: URLSearchParams): number | null | 'bad' {
  const raw = params.get(FEED_LOOP_PARAM)
  if (raw == null || raw === '') return null
  const n = Number(raw)
  return Number.isInteger(n) && n > 0 ? n : 'bad'
}

/** The note the list shows when a linked loop cannot be opened. */
export const FEED_MISSING_NOTE = 'That loop no longer exists, or you cannot see it.'
export const FEED_BAD_LINK_NOTE = 'That link does not name a loop.'

interface BotName {
  name: string
}

/** A modified click (new tab, new window) keeps the browser's own behaviour. */
function plainClick(e: MouseEvent): boolean {
  return e.button === 0 && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey
}

function PinnedLoopRow({ loop, botName, onReview, onOpen, selected = false }: {
  loop: PinnedFeedItem
  botName: string
  onReview: () => void
  /** The title link: plain click stays in the app (the pane on a foldable). */
  onOpen?: (e: MouseEvent) => void
  /** Showing in the pane beside the list (foldable two-pane). */
  selected?: boolean
}) {
  const goal = loop.goal?.trim()
  const when = loop.decision?.created_at ?? loop.last_activity_at ?? loop.created_at
  return (
    <li
      data-testid="feed-pinned-item"
      data-loop={loop.id}
      aria-current={selected ? 'true' : undefined}
      className={cn('border-b border-line-default last:border-b-0', selected && 'bg-hover')}
    >
      <div className="flex items-start gap-3 px-1 py-3 sm:px-3">
      <div className="min-w-0 flex-1">
        <Link to={loopRoute(loop.id)} onClick={onOpen} className="block truncate text-body-strong text-primary hover:underline focus-visible:underline focus-visible:outline-none">
          {loop.title}
        </Link>
        <p data-testid="loop-goal" className={cn('truncate text-body-sm', goal ? 'text-secondary' : 'italic text-tertiary')}>
          {goal ? `Goal: ${goal}` : 'No goal written yet'}
        </p>
        <p data-testid="feed-pinned-ask" className="truncate text-body-sm text-sig-needs-text">{pinnedAsk(loop)}</p>
        <p className="mt-0.5 truncate text-caption text-tertiary">
          {[botName, cardsText(loop.card_counts.total), rowDecisionsText(loop.open_decisions), ago(when)].filter(Boolean).join(' · ')}
        </p>
      </div>
      <div className="flex shrink-0 items-center gap-2">
        {/* Phone too (Figma 38:523): the orange chip reads as Needs you at a glance. */}
        <StatusChip tone="needs" />
        <Button variant="secondary" size="sm" onClick={onReview} aria-label={`Review: ${loop.title}`}>
          Review
        </Button>
      </div>
      </div>
      {/* obj 902452: the decision itself, answerable from the list. It leaves on answer; the feed reloads. */}
      {loop.decision && (
        <InlineDecisionList ids={[loop.decision.id]} from={() => botName} className="border-t border-line-default sm:px-0" />
      )}
    </li>
  )
}

function FeedSkeleton({ rows = 4 }: { rows?: number }) {
  return (
    <div aria-hidden="true" className="flex flex-col">
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} className="flex flex-col gap-2 border-b border-line-default px-1 py-3 last:border-b-0 sm:px-3">
          <div className="flex items-center gap-3">
            <Skeleton className="h-4 w-2/3 rounded-sm bg-inset" />
            <Skeleton className="ml-auto h-5 w-20 rounded-pill bg-inset" />
          </div>
          <Skeleton className="h-3.5 w-4/5 rounded-sm bg-inset" />
          <Skeleton className="h-3 w-1/2 rounded-sm bg-inset" />
        </div>
      ))}
    </div>
  )
}

/** A titled block: the heading (a literal at each call site, so the app map reads it), then a bordered list. */
function Section({ heading, children, testId }: { heading: ReactNode; children: ReactNode; testId: string }) {
  return (
    <section data-testid={testId} className="flex flex-col gap-2">
      <div className="flex items-baseline gap-2 px-1 sm:px-3">{heading}</div>
      <div className="rounded-lg border border-line-default bg-raised">{children}</div>
    </section>
  )
}

export function FeedPage({ workspace }: { workspace?: string } = {}) {
  const { user } = useAuth()
  const navigate = useNavigate()
  const ws = singleWorkspace(workspace)
  // The filters live in the URL (obj 902675: `/feed?bot=<slug>&asked=me|<user id>`), so a loop
  // page's "Back to Feed" and the browser's Back both return to the list as it was filtered.
  const location = useLocation()
  const [params, setParams] = useSearchParams()
  const ownerBot = params.get(FEED_BOT_PARAM) || ANY
  const asked = params.get(FEED_ASKED_PARAM) ?? ''
  const mine = asked === 'me'
  const requester = /^\d+$/.test(asked) ? asked : ANY
  const setFilters = useCallback((next: { bot?: string; asked?: string }) => {
    setParams(p => {
      const q = new URLSearchParams(p)
      for (const [key, value] of [[FEED_BOT_PARAM, next.bot], [FEED_ASKED_PARAM, next.asked]] as const) {
        if (value === undefined) continue
        if (value === ANY || value === '') q.delete(key)
        else q.set(key, value)
      }
      return q
    }, { replace: true })
  }, [setParams])
  const [bots, setBots] = useState<Map<string, BotName>>(new Map())

  useEffect(() => {
    let live = true
    api.get<AgentsResponse>('/agent-chat/agents')
      .then(r => { if (live) setBots(new Map(r.agents.map(a => [a.slug, { name: a.name }]))) })
      .catch(() => { /* no bot list: rows fall back to the slug */ })
    return () => { live = false }
  }, [])
  const botName = (slug: string) => bots.get(slug)?.name ?? slug

  const enabled = useLoopsEnabled()
  // Nothing is fetched until the switch is known to be on (a 403 while off is console noise).
  const query = useMemo(() => (enabled !== true ? null : {
    workspace: ws,
    ownerBot: ownerBot === ANY ? undefined : ownerBot,
    requestedBy: mine ? ('me' as const) : requester === ANY ? undefined : Number(requester),
  }), [enabled, ws, ownerBot, mine, requester])
  const feed = useLoopFeedPages(query)

  // Requesters seen so far: picking one must not shrink the list to itself.
  const [seenRequesters, setSeenRequesters] = useState<Array<{ id: number; name: string }>>([])
  useEffect(() => {
    setSeenRequesters(prev => {
      const all = new Map(prev.map(r => [r.id, r.name]))
      for (const r of requestersOf([...feed.pinned, ...feed.loops])) all.set(r.id, r.name)
      if (all.size === prev.length) return prev
      return [...all].map(([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name))
    })
  }, [feed.pinned, feed.loops])

  const ownerOptions = useMemo(() => {
    const slugs = new Set<string>([...bots.keys(), ...feed.loops.map(l => l.owner_bot), ...feed.pinned.map(l => l.owner_bot)])
    return [
      { value: ANY, label: 'All bots' },
      ...[...slugs].map(s => ({ value: s, label: bots.get(s)?.name ?? s })).sort((a, b) => a.label.localeCompare(b.label)),
    ]
  }, [bots, feed.loops, feed.pinned])
  const requesterOptions = [
    { value: ANY, label: 'Anyone' },
    ...seenRequesters.filter(r => r.id !== user?.id).map(r => ({ value: String(r.id), label: r.name })),
  ]

  const observe = canObserve()
  const sentinel = useLoadMoreSentinel(feed.loadMore, observe && feed.hasMore && !feed.loadingMore && !feed.moreError, feed.loops.length)

  const off = enabled === false || feed.disabled
  // Decisions on the badge that no loop row shows; one answered in this tab leaves at once, like the badge.
  const answeredIds = useAnsweredDecisionIds()
  const outsideText = outsideDecisionsText(feed.outsideDecisionIds.filter(id => !answeredIds.has(id)).length)
  const filtered = ownerBot !== ANY || requester !== ANY || mine
  const firstLoad = feed.loading && feed.loops.length === 0 && feed.pinned.length === 0
  const empty = !feed.loading && !feed.error && feed.loops.length === 0 && feed.pinned.length === 0

  // Below 1280px the Feed drills in (obj 902414): the list OR the open loop.
  const drill = useDrillIn()
  // A window spanning two screens from 1280px (obj 902317, lib/foldLayout.ts):
  // the list on the left screen and the loop you picked on the right.
  const twoPane = useFoldTwoPane() && !drill

  // ── the open loop lives in the URL (drill-in) ──────────────────────────
  const linked = feedLoopParam(params)
  const openId = typeof linked === 'number' ? linked : null
  // Opened from the list on this page: Back pops that history entry, so the
  // browser's Back and ours agree. Opened from a link: Back replaces instead.
  const fromList = (location.state as { fromList?: boolean } | null)?.fromList === true
  const [notice, setNotice] = useState<string | null>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const savedScroll = useRef(0)
  const scroller = () => listRef.current?.querySelector<HTMLElement>('[data-testid="page-scroller"]') ?? null

  const openLoop = useCallback((id: number) => {
    savedScroll.current = scroller()?.scrollTop ?? 0
    setNotice(null)
    setParams(p => {
      const next = new URLSearchParams(p)
      next.set(FEED_LOOP_PARAM, String(id))
      return next
    }, { state: { fromList: true } })
  }, [setParams])
  const closeLoop = useCallback(() => {
    if (fromList) {
      navigate(-1)
      return
    }
    setParams(p => {
      const next = new URLSearchParams(p)
      next.delete(FEED_LOOP_PARAM)
      return next
    }, { replace: true })
  }, [fromList, navigate, setParams])
  const loopMissing = useCallback(() => {
    setNotice(FEED_MISSING_NOTE)
    closeLoop()
  }, [closeLoop])
  // `?loop=abc`: not a loop at all. Back to the plain list, saying so.
  useEffect(() => {
    if (linked !== 'bad') return
    setNotice(FEED_BAD_LINK_NOTE)
    setParams(p => {
      const next = new URLSearchParams(p)
      next.delete(FEED_LOOP_PARAM)
      return next
    }, { replace: true })
  }, [linked, setParams])

  const detailOpen = drill && !off && openId != null
  // The list stayed mounted but hidden: put its scroll back where it was.
  useLayoutEffect(() => {
    if (detailOpen) return
    const el = scroller()
    if (el && savedScroll.current > 0) el.scrollTop = savedScroll.current
  }, [detailOpen])

  const [paneId, setPaneId] = useState<number | null>(null)
  const firstId = feed.pinned[0]?.id ?? feed.loops[0]?.id ?? null
  const shownId = twoPane ? (paneId ?? openId ?? firstId) : detailOpen ? openId : null
  // On its own page the loop remembers this list's filters, so its "Back to Feed" brings them back.
  const show = (id: number) => (drill ? openLoop(id) : twoPane ? setPaneId(id) : navigate(loopRoute(id), { state: { feedSearch: location.search } }))

  const open = (id: number) => (e: MouseEvent) => {
    if (!plainClick(e)) return
    e.preventDefault()
    show(id)
  }

  // obj 902832: one-click and bulk Close for loops this person may close.
  const closeSel = useLoopCloseSelection()
  const closableIds = feed.loops.filter(l => l.can_close && l.display_status === 'review').map(l => l.id)

  let lastGroup: FeedGroup | null = null

  const list = (
    <PageContainer>
      <PageHeader
        title="Loops"
        description="Every loop you can see. Decisions first, then the most recent work, closed loops last."
      />
      {notice && (
        <Alert
          tone="verify"
          className="mb-6"
          data-testid="feed-notice"
          action={<button type="button" className="rounded-sm px-1 text-label text-secondary hover:text-primary" onClick={() => setNotice(null)}>Dismiss</button>}
        >
          {notice}
        </Alert>
      )}
      {off ? (
        <EmptyState
          icon={<Repeat className="h-5 w-5" />}
          title="Loops are switched off on this install"
          description="An admin turns them on. Until then your bots track work in chat and on the board."
        />
      ) : (
        <div className="flex flex-col gap-6">
          <div className="flex flex-wrap items-center gap-2" data-testid="feed-filters">
            <Select aria-label="Owner bot" value={ownerBot} onChange={v => setFilters({ bot: v })} options={ownerOptions} className="min-w-0 flex-1 basis-0 sm:w-48 sm:flex-none sm:basis-auto" />
            <Select
              aria-label="Asked by"
              value={mine ? ANY : requester}
              onChange={v => setFilters({ asked: v })}
              options={requesterOptions}
              className="min-w-0 flex-1 basis-0 sm:w-44 sm:flex-none sm:basis-auto"
            />
            <Button
              variant="secondary"
              size="sm"
              aria-pressed={mine}
              onClick={() => setFilters({ asked: mine ? ANY : 'me' })}
              className={mine ? 'border-accent-solid bg-accent-tint text-accent-text' : undefined}
            >
              Mine
            </Button>
            {filtered && (
              <Button variant="ghost" size="sm" onClick={() => setFilters({ bot: ANY, asked: ANY })}>
                Clear filters
              </Button>
            )}
          </div>

          {outsideText && (
            <Link
              to={NEEDS_YOU_ROUTE}
              data-testid="feed-outside-decisions"
              className="flex items-center gap-2.5 rounded-lg border border-line-default bg-raised px-3 py-2.5 text-body-sm text-sig-needs-text hover:bg-hover focus-visible:bg-hover focus-visible:outline-none"
            >
              <span className="min-w-0 flex-1">{outsideText}</span>
              <span className="shrink-0 text-label text-secondary">Open Needs you</span>
            </Link>
          )}

          {feed.error && feed.loops.length === 0 && feed.pinned.length === 0 ? (
            <Alert tone="alarm" data-testid="feed-error" action={<Button size="sm" onClick={feed.reload}>Try again</Button>}>
              Could not load the feed. {feed.error}
            </Alert>
          ) : firstLoad ? (
            <div data-testid="feed-loading" aria-busy="true" aria-label="Loading the feed" className="rounded-lg border border-line-default bg-raised">
              <FeedSkeleton />
            </div>
          ) : empty ? (
            <EmptyState
              icon={<Repeat className="h-5 w-5" />}
              title={filtered ? 'No loops match these filters' : 'No loops yet'}
              description={filtered ? 'Clear the filters to see every loop.' : 'When you ask a bot for work in chat, it starts a loop and it shows up here.'}
            />
          ) : (
            <>
              {feed.pinned.length > 0 && (
                <Section
                  testId="feed-pinned"
                  heading={(
                    <>
                      <h2 className="text-heading text-primary">Needs a decision</h2>
                      <span className="text-label tabular-nums text-sig-needs-text">{feed.pinnedTotal}</span>
                    </>
                  )}
                >
                  <p className="sr-only">{pinnedSummary(feed.pinnedTotal)}</p>
                  <ul>
                    {feed.pinned.map(l => (
                      <PinnedLoopRow key={l.id} loop={l} botName={botName(l.owner_bot)} onReview={() => show(l.id)} onOpen={open(l.id)} selected={l.id === shownId} />
                    ))}
                  </ul>
                  {feed.pinnedTotal > feed.pinned.length && (
                    <p className="border-t border-line-default px-3 py-2 text-caption text-secondary">
                      Showing the newest {feed.pinned.length} of {feed.pinnedTotal}. Answer some to see the rest.
                    </p>
                  )}
                </Section>
              )}

              {feed.loops.length > 0 && (
                <Section testId="feed-list" heading={<h2 className="text-heading text-primary">Recent work</h2>}>
                  <LoopBulkCloseBar ids={closableIds} sel={closeSel} />
                  <ul data-testid="feed-loops">
                    {feed.loops.map(l => {
                      const heading = l.group !== lastGroup ? FEED_GROUP_LABEL[l.group] : null
                      lastGroup = l.group
                      const chip = FEED_CHIP[l.display_status]
                      const reviewGroupCount = heading && l.group === 'review' ? feed.loops.filter(x => x.group === 'review').length : 0
                      return (
                        <Fragment key={l.id}>
                          {heading && (
                            <li data-testid="feed-group" data-group={l.group} className="flex items-center gap-2 border-b border-line-default bg-sidebar px-3 pb-1.5 pt-3 first:rounded-t-lg">
                              <SectionLabel>{heading}</SectionLabel>
                              {reviewGroupCount > 0 && (
                                <span
                                  data-testid="feed-ready-count"
                                  data-tone="review"
                                  className="inline-grid h-5 min-w-5 place-items-center rounded-pill bg-sig-review-tint px-1.5 text-caption font-medium tabular text-sig-review-text"
                                >
                                  {reviewGroupCount}
                                </span>
                              )}
                            </li>
                          )}
                          <li
                            data-testid="feed-loop"
                            data-loop={l.id}
                            data-group={l.group}
                            aria-current={l.id === shownId ? 'true' : undefined}
                            className={cn('border-b border-line-default last:border-b-0', l.id === shownId && 'bg-hover')}
                          >
                            <LoopFeedItem
                              title={l.title}
                              goal={l.goal}
                              tone={chip.tone}
                              statusLabel={l.completion_kind === 'fyi' ? LOOP_FYI_LABEL : chip.label}
                              meta={feedMeta(l, botName(l.owner_bot))}
                              href={loopRoute(l.id)}
                              onOpen={open(l.id)}
                            />
                            {/* obj 902669: a Stuck row can be handed to its owner bot from the list. */}
                            {unstickNote(l, botName(l.owner_bot)) && (
                              <div data-testid="feed-unstick" className="flex items-center gap-3 border-t border-line-default px-1 py-2 sm:px-3">
                                <p className="min-w-0 flex-1 text-caption text-secondary [overflow-wrap:anywhere]">{unstickNote(l, botName(l.owner_bot))}</p>
                                <UnstickButton loopId={l.id} loopRef={l.ref} label={l.needs_person_reason ? 'Try Unstick again' : 'Unstick'} size="sm" className="shrink-0" />
                              </div>
                            )}
                            {/* obj 902832: a loop that is ready to close can be closed from the list, with Undo. */}
                            {l.can_close && l.display_status === 'review' && (
                              <div data-testid="feed-close" className="flex items-center justify-end gap-3 border-t border-line-default px-1 py-2 sm:px-3">
                                <LoopCloseControls loop={l} sel={closeSel} />
                              </div>
                            )}
                          </li>
                        </Fragment>
                      )
                    })}
                  </ul>
                </Section>
              )}

              <div ref={sentinel} data-testid="feed-sentinel" aria-hidden="true" className="h-px" />
              {feed.loadingMore && (
                <div data-testid="feed-loading-more" aria-busy="true" aria-label="Loading more loops" className="rounded-lg border border-line-default bg-raised">
                  <FeedSkeleton rows={2} />
                </div>
              )}
              {feed.moreError && (
                <Alert tone="alarm" data-testid="feed-more-error" action={<Button size="sm" onClick={feed.loadMore}>Try again</Button>}>
                  Could not load more loops. {feed.moreError}
                </Alert>
              )}
              {feed.hasMore && !observe && !feed.loadingMore && !feed.moreError && (
                <div className="flex justify-center">
                  <Button variant="secondary" size="sm" onClick={feed.loadMore} data-testid="feed-show-more">Show more loops</Button>
                </div>
              )}
              {!feed.hasMore && !feed.loading && feed.loops.length > 0 && (
                <p data-testid="feed-end" className="flex items-center justify-center gap-1.5 py-2 text-body-sm text-secondary">
                  <CheckCircle2 className="h-4 w-4 text-sig-ok" aria-hidden="true" />
                  You are all caught up
                </p>
              )}
            </>
          )}
        </div>
      )}
    </PageContainer>
  )

  if (drill) {
    return (
      <div data-testid="feed-page" data-layout={detailOpen ? 'drill-detail' : 'drill-list'} className="h-full min-h-0">
        {/* The list stays mounted while a loop has the page, so Back finds it where it was. */}
        <div ref={listRef} data-testid="feed-list-pane" className={cn('h-full min-h-0', detailOpen && 'hidden')}>{list}</div>
        {detailOpen && (
          <section aria-label="Loop" data-testid="feed-detail" className="h-full min-h-0 bg-canvas">
            <LoopPage key={openId} id={openId} onBack={closeLoop} onMissing={loopMissing} />
          </section>
        )}
      </div>
    )
  }
  // From 1280px a loop opens on its own page, as before: a /feed?loop= link goes there.
  if (openId != null && !twoPane && !off) return <Navigate to={loopRoute(openId)} replace />
  if (!twoPane || off) return list
  return (
    <div data-testid="feed-two-pane" className="fold-panes h-full min-h-0">
      <div className="min-h-0 min-w-0">{list}</div>
      <section aria-label="Loop" data-testid="feed-pane" className="fold-pane-detail min-h-0 min-w-0 border-l border-line-default bg-canvas">
        {shownId != null ? (
          <LoopPage key={shownId} id={shownId} pane />
        ) : (
          <p className="flex h-full items-center justify-center p-8 text-center text-body-sm text-tertiary">Pick a loop on the left to review it here.</p>
        )}
      </section>
    </div>
  )
}
