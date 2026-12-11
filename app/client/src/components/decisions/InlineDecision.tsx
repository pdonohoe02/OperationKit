import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Link } from 'react-router-dom'
import { MessageSquareText } from 'lucide-react'
import { OWN_ANSWER_CHOICE, chosenLabel, isAnswerableDecision, type DecisionView } from '@operationkit/shared'
import { ApiError, api } from '../../lib/api'
import { needsYouDecisionRoute } from '../../lib/routes'
import { Button, cn } from '../ui'
import { toast } from '../ui/Toaster'
import { postDecision, type DecideBody } from './DecisionBriefing'
import { DecisionQA, notifyNeedsYouChanged } from './DecisionQA'
import { DecisionSecretSection } from './DecisionSecretForm'
import { OwnAnswerForm } from './DecisionLinks'

/* Inline decision (obj 902452).

   Operator opened the Feed, saw "Needs you 1 · #902433 … decision · Open card", and
   the card he opened had no question on it either: a dead end. Every place a
   Needs-you item is listed now shows the decision ITSELF, right there:

     the question → one line of context → one button per option (the
     recommended one first in weight) → "Reply in your own words".

   Answering goes through `postDecision`, the same call the card page panel
   and the Needs you pop-up use, and the row leaves the list at once
   (`onAnswered`), before the next refetch. "Full briefing" opens the decision
   with its pros and cons in Needs you, for when one line is not enough.

   Presentation + the decide call only; which decisions to show comes from the
   server (`decision_ids` on a Needs-you card, open decisions on a loop). */

/** Fired with `{ id }` when a decision is answered inline, so every other row showing it leaves too. */
export const DECISION_ANSWERED_EVENT = 'cc:decision-answered'

function announceAnswered(id: number): void {
  try {
    window.dispatchEvent(new CustomEvent(DECISION_ANSWERED_EVENT, { detail: { id } }))
  } catch {
    /* non-browser */
  }
  notifyNeedsYouChanged()
}

export function InlineDecision({
  decision,
  onAnswered,
  from,
  label,
  onOpenFull,
  className,
}: {
  decision: DecisionView
  /** The decision is no longer open (answered here, or it went stale). The row should leave. */
  onAnswered?: (d: DecisionView) => void
  /** Who asked ("Operation Kit Dev"). */
  from?: string
  /** What it is about, above the question (e.g. the card: "#902433 Fix the reviewer"). */
  label?: ReactNode
  /** Open the full briefing in place (a pop-up); default = a link to it in Needs you. */
  onOpenFull?: () => void
  className?: string
}) {
  const [current, setCurrent] = useState<DecisionView>(decision)
  const [hadSecretId, setHadSecretId] = useState<number | null>((decision.secret_needs?.length ?? 0) > 0 ? decision.id : null)
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [replyOpen, setReplyOpen] = useState(false)
  const [done, setDone] = useState<DecisionView | null>(null)
  useEffect(() => {
    setCurrent(decision)
    if ((decision.secret_needs?.length ?? 0) > 0) setHadSecretId(decision.id)
  }, [decision])
  const b = current.briefing
  const who = from ?? current.agent_slug ?? 'the bot'
  const hasSecretNeeds = (current.secret_needs?.length ?? 0) > 0 || hadSecretId === current.id

  const decide = async (body: DecideBody): Promise<boolean> => {
    setBusy(body.choice)
    setError(null)
    try {
      const r = await postDecision(decision.id, body)
      setDone(r.decision)
      announceAnswered(decision.id)
      toast.success('Answer sent', { description: r.outcome_text || undefined })
      onAnswered?.(r.decision)
      return true
    } catch (e) {
      // An ask that outlived its card comes back cleared: it leaves the list too.
      const stale = e instanceof ApiError ? (e.body as { code?: string; decision?: DecisionView } | null) : null
      if (stale?.code === 'decision_stale' && stale.decision) {
        setDone(stale.decision)
        announceAnswered(decision.id)
        onAnswered?.(stale.decision)
      }
      setError(e instanceof Error ? e.message : 'That did not go through')
      return false
    } finally {
      setBusy(null)
    }
  }

  if (done && done.state !== 'open') {
    return (
      <div role="status" data-testid="inline-decision-done" data-decision-id={decision.id} className={cn('px-3 py-2 text-body-sm text-secondary', className)}>
        {done.state === 'decided'
          ? `${done.chosen === OWN_ANSWER_CHOICE ? 'Answered in your own words' : chosenLabel(done.briefing, done.chosen) ?? 'Answered'}. ${done.outcome_text ?? ''}`.trim()
          : 'This decision no longer needs an answer.'}
      </div>
    )
  }

  const context = (b.context || decision.raw_note || '').replace(/\s+/g, ' ').trim()
  return (
    <section
      data-testid="inline-decision"
      data-decision-id={decision.id}
      aria-label={`Decision: ${b.question}`}
      className={cn('flex min-w-0 flex-col gap-2 px-3 py-3', className)}
    >
      <div className="flex min-w-0 flex-col gap-0.5">
        {label && <div className="min-w-0 truncate text-caption text-secondary" data-testid="inline-decision-label">{label}</div>}
        <span className="text-caption font-medium uppercase tracking-eyebrow text-sig-needs-text">
          Decision needed{who ? ` · from ${who}` : ''}
        </span>
        <h3 className="break-words text-body-strong text-primary [overflow-wrap:anywhere]" data-testid="inline-decision-question">{b.question}</h3>
        {context && (
          <p className="truncate text-body-sm text-secondary" title={context} data-testid="inline-decision-context">{context}</p>
        )}
      </div>
      {hasSecretNeeds && (
        <DecisionSecretSection decision={current} onDecisionChange={setCurrent} compact />
      )}
      {hasSecretNeeds && (
        <DecisionQA
          decision={current}
          onChange={setCurrent}
          who={who}
          placeholder={`Ask ${who} (e.g. "how do I get this?")…`}
        />
      )}
      <div className="flex flex-wrap items-center gap-2" role="group" aria-label="Answer">
        {b.options.map(o => {
          const rec = o.key === b.recommended
          return (
            <Button
              key={o.key}
              size="sm"
              variant={rec ? 'primary' : 'secondary'}
              loading={busy === o.key}
              disabled={busy != null && busy !== o.key}
              onClick={() => void decide({ choice: o.key })}
              data-testid="inline-decision-option"
              data-key={o.key}
              title={`${o.key} · ${o.label}${o.next ? ` (then: ${o.next})` : ''}`}
              className="max-w-full"
            >
              <span className="truncate">{o.key} · {o.label}{rec ? ' (recommended)' : ''}</span>
            </Button>
          )
        })}
        <Button
          size="sm"
          variant="ghost"
          aria-expanded={replyOpen}
          onClick={() => setReplyOpen(v => !v)}
          leftIcon={<MessageSquareText className="h-3.5 w-3.5" aria-hidden="true" />}
          data-testid="inline-decision-reply-toggle"
        >
          Reply
        </Button>
        {onOpenFull ? (
          <button type="button" onClick={onOpenFull} className="text-caption text-accent-text hover:underline" data-testid="inline-decision-full">
            Full briefing
          </button>
        ) : (
          <Link to={needsYouDecisionRoute(decision.id)} className="text-caption text-accent-text hover:underline" data-testid="inline-decision-full">
            Full briefing
          </Link>
        )}
      </div>
      {replyOpen && (
        <OwnAnswerForm
          decisionId={decision.id}
          who={who}
          busy={busy === OWN_ANSWER_CHOICE}
          disabled={busy != null && busy !== OWN_ANSWER_CHOICE}
          onSubmit={answer => decide({ choice: OWN_ANSWER_CHOICE, answer })}
        />
      )}
      {error && <p role="alert" className="text-body-sm text-sig-bad-text">{error}</p>}
    </section>
  )
}

/**
 * The open, answerable decisions behind a list of ids (GET /api/decisions/:id
 * each). A decision answered here is dropped at once (`remove`); one that is
 * no longer open on the server, or not answerable, is left out.
 */
export function useOpenDecisions(ids: readonly number[]) {
  const key = useMemo(() => [...new Set(ids)].sort((a, b) => a - b).join(','), [ids])
  const [byId, setById] = useState<Map<number, DecisionView>>(new Map())
  const [gone, setGone] = useState<Set<number>>(new Set())
  const alive = useRef(true)
  useEffect(() => () => { alive.current = false }, [])
  useEffect(() => {
    alive.current = true
    const want = key ? key.split(',').map(Number) : []
    if (want.length === 0) { setById(new Map()); return }
    let cancelled = false
    void Promise.all(want.map(id =>
      api.get<{ decision: DecisionView }>(`/decisions/${id}`).then(r => r.decision).catch(() => null),
    )).then(rows => {
      if (cancelled || !alive.current) return
      const next = new Map<number, DecisionView>()
      for (const d of rows) if (d) next.set(d.id, d)
      setById(next)
    })
    return () => { cancelled = true }
  }, [key])
  const remove = useCallback((id: number) => setGone(prev => new Set(prev).add(id)), [])
  // Answered in another row on the same screen: leave here too, at once.
  useEffect(() => {
    const on = (e: Event) => {
      const id = (e as CustomEvent<{ id?: number }>).detail?.id
      if (typeof id === 'number') remove(id)
    }
    window.addEventListener(DECISION_ANSWERED_EVENT, on)
    return () => window.removeEventListener(DECISION_ANSWERED_EVENT, on)
  }, [remove])
  const decisions = useMemo(() => {
    const want = key ? key.split(',').map(Number) : []
    return want
      .map(id => byId.get(id))
      .filter((d): d is DecisionView => !!d && !gone.has(d.id) && isAnswerableDecision({ state: d.state, incomplete: d.incomplete, question: d.briefing.question, options: d.briefing.options }))
  }, [key, byId, gone])
  return { decisions, remove, loaded: byId.size > 0 || !key }
}

/** A list of inline decisions by id; each one leaves as soon as it is answered. */
export function InlineDecisionList({
  ids,
  from,
  label,
  onAnswered,
  className,
  itemClassName,
}: {
  ids: readonly number[]
  from?: (d: DecisionView) => string | undefined
  label?: (d: DecisionView) => ReactNode
  /** After an answer (e.g. refetch the list it sits in). */
  onAnswered?: (d: DecisionView) => void
  className?: string
  itemClassName?: string
}) {
  const { decisions, remove } = useOpenDecisions(ids)
  if (decisions.length === 0) return null
  return (
    <div className={cn('flex flex-col divide-y divide-line-default', className)} data-testid="inline-decision-list">
      {decisions.map(d => (
        <InlineDecision
          key={d.id}
          decision={d}
          from={from?.(d)}
          label={label?.(d)}
          className={itemClassName}
          onAnswered={next => { remove(d.id); onAnswered?.(next) }}
        />
      ))}
    </div>
  )
}
