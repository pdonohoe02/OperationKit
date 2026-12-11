import { useCallback, useEffect, useState, type ReactNode } from 'react'
import { Check, Minus } from 'lucide-react'
import {
  DENY_CHOICE,
  OWN_ANSWER_CHOICE,
  askableKind,
  chosenLabel,
  rememberByDefault,
  type DecisionOption,
  type DecisionView,
} from '@operationkit/shared'
import { api, ApiError } from '../../lib/api'
import { Badge, Button, cn } from '../ui'
import { DECISION_QA_POLL_MS, DecisionQA, notifyNeedsYouChanged } from './DecisionQA'
import { DecisionSecretSection } from './DecisionSecretForm'
import { CardThreadLink, DecisionLinkList, LinkedText, OwnAnswerForm } from './DecisionLinks'
import { DecisionAccessBlock, useDecisionAccess } from './AccessConnect'
import { confirmDecisionAnswered, markDecisionAnswered, unmarkDecisionAnswered } from './needsYouStore'

/* Decision briefing (obj 901059).

   Operator opened a card a bot wanted a decision on and could not see what the
   decision was; he approved anyway and nothing visibly happened. This renders
   the decision itself, everywhere it is asked (top of the card, the bot chat):

     context → ONE question → 2-4 options with pros / cons / what happens next,
     the recommended one marked → a Q&A thread with the bot that raised it →
     Choose / Deny → a plain one-line OUTCOME that says what was chosen and what
     happens next. A choice on a finished card never no-ops silently: the outcome
     says nothing was sent and offers "Reopen and apply".

   Token classes only (bg-surface-*, text-fg-*, border-line, status colours), so
   it reads the same in light and dark mode. */

export interface DecisionDecideResponse {
  decision: DecisionView
  outcome: DecisionView['outcome']
  outcome_text: string
  can_reopen: boolean
}

const POLL_MS = DECISION_QA_POLL_MS

/** The body of POST /api/decisions/:id/decide. */
export interface DecideBody {
  choice: string
  note?: string
  answer?: string
  reopen?: boolean
  /** obj 902656: "apply this to similar ones" — save the answer as a standing rule for the workspace. */
  remember?: boolean
}

/**
 * obj 902656 — "Apply this to similar ones": on by default, except for a money
 * or legal decision. Ticked = the answer is saved for the workspace and workers
 * follow it instead of asking the same thing again (Needs you → Saved answers).
 */
export function RememberToggle({ decision, value, onChange }: { decision: DecisionView; value: boolean; onChange: (v: boolean) => void }) {
  if (decision.incomplete || decision.state !== 'open') return null
  return (
    <label data-testid="remember-toggle" className="flex items-center gap-2 text-label text-secondary">
      <input type="checkbox" className="h-4 w-4 accent-[var(--accent)]" checked={value} onChange={e => onChange(e.target.checked)} />
      <span>Apply this to similar ones <span className="text-tertiary">(saved for this workspace; bots follow it instead of asking again)</span></span>
    </label>
  )
}

/** The default for the toggle: off for money and legal. */
export function rememberDefault(decision: DecisionView): boolean {
  return rememberByDefault(askableKind(decision.briefing))
}

/**
 * The ONE way the app answers a decision (obj 902452): the card page panel,
 * the Needs you pop-up and every inline Needs-you row call this, so an answer
 * given anywhere goes down the same server path (`applyDecision`).
 */
/**
 * Every answer path (card panel, Needs you pop-up and stack, inline rows, bot
 * chat) goes through here, so every Needs you badge drops the moment the person
 * answers (obj 902546): the decision leaves the shared store before the request
 * goes out, comes back if it fails, and stays out if the server says it was
 * already cleared (`decision_stale`).
 */
export async function postDecision(id: number, body: DecideBody): Promise<DecisionDecideResponse> {
  markDecisionAnswered(id)
  try {
    const r = await api.post<DecisionDecideResponse>(`/decisions/${id}/decide`, body)
    if (r?.decision && r.decision.state === 'open') unmarkDecisionAnswered(id)
    else confirmDecisionAnswered(id)
    return r
  } catch (e) {
    const code = e instanceof ApiError ? (e.body as { code?: string } | null)?.code : undefined
    if (code === 'decision_stale') confirmDecisionAnswered(id)
    else unmarkDecisionAnswered(id)
    throw e
  }
}

export function useDecision(id: number | null, initial?: DecisionView | null) {
  const [decision, setDecision] = useState<DecisionView | null>(initial ?? null)
  const [error, setError] = useState<string | null>(null)
  const load = useCallback(async () => {
    if (id == null) return
    try {
      const r = await api.get<{ decision: DecisionView }>(`/decisions/${id}`)
      setDecision(r.decision)
      setError(null)
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not load the decision')
    }
  }, [id])
  useEffect(() => {
    if (!initial) void load()
  }, [load, initial])
  return { decision, setDecision, error, reload: load }
}

export function OptionCard({
  opt,
  recommended,
  chosen,
  canChoose,
  busy,
  onChoose,
  shortcut,
  extra,
}: {
  opt: DecisionOption
  recommended: boolean
  chosen: boolean
  canChoose: boolean
  busy: boolean
  onChoose: () => void
  /** Keyboard key that chooses this option (the Needs you stack). */
  shortcut?: string
  /** Shown under "Next" (obj 902654: the option's Connect / Grant access buttons). */
  extra?: ReactNode
}) {
  return (
    <li
      data-testid="decision-option"
      data-key={opt.key}
      className={cn(
        'rounded-md border bg-surface-1 px-3 py-2.5',
        chosen ? 'border-success/60' : recommended ? 'border-[color:var(--accent-line)]' : 'border-line',
      )}
    >
      <div className="flex flex-wrap items-center gap-2">
        <span className="inline-flex h-5 min-w-5 items-center justify-center rounded border border-line bg-surface-2 px-1 font-mono text-xs text-fg-1">{opt.key}</span>
        <span className="min-w-0 break-words font-medium text-fg-0"><LinkedText text={opt.label} /></span>
        {recommended && <Badge tone="accent">Recommended</Badge>}
        {chosen && <Badge tone="verify">Chosen</Badge>}
      </div>
      <div className="mt-2 grid gap-x-4 gap-y-1 text-sm sm:grid-cols-2">
        <ul aria-label={`Pros of ${opt.label}`} className="space-y-0.5">
          {opt.pros.map((p, i) => (
            <li key={i} className="flex gap-1.5 text-fg-1">
              <Check className="mt-0.5 h-3.5 w-3.5 shrink-0 text-success" aria-hidden="true" />
              <span className="min-w-0 break-words"><span className="sr-only">Pro: </span><LinkedText text={p} /></span>
            </li>
          ))}
        </ul>
        <ul aria-label={`Cons of ${opt.label}`} className="space-y-0.5">
          {opt.cons.map((c, i) => (
            <li key={i} className="flex gap-1.5 text-fg-1">
              <Minus className="mt-0.5 h-3.5 w-3.5 shrink-0 text-danger" aria-hidden="true" />
              <span className="min-w-0 break-words"><span className="sr-only">Con: </span><LinkedText text={c} /></span>
            </li>
          ))}
        </ul>
      </div>
      <p className="mt-2 text-sm text-fg-2">
        <span className="font-medium text-fg-1">Next: </span>
        <LinkedText text={opt.next} />
      </p>
      {extra}
      {canChoose && (
        <div className="mt-2">
          <Button size="sm" variant={recommended ? 'primary' : 'secondary'} loading={busy} onClick={onChoose}>
            Choose {opt.key}
          </Button>
          {shortcut && <kbd className="ml-2 rounded border border-line bg-surface-2 px-1.5 py-0.5 font-sans text-xs text-fg-3" aria-label={`Shortcut ${shortcut}`}>{shortcut}</kbd>}
        </div>
      )}
    </li>
  )
}

/** obj 901151: the server wrote this briefing (decision-autobrief.ts). */
const AUTO_BRIEFING_FLAG = 'auto_briefing'

export function DecisionBriefing({
  decision: initial,
  onChange,
  botName,
  compact = false,
  stickyActions = false,
  pollMs = POLL_MS,
}: {
  decision: DecisionView
  onChange?: (d: DecisionView) => void
  /** Who answers questions in the thread. */
  botName?: string
  compact?: boolean
  /**
   * Pin Approve / Deny / own answer to the bottom of the surrounding scroller
   * (obj 901139), so a long briefing never pushes the action bar out of reach.
   */
  stickyActions?: boolean
  /** How often to check for the bot's answer while a question is pending. */
  pollMs?: number
}) {
  const [decision, setDecision] = useState<DecisionView>(initial)
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [denyOpen, setDenyOpen] = useState(false)
  const [note, setNote] = useState('')
  const [remember, setRemember] = useState(() => rememberDefault(initial))

  useEffect(() => setDecision(initial), [initial])

  const update = useCallback(
    (d: DecisionView) => {
      setDecision(d)
      onChange?.(d)
    },
    [onChange],
  )

  const b = decision.briefing
  const open = decision.state === 'open'
  const who = botName ?? decision.agent_slug ?? 'the bot'
  // obj 902654: options that need access carry their Connect / Grant button.
  const access = useDecisionAccess(decision.objective_id != null ? decision.id : null)

  const decide = async (choice: string, opts: { reopen?: boolean; answer?: string } = {}): Promise<boolean> => {
    setBusy(opts.reopen ? 'reopen' : choice)
    setError(null)
    try {
      const r = await postDecision(decision.id, {
        choice,
        ...(opts.answer ? { answer: opts.answer } : note.trim() ? { note: note.trim() } : {}),
        ...(opts.reopen ? { reopen: true } : {}),
        // obj 902656: only an explicit change from the default travels (the server applies the same default).
        ...(!opts.reopen && choice !== DENY_CHOICE && remember !== rememberDefault(decision) ? { remember } : {}),
      })
      update(r.decision)
      if (r.outcome === 'waiting_access') void access.reload()
      setDenyOpen(false)
      notifyNeedsYouChanged()
      return true
    } catch (e) {
      // obj 901084: an ask that outlived its card comes back cleared — show that, not a dead button.
      const stale = e instanceof ApiError ? (e.body as { code?: string; decision?: DecisionView } | null) : null
      if (stale?.code === 'decision_stale' && stale.decision) {
        update(stale.decision)
        notifyNeedsYouChanged()
      }
      setError(e instanceof ApiError || e instanceof Error ? e.message : 'That did not go through')
      return false
    } finally {
      setBusy(null)
    }
  }

  const eyebrow = open ? 'Decision needed' : decision.state === 'decided' ? 'Decided' : 'Withdrawn'

  return (
    <section
      data-testid="decision-briefing"
      data-state={decision.state}
      aria-label={`Decision: ${b.question || 'no question given'}`}
      className={cn(
        'rounded-lg border bg-surface-1 text-fg-0',
        open ? 'border-status-human/50' : 'border-line',
        compact ? 'p-3' : 'p-4',
      )}
    >
      <div className="flex flex-wrap items-center gap-2">
        <span className={cn('h-1.5 w-1.5 rounded-full', open ? 'bg-status-human' : 'bg-fg-3')} aria-hidden="true" />
        <span className={cn('text-xs font-semibold uppercase tracking-eyebrow', open ? 'text-status-human' : 'text-fg-3')}>{eyebrow}</span>
        <span className="ml-auto min-w-0">
          {/* obj 902219: a decision on a loop as a whole has no card thread. */}
          {decision.objective_id != null && <CardThreadLink objectiveId={decision.objective_id} />}
        </span>
      </div>

      {decision.incomplete && (
        <p role="note" data-testid="decision-flag" className="mt-2 rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-sm text-warning">
          No briefing given — ask {who} below what it needs before you choose.{b.question ? '' : ' It does not say what is being decided.'}
        </p>
      )}

      {!decision.incomplete && decision.flags.includes(AUTO_BRIEFING_FLAG) && (
        <p data-testid="decision-auto-briefing" className="mt-2 text-xs text-fg-3">
          Briefing written automatically from {who}&apos;s {decision.flags.includes('auto_briefing_fallback') ? 'note' : 'note and session summary'}: it stopped without one.
        </p>
      )}

      <h3 className="mt-2 break-words text-base font-semibold text-fg-0">{b.question ? <LinkedText text={b.question} /> : 'What is being decided was not stated.'}</h3>
      {b.context && <p className="mt-1 whitespace-pre-wrap break-words text-sm text-fg-1"><LinkedText text={b.context} /></p>}
      {decision.raw_note && decision.raw_note !== b.context && (
        <p className="mt-1 whitespace-pre-wrap break-words text-sm text-fg-2">
          {decision.flags.includes(AUTO_BRIEFING_FLAG) && <span className="font-medium text-fg-1">Its note: </span>}
          <LinkedText text={decision.raw_note} />
        </p>
      )}

      {b.options.length > 0 && (
        <ol className="mt-3 space-y-2" aria-label="Options">
          {b.options.map(o => (
            <OptionCard
              key={o.key}
              opt={o}
              recommended={o.key === b.recommended}
              chosen={decision.chosen === o.key}
              canChoose={open}
              busy={busy === o.key}
              onChoose={() => void decide(o.key)}
              extra={open ? <DecisionAccessBlock className="mt-2" view={access.view} optionKey={o.key} onChanged={() => void access.reload()} /> : undefined}
            />
          ))}
        </ol>
      )}
      {open && b.options.length > 0 && (
        <div className="mt-2"><RememberToggle decision={decision} value={remember} onChange={setRemember} /></div>
      )}
      {b.recommended_why && (
        <p className="mt-2 text-sm text-fg-2">
          <span className="font-medium text-fg-1">Why {b.recommended}: </span>
          <LinkedText text={b.recommended_why} />
        </p>
      )}

      {/* The result — what was chosen, what happens next. Never a dead click. */}
      {decision.state === 'decided' && (
        <div
          role="status"
          data-testid="decision-outcome"
          data-outcome={decision.outcome ?? ''}
          className={cn(
            'mt-3 rounded-md border px-3 py-2 text-sm',
            decision.outcome === 'card_done' || decision.outcome === 'failed' || decision.outcome === 'waiting_access'
              ? 'border-warning/40 bg-warning/10 text-fg-0'
              : 'border-success/40 bg-success/10 text-fg-0',
          )}
        >
          <p className="font-medium">{decision.chosen === OWN_ANSWER_CHOICE ? 'Your own answer' : chosenLabel(b, decision.chosen)}{decision.decided_by ? ` · ${decision.decided_by}` : ''}</p>
          {decision.chosen === OWN_ANSWER_CHOICE && decision.decision_note && (
            <blockquote data-testid="decision-own-answer" className="mt-1 whitespace-pre-wrap break-words border-l-2 border-line pl-2 text-fg-1">
              <LinkedText text={decision.decision_note} />
            </blockquote>
          )}
          {decision.chosen !== OWN_ANSWER_CHOICE && decision.decision_note && (
            <p className="mt-0.5 break-words text-fg-1">Note: <LinkedText text={decision.decision_note} /></p>
          )}
          <p className="mt-0.5 break-words">{decision.outcome_text ? <LinkedText text={decision.outcome_text} /> : 'Recorded.'}</p>
          {decision.outcome === 'waiting_access' && (
            <DecisionAccessBlock className="mt-2" view={access.view} optionKey={decision.chosen} onChanged={() => void access.reload()} heading="Connect it now: the card resumes by itself" />
          )}
          {(decision.outcome === 'card_done' || decision.outcome === 'delivered') && decision.chosen !== DENY_CHOICE && decision.can_reopen !== false && (
            <div className="mt-2">
              <Button size="sm" variant="primary" loading={busy === 'reopen'} onClick={() => void decide(decision.chosen as string, { reopen: true })}>
                {decision.outcome === 'delivered' ? 'Also reopen this card' : 'Reopen and apply'}
              </Button>
            </div>
          )}
        </div>
      )}
      {decision.state === 'withdrawn' && (
        <p role="status" data-testid="decision-withdrawn" className="mt-3 text-sm text-fg-2">
          This decision no longer needs an answer{decision.withdrawn_reason ? `: ${decision.withdrawn_reason.replace(/^superseded/, 'replaced')}` : ''}.
        </p>
      )}

      {/* Inline masked secret form + retrieval instructions when required (obj 902688). */}
      <DecisionSecretSection decision={decision} onDecisionChange={update} className="mt-3" />

      {/* Every link the decision mentioned (e.g. the PRs it asked to merge). */}
      <DecisionLinkList decision={decision} />

      {/* Q&A thread with the bot that raised it */}
      <DecisionQA
        decision={decision}
        onChange={update}
        who={who}
        pollMs={pollMs}
        placeholder={(decision.secret_needs?.length ?? 0) > 0 ? `Ask ${who} (e.g. "how do I get this?")…` : undefined}
        emptyHint={(decision.secret_needs?.length ?? 0) > 0 ? `Not sure how to get this credential? Ask ${who} here without leaving this card.` : undefined}
      />

      {/* Approve / deny stays available alongside the thread */}
      {open && (
        <div
          data-testid="decision-actions"
          className={cn(
            'mt-3 flex flex-wrap items-center gap-2',
            stickyActions && cn('sticky bottom-0 z-10 border-t border-line-soft bg-surface-1 pb-1 pt-3', compact ? '-mx-3 px-3' : '-mx-4 px-4'),
          )}
        >
          {decision.incomplete && (
            <Button size="sm" variant="primary" loading={busy === 'approve'} onClick={() => void decide('approve')}>Approve as proposed</Button>
          )}
          {!denyOpen ? (
            <Button size="sm" variant="ghost" onClick={() => setDenyOpen(true)}>{decision.incomplete ? 'Deny' : 'None of these (deny)'}</Button>
          ) : (
            <div className="flex w-full flex-wrap items-center gap-2">
              <label htmlFor={`decision-note-${decision.id}`} className="sr-only">Why not (optional)</label>
              <input
                id={`decision-note-${decision.id}`}
                value={note}
                onChange={e => setNote(e.target.value)}
                placeholder="Why not? (optional)"
                className="min-w-0 flex-1 rounded-md border border-line bg-surface-field px-2.5 py-1.5 text-lg text-fg-0 placeholder:text-fg-3 focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent/30 sm:text-sm"
              />
              <Button size="sm" variant="danger" loading={busy === DENY_CHOICE} onClick={() => void decide(DENY_CHOICE)}>Deny</Button>
              <Button size="sm" variant="ghost" onClick={() => setDenyOpen(false)}>Cancel</Button>
            </div>
          )}
          <OwnAnswerForm
            className="w-full"
            decisionId={decision.id}
            who={who}
            busy={busy === OWN_ANSWER_CHOICE}
            disabled={!!busy && busy !== OWN_ANSWER_CHOICE}
            onSubmit={answer => decide(OWN_ANSWER_CHOICE, { answer })}
          />
        </div>
      )}

      {error && <p role="alert" className="mt-2 text-sm text-danger">{error}</p>}
    </section>
  )
}

/** The panel's own scroll box: bounded so the card thread below always keeps room (obj 901139). */
export const CARD_DECISION_SCROLL_CLASS = 'max-h-[min(60vh,40rem)] overflow-y-auto overscroll-contain'

/**
 * Top-of-card panel: the card's open decision, or its latest decided one (so
 * the outcome stays visible after approve/deny). Renders nothing otherwise.
 *
 * obj 901139: the panel sits in the card's fixed-height column above the
 * thread. A long briefing used to grow past the screen, so its buttons and the
 * thread were cut off with no way to scroll to them. Now the panel is its own
 * bounded scroller with the action bar pinned to its bottom, and a decided
 * decision folds to one line (what was chosen, open it for the full briefing).
 */
export function CardDecisionPanel({ objectiveId, botName }: { objectiveId: number; botName?: string }) {
  const [decision, setDecision] = useState<DecisionView | null>(null)
  useEffect(() => {
    let alive = true
    const load = async () => {
      try {
        const r = await api.get<{ decisions: DecisionView[] }>(`/decisions?objective_id=${objectiveId}`)
        if (!alive) return
        const open = r.decisions.find(d => d.state === 'open')
        const latest = r.decisions.find(d => d.state === 'decided')
        setDecision(open ?? latest ?? null)
      } catch {
        if (alive) setDecision(null)
      }
    }
    void load()
    const t = setInterval(load, 15_000)
    return () => {
      alive = false
      clearInterval(t)
    }
  }, [objectiveId])
  const [override, setOverride] = useState<{ id: number; expanded: boolean } | null>(null)
  if (!decision) return null
  const open = decision.state === 'open'
  // Open decisions (and a choice still waiting on "Reopen and apply") show in full;
  // a settled one folds to one line until the person opens it.
  const actionable = open || decision.outcome === 'waiting_access' || ((decision.outcome === 'card_done' || decision.outcome === 'delivered') && decision.chosen !== DENY_CHOICE && decision.can_reopen !== false)
  const expanded = override?.id === decision.id ? override.expanded : actionable
  const setExpandedFor = (id: number | null) => setOverride({ id: decision.id, expanded: id != null })
  return (
    <div className="shrink-0 border-b border-line bg-surface-2/40" data-testid="card-decision-panel" data-expanded={expanded ? '1' : '0'}>
      {expanded ? (
        <div className={CARD_DECISION_SCROLL_CLASS} data-testid="card-decision-scroll">
          <div className="mx-auto max-w-4xl px-4 py-3">
            <div className="mb-1 flex justify-end">
              <Button size="sm" variant="ghost" onClick={() => setExpandedFor(null)} aria-expanded="true">Hide decision</Button>
            </div>
            <DecisionBriefing decision={decision} onChange={setDecision} botName={botName} stickyActions />
          </div>
        </div>
      ) : (
        <div className="mx-auto flex max-w-4xl min-w-0 items-center gap-2 px-4 py-2 text-sm" data-testid="card-decision-folded">
          <span className={cn('h-1.5 w-1.5 shrink-0 rounded-full', open ? 'bg-status-human' : 'bg-fg-3')} aria-hidden="true" />
          <span className={cn('shrink-0 text-xs font-semibold uppercase tracking-eyebrow', open ? 'text-status-human' : 'text-fg-3')}>{open ? 'Decision needed' : decision.state === 'decided' ? 'Decided' : 'Withdrawn'}</span>
          <span className="min-w-0 flex-1 truncate text-fg-1">
            {chosenLabel(decision.briefing, decision.chosen, decision.decision_note) ?? decision.withdrawn_reason ?? ''}
            {decision.briefing.question ? ` — ${decision.briefing.question}` : ''}
          </span>
          <Button size="sm" variant="ghost" onClick={() => setExpandedFor(decision.id)} aria-expanded="false">Show decision</Button>
        </div>
      )}
    </div>
  )
}
