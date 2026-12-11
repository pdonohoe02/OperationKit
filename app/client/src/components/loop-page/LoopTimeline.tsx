import { useState, type ReactNode } from 'react'
import { Link } from 'react-router-dom'
import { ChevronDown, ChevronRight, GitPullRequest } from 'lucide-react'
import { Button, FOCUS_RING, cn } from '../ui'
import { NEEDS_YOU_ROUTE } from '../../lib/routes'
import { dayAndTime, eventHeadline, groupTimeline, type LoopEventView } from './loopView'

/** Kinds whose body is the point of the item (shown as text, not just the headline). */
const BODY_KINDS = new Set(['update', 'helper_reply', 'marked_complete', 'sent_back', 'handoff', 'closed', 'dropped', 'reopened', 'stuck', 'unstuck', 'goal_changed', 'unstick_wake', 'unstick_failed', 'needs_person'])

const REF_CHIP = 'inline-flex h-5 items-center gap-1 rounded-sm px-1.5 text-caption font-medium'

function actorLabel(e: LoopEventView, botName: (slug: string) => string, personName: (id: string) => string): string {
  if (e.actor_type === 'bot') return botName(e.actor)
  if (e.actor_type === 'person') return personName(e.actor)
  return 'System'
}

/** One rail row (Calm timeline, Figma 32:311 / 32:317 / 32:325): a dot on a thin line, the text, when, and reference chips. */
function RailRow({ dot, children, testId, kind }: { dot: string; children: ReactNode; testId: string; kind?: string }) {
  return (
    <li data-testid={testId} data-kind={kind} className="group relative flex min-w-0 gap-3 pb-4 last:pb-0">
      <span aria-hidden="true" className="relative flex w-2 shrink-0 justify-center">
        <span className="absolute bottom-[-4px] top-3 w-px bg-[color:var(--line-default)] group-last:hidden" />
        <span className={cn('relative mt-[7px] h-2 w-2 rounded-pill', dot)} />
      </span>
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">{children}</div>
    </li>
  )
}

function EventRow({ e, botName, personName }: { e: LoopEventView; botName: (s: string) => string; personName: (id: string) => string }) {
  const showBody = !!e.body && BODY_KINDS.has(e.kind)
  const hasCard = e.objective_id != null && !e.hidden_card
  const dot = e.decision_id != null ? 'bg-sig-needs' : hasCard ? 'bg-accent-solid' : 'bg-[color:var(--text-tertiary)]'
  return (
    <RailRow dot={dot} testId="loop-timeline-item" kind={e.kind}>
      <span className="text-body-sm text-primary">
        <span className="font-medium">{actorLabel(e, botName, personName)}</span> <span className="text-secondary">{eventHeadline(e)}</span>
      </span>
      {showBody && <p className="whitespace-pre-wrap break-words text-body-sm text-primary [overflow-wrap:anywhere]">{e.body}</p>}
      <span className="flex flex-wrap items-center gap-2">
        <span className="text-caption text-secondary" title={e.at}>{dayAndTime(e.at)}</span>
        {hasCard && (
          <Link to={`/o/${e.objective_id}`} className={cn(REF_CHIP, 'bg-inset text-secondary hover:text-primary', FOCUS_RING)}>Card #{e.objective_id}</Link>
        )}
        {e.decision_id != null && (
          <Link to={NEEDS_YOU_ROUTE} className={cn(REF_CHIP, 'bg-sig-needs-tint text-sig-needs-text hover:underline', FOCUS_RING)}>Decision</Link>
        )}
        {e.pr_url && (
          <a href={e.pr_url} target="_blank" rel="noopener noreferrer" className={cn(REF_CHIP, 'bg-inset text-secondary hover:text-primary', FOCUS_RING)}>
            <GitPullRequest className="h-3 w-3" aria-hidden="true" />PR
          </a>
        )}
      </span>
    </RailRow>
  )
}

/**
 * The loop's timeline, newest first (design §9.3 item 6), as a Calm rail. Card,
 * decision and PR items carry a chip that opens them; mirrored card moves are
 * grouped ("3 cards moved to done"), with the cards one tap away.
 */
export function LoopTimeline({
  events,
  hasMore,
  loadingMore,
  onLoadMore,
  botName,
  personName,
}: {
  events: LoopEventView[]
  hasMore: boolean
  loadingMore: boolean
  onLoadMore: () => void
  botName: (slug: string) => string
  personName: (id: string) => string
}) {
  const [open, setOpen] = useState<Set<string>>(new Set())
  const items = groupTimeline(events)
  if (items.length === 0) return <p className="text-body-sm text-tertiary">Nothing has happened on this loop yet.</p>
  return (
    <div className="flex flex-col gap-3">
      <ol aria-label="Timeline" className="flex flex-col" data-testid="loop-timeline">
        {items.map(item => {
          if (item.type === 'event') return <EventRow key={item.event.id} e={item.event} botName={botName} personName={personName} />
          const expanded = open.has(item.key)
          const first = item.events[0]
          return (
            <RailRow key={item.key} dot="bg-accent-solid" testId="loop-timeline-group">
              <button
                type="button"
                aria-expanded={expanded}
                onClick={() => setOpen(prev => {
                  const next = new Set(prev)
                  if (next.has(item.key)) next.delete(item.key)
                  else next.add(item.key)
                  return next
                })}
                className={cn('flex w-fit items-center gap-1 rounded-sm text-left text-body-sm text-primary hover:text-accent-text', FOCUS_RING)}
              >
                {expanded ? <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" /> : <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />}
                <span>{item.events.length} cards {item.to ? `moved to ${item.to}` : 'changed'}</span>
              </button>
              <span className="text-caption text-secondary" title={first.at}>{dayAndTime(first.at)}</span>
              {expanded && (
                <ol className="mt-2 flex flex-col border-l border-line-default pl-3">
                  {item.events.map(e => <EventRow key={e.id} e={e} botName={botName} personName={personName} />)}
                </ol>
              )}
            </RailRow>
          )
        })}
      </ol>
      {hasMore && (
        <Button size="sm" variant="ghost" className="self-start" onClick={onLoadMore} loading={loadingMore}>Show older</Button>
      )}
    </div>
  )
}
