import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { useNavigate } from 'react-router-dom'
import { ArrowLeft, ArrowRight, ChevronLeft, TriangleAlert } from 'lucide-react'
import {
  DENY_CHOICE,
  NO_BRIEFING_TEXT,
  OWN_ANSWER_CHOICE,
  STACK_SHORTCUTS,
  URGENCY_LABELS,
  hasNoBriefing,
  optionFor,
  stackActionForKey,
  type DecisionOutcome,
  type DecisionQueueItem,
  type DecisionView,
} from '@operationkit/shared'
import { ApiError } from '../../lib/api'
import { useMediaQuery } from '../../hooks/useMediaQuery'
import { Button, DecisionCard, Modal, SectionLabel, cn, type DecisionOption } from '../ui'
import { AskedAt } from './AskedAt'
import { RememberToggle, postDecision, rememberDefault } from './DecisionBriefing'
import { CardThreadLink, DecisionLinkList, LinkedText } from './DecisionLinks'
import { DecisionQA, notifyNeedsYouChanged } from './DecisionQA'
import { DecisionSecretSection } from './DecisionSecretForm'
import { LoopChip } from '../loop-page/LoopChip'
import { DecisionAccessBlock, useDecisionAccess } from './AccessConnect'

/* The decision pop-up (obj 902311, Calm redesign 3/9, Figma 65:2855; phone
   sheet 67:4328). Operator, comment 1: decisions are not in chat. Each lives on its
   loop in Needs you, and Review opens this:

     Needs you · Loop: Pricing page refresh · from Example CTO
     Approve the pricing change?
     WHAT IT NEEDS FROM YOU     where things stand (the briefing's context)
     YOUR OPTIONS               each with + pros and − cons, one Recommended
     RECOMMENDED ACTION         why the bot recommends it
     ANYTHING THE BOT SHOULD KNOW? (OPTIONAL)   sent with the choice as its note
     Not now · Choose the other option · Approve recommended (accent, white text)

   Nothing new on the server: the choice goes to the existing
   POST /api/decisions/:id/decide {choice, note?, answer?, reopen?}. Every path
   the old one-at-a-time stack had is kept here: none of these (deny, with the
   note as the reason), the note sent as your own answer, questions to the bot
   before choosing, the card and loop links, Reopen and apply for a job that
   ended by asking, an ask that went stale, moving to the previous / next
   decision, and the keyboard shortcuts (STACK_SHORTCUTS). */

/** A queued decision as the client receives it (names the server adds). */
export interface QueueItem extends DecisionQueueItem {
  card: (NonNullable<DecisionQueueItem['card']> & { bot_name?: string | null }) | null
  loop?: (NonNullable<DecisionQueueItem['loop']> & { owner_bot_name?: string | null }) | null
}

export interface DecisionResult {
  decisionId: number
  outcome: DecisionOutcome | 'stale'
  text: string
  /** A job that ended by asking: offer Reopen and apply instead of moving on. */
  canReopen: boolean
  chosen: string | null
}

/** How long the result line stays before the pop-up moves on by itself. */
export const AUTO_ADVANCE_MS = 1800

/** Who asked: the card's bot, the loop's owner bot, the raising agent. */
export function whoAsked(item: QueueItem): string {
  return item.card?.bot_name || item.card?.bot || item.loop?.owner_bot_name || item.loop?.owner_bot || item.decision.agent_slug || 'the bot'
}

/**
 * The options the pop-up offers. A decision with no briefing and no options
 * (a legacy stop) still gets a real choice: go ahead as proposed, or not.
 */
export function popupOptions(d: DecisionView): { options: DecisionOption[]; recommended: string | undefined } {
  const b = d.briefing
  if (hasNoBriefing(d) && b.options.length === 0) {
    return {
      options: [
        { key: 'approve', label: 'Go ahead as proposed' },
        { key: DENY_CHOICE, label: 'Do not go ahead' },
      ],
      recommended: 'approve',
    }
  }
  const options = b.options.map(o => ({ key: o.key, label: o.label, pros: o.pros, cons: o.cons, next: o.next }))
  return { options, recommended: optionFor(b, b.recommended) ? b.recommended : undefined }
}

function isTypingTarget(t: EventTarget | null, key: string): boolean {
  const el = t as HTMLElement | null
  if (!el || typeof el.tagName !== 'string') return false
  if (el.tagName === 'INPUT') {
    // A focused option radio is not a text box: shortcuts still work, except the
    // arrows, which move between the options natively.
    const type = (el as HTMLInputElement).type
    if (type === 'radio' || type === 'checkbox') return key.startsWith('Arrow')
    return true
  }
  return el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable
}

function Kbd({ children, label }: { children: ReactNode; label?: string }) {
  return <kbd aria-label={label} className="inline-flex items-center rounded-sm border border-line-default bg-inset px-1.5 py-0.5 font-sans text-caption text-tertiary">{children}</kbd>
}

function keyLabel(k: string): ReactNode {
  if (k === 'ArrowRight') return <ArrowRight className="h-3 w-3" aria-label="Right arrow" />
  if (k === 'ArrowLeft') return <ArrowLeft className="h-3 w-3" aria-label="Left arrow" />
  return k
}

/** The keyboard shortcut list (press ?). */
export function ShortcutsModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  return (
    <Modal open={open} onClose={onClose} labelledBy="stack-help-title" size="sm">
      <div className="p-5">
        <h2 id="stack-help-title" className="text-heading text-primary">Keyboard shortcuts</h2>
        <ul className="mt-3 space-y-2" data-testid="stack-shortcuts">
          {STACK_SHORTCUTS.map(s => (
            <li key={s.action} className="flex items-center justify-between gap-4 text-body-sm text-primary">
              <span>{s.label}</span>
              <span className="flex shrink-0 gap-1">
                {(s.action === 'option' ? ['1', '–', '4'] : s.keys).map(k => (k === '–' ? <span key="dash" className="text-tertiary">–</span> : <Kbd key={k}>{keyLabel(k)}</Kbd>))}
              </span>
            </li>
          ))}
        </ul>
        <p className="mt-3 text-caption text-tertiary">Shortcuts work while a decision is open, and pause while you type in a box. Esc leaves the box.</p>
        <div className="mt-4 flex justify-end">
          <Button size="sm" variant="secondary" onClick={onClose}>Close</Button>
        </div>
      </div>
    </Modal>
  )
}

/**
 * Where the decision is drawn: a centred pop-up on a wide desktop (65:2855),
 * a sheet that slides up on a phone-width window (67:4328), or IN the page
 * (`inline`): below 1280px Needs you drills in (obj 902375) and the decision
 * takes the page, list hidden. The inline frame scrolls on its own, so the
 * answer buttons (stickyActions) stay at its foot like they do in the sheet.
 */
function PopupFrame({ inline, phone, onClose, titleId, children }: {
  inline: boolean
  phone: boolean
  onClose: () => void
  titleId: string
  children: ReactNode
}) {
  if (inline) {
    return (
      <section
        aria-labelledby={titleId}
        data-testid="decision-pane"
        className="min-h-0 flex-1 overflow-y-auto overscroll-contain bg-raised"
      >
        {children}
      </section>
    )
  }
  return (
    <Modal
      open
      onClose={onClose}
      labelledBy={titleId}
      size="lg"
      variant={phone ? 'sheet' : 'center'}
      panelClassName={phone ? undefined : 'sm:max-w-[600px]'}
    >
      {phone && <span aria-hidden="true" data-testid="sheet-grabber" className="mx-auto mt-2 block h-1 w-9 rounded-pill bg-[color:var(--line-strong)]" />}
      {children}
    </Modal>
  )
}

export function DecisionPopup({
  item,
  position,
  total,
  onClose,
  onMove,
  onDecided,
  onAdvance,
  onDecisionChange,
  autoAdvanceMs = AUTO_ADVANCE_MS,
  inline = false,
  onBack,
}: {
  /** The decision open in the pop-up; null = closed. */
  item: QueueItem | null
  /** 1-based place among the decisions waiting. */
  position: number
  total: number
  onClose: () => void
  /** Previous / next decision (wraps). */
  onMove: (dir: 'next' | 'prev') => void
  /** A choice went through (the parent counts it). */
  onDecided?: () => void
  /** The result was shown: reload and show the decision that took its place (or close). */
  onAdvance: (answeredId: number) => void | Promise<void>
  onDecisionChange: (d: DecisionView) => void
  autoAdvanceMs?: number
  /**
   * Drill-in (obj 902375): draw the decision in the page instead of a Modal.
   * Same parts, same answers, no backdrop. Null item = nothing drawn.
   */
  inline?: boolean
  /**
   * Inline only: a bar across the top with Back (to the list) and the
   * previous / next stepper, which then leaves the foot of the card.
   */
  onBack?: () => void
}) {
  const navigate = useNavigate()
  const phone = useMediaQuery('(max-width: 639px)')
  const titleId = `decision-pop-${useId().replace(/:/g, '')}`
  const [result, setResult] = useState<DecisionResult | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [note, setNote] = useState('')
  const [selected, setSelected] = useState<string | undefined>(undefined)
  const [askOpen, setAskOpen] = useState(false)
  const [denyOpen, setDenyOpen] = useState(false)
  const [remember, setRemember] = useState(true)
  const [hadSecretNeeds, setHadSecretNeeds] = useState(false)
  const [help, setHelp] = useState(false)
  const noteRef = useRef<HTMLTextAreaElement | null>(null)
  const qaRef = useRef<HTMLInputElement | null>(null)
  const advanceTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  const id = item?.decision.id ?? null
  const view = item ? popupOptions(item.decision) : { options: [], recommended: undefined }
  const recommendedKey = view.recommended
  // obj 902654: an option that needs access (Gmail read, Sheets, Slack…) shows its Connect / Grant button here.
  const access = useDecisionAccess(item && item.decision.objective_id != null ? id : null)

  // A different decision: start clean, the recommendation pre-selected.
  useEffect(() => {
    setNote('')
    setError(null)
    setAskOpen(false)
    setDenyOpen(false)
    setRemember(item ? rememberDefault(item.decision) : true)
    setHadSecretNeeds((item?.decision.secret_needs?.length ?? 0) > 0)
    setSelected(recommendedKey)
    // A pending auto-advance belonged to the decision we just left: never let
    // it fire on the next one (or after Back took the person to the list).
    if (advanceTimer.current) clearTimeout(advanceTimer.current)
    advanceTimer.current = null
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id])

  useEffect(() => () => {
    if (advanceTimer.current) clearTimeout(advanceTimer.current)
  }, [])

  const advance = useCallback(async () => {
    if (advanceTimer.current) clearTimeout(advanceTimer.current)
    advanceTimer.current = null
    const answered = result?.decisionId ?? id
    if (answered == null) {
      setResult(null)
      return
    }
    setError(null)
    try {
      await onAdvance(answered)
      setResult(null)
    } catch (e) {
      // Could not find out what comes next (network): stay on this result and say so.
      setError(e instanceof Error ? e.message : 'Could not check for the next decision')
    }
  }, [result, id, onAdvance])
  // The timer must call the latest advance (it closes over `result`).
  const advanceRef = useRef(advance)
  useEffect(() => {
    advanceRef.current = advance
  }, [advance])

  const showResult = (r: DecisionResult) => {
    setResult(r)
    notifyNeedsYouChanged()
    // A choice waiting on access stays on screen: its Connect button is the next step.
    if (!r.canReopen && r.outcome !== 'waiting_access') {
      if (advanceTimer.current) clearTimeout(advanceTimer.current)
      advanceTimer.current = setTimeout(() => void advanceRef.current(), autoAdvanceMs)
    }
  }

  const decide = async (choice: string, opts: { reopen?: boolean; answer?: string } = {}): Promise<boolean> => {
    if (!item || busy) return false
    const d = item.decision
    const text = note.trim()
    setBusy(opts.reopen ? 'reopen' : choice)
    setError(null)
    try {
      const r = await postDecision(d.id, {
        choice,
        // "Anything the bot should know?" travels with the choice as its note.
        ...(text && !opts.answer && !opts.reopen ? { note: text } : {}),
        ...(opts.answer ? { answer: opts.answer } : {}),
        ...(opts.reopen ? { reopen: true } : {}),
        // obj 902656: only an explicit change from the default travels (the server applies the same default).
        ...(!opts.reopen && choice !== DENY_CHOICE && remember !== rememberDefault(d) ? { remember } : {}),
      })
      onDecisionChange(r.decision)
      if (r.outcome === 'waiting_access') void access.reload()
      if (!opts.reopen) onDecided?.()
      showResult({
        decisionId: d.id,
        outcome: r.outcome ?? 'recorded',
        text: r.outcome_text,
        canReopen: !!r.can_reopen && r.decision.chosen !== DENY_CHOICE,
        chosen: r.decision.chosen,
      })
      return true
    } catch (e) {
      const body = e instanceof ApiError ? (e.body as { code?: string; decision?: DecisionView } | null) : null
      if (body?.code === 'decision_stale') {
        if (body.decision) onDecisionChange(body.decision)
        showResult({ decisionId: d.id, outcome: 'stale', text: (e as Error).message, canReopen: false, chosen: null })
      } else {
        setError(e instanceof Error ? e.message : 'That did not go through')
      }
      return false
    } finally {
      setBusy(null)
    }
  }

  /** "None of these": confirm first, with the note box as the reason (optional). */
  const openDeny = () => {
    setDenyOpen(true)
    setTimeout(() => noteRef.current?.focus(), 0)
  }

  const close = () => {
    if (result) void advance()
    else onClose()
  }

  /** Inline Back: to the list, and a pending auto-advance never fires after it. */
  const back = () => {
    if (advanceTimer.current) clearTimeout(advanceTimer.current)
    advanceTimer.current = null
    setResult(null)
    onBack?.()
  }

  // ── keyboard (only while a decision is open) ────────────────────────────
  const keyHandler = useRef<(e: KeyboardEvent) => void>(() => {})
  keyHandler.current = (e: KeyboardEvent) => {
    if (!item || e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey) return
    if (isTypingTarget(e.target, e.key)) {
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        ;(e.target as HTMLElement).blur()
      }
      return
    }
    const hit = stackActionForKey(e.key)
    if (!hit) return
    // A focused button or link answers Enter itself.
    const tag = (e.target as HTMLElement | null)?.tagName
    if (e.key === 'Enter' && (tag === 'BUTTON' || tag === 'A')) return
    if (hit.action === 'help') {
      e.preventDefault()
      setHelp(h => !h)
      return
    }
    if (help) return
    if (result) {
      // Mid-result: any move (or Enter) goes straight on.
      if (hit.action === 'next' || hit.action === 'approve' || hit.action === 'prev') {
        e.preventDefault()
        void advance()
      }
      return
    }
    switch (hit.action) {
      case 'approve':
        if (recommendedKey) {
          e.preventDefault()
          void decide(recommendedKey)
        }
        return
      case 'option': {
        const opt = item.decision.briefing.options[hit.index ?? -1]
        if (opt) {
          e.preventDefault()
          void decide(opt.key)
        }
        return
      }
      case 'deny':
        e.preventDefault()
        openDeny()
        return
      case 'answer':
        e.preventDefault()
        noteRef.current?.focus()
        return
      case 'next':
      case 'prev':
        if (total > 1) {
          e.preventDefault()
          onMove(hit.action)
        }
        return
      case 'ask':
        e.preventDefault()
        setAskOpen(true)
        setTimeout(() => qaRef.current?.focus(), 0)
        return
      case 'open':
        e.preventDefault()
        if (item.card) navigate(`/o/${item.card.id}`)
        return
    }
  }
  useEffect(() => {
    if (!item) return
    const on = (e: KeyboardEvent) => keyHandler.current(e)
    window.addEventListener('keydown', on)
    return () => window.removeEventListener('keydown', on)
  }, [item])

  if (!item) return <ShortcutsModal open={help} onClose={() => setHelp(false)} />

  const d = item.decision
  const b = d.briefing
  const who = whoAsked(item)
  const noBriefing = hasNoBriefing(d)
  const urgency = URGENCY_LABELS[item.urgency]
  const locked = !!result || !!busy
  const recommended = optionFor(b, b.recommended)
  const loopName = item.loop?.title ?? undefined
  const showResultHere = result && result.decisionId === d.id
  const topBar = inline && !!onBack
  const hasSecretNeeds = (d.secret_needs?.length ?? 0) > 0 || hadSecretNeeds

  const stepper = (
    <span className="flex items-center gap-1">
      <Button size="sm" variant="ghost" aria-label="Previous decision" disabled={total < 2 || locked} onClick={() => onMove('prev')}>
        <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
      </Button>
      <span data-testid="stack-position" className="text-caption tabular-nums text-tertiary">{position} of {total}</span>
      <Button size="sm" variant="ghost" aria-label="Next decision" disabled={total < 2 || locked} onClick={() => onMove('next')}>
        <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
      </Button>
    </span>
  )

  const needs = (
    <div className="flex flex-col gap-2">
      {noBriefing && (
        <div role="note" data-testid="stack-no-briefing" className="flex gap-2 rounded-md bg-sig-warn-tint px-3 py-2 text-body-sm text-primary">
          <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0 text-sig-warn-text" aria-hidden="true" />
          <div>
            <p className="font-medium">{NO_BRIEFING_TEXT}</p>
            {d.raw_note && <p className="mt-1 whitespace-pre-wrap break-words">What {who} said: “<LinkedText text={d.raw_note} />”</p>}
          </div>
        </div>
      )}
      {!noBriefing && d.flags.includes('auto_briefing') && (
        <p data-testid="stack-auto-briefing" className="text-caption text-tertiary">
          {who} stopped without a briefing, so this one was written automatically from its {d.flags.includes('auto_briefing_fallback') ? 'note' : 'note and session summary'}.
        </p>
      )}
      {b.context && !(noBriefing && b.context === d.raw_note) ? (
        <p data-testid="stack-context" className="whitespace-pre-wrap break-words"><LinkedText text={b.context} /></p>
      ) : !noBriefing ? (
        <p className="text-secondary">{who} did not say more than the question.</p>
      ) : null}
    </div>
  )

  return (
    <>
      <PopupFrame inline={inline} phone={phone} onClose={close} titleId={titleId}>
        {topBar && (
          <div data-testid="decision-drill-bar" className="sticky top-0 z-10 flex items-center gap-2 border-b border-line-default bg-raised px-2 py-1.5 sm:px-4">
            <Button size="sm" variant="ghost" aria-label="Back to decisions" onClick={back} className="-ml-1" leftIcon={<ChevronLeft className="h-4 w-4" aria-hidden="true" />}>
              Back
            </Button>
            <span className="ml-auto">{stepper}</span>
          </div>
        )}
        <article data-testid="decision-popup" data-decision-id={d.id} aria-label={`Decision ${position} of ${total}`}>
          {showResultHere ? (
            <div className="flex flex-col gap-4 p-5 sm:p-6">
              <h2 id={titleId} className="break-words text-title text-primary"><LinkedText text={b.question || 'Decision'} /></h2>
              <div
                role="status"
                aria-live="polite"
                data-testid="stack-result"
                data-outcome={result.outcome}
                className={cn(
                  'rounded-md px-3 py-2.5 text-body-sm text-primary',
                  result.outcome === 'card_done' || result.outcome === 'failed' || result.outcome === 'stale' || result.outcome === 'waiting_access' ? 'bg-sig-warn-tint' : 'bg-sig-ok-tint',
                )}
              >
                <p className="break-words"><LinkedText text={result.text} /></p>
              </div>
              {result.outcome === 'waiting_access' && (
                <DecisionAccessBlock view={access.view} optionKey={result.chosen} onChanged={() => void access.reload()} heading="Connect it now: the card resumes by itself" />
              )}
              <div className="flex flex-wrap items-center gap-2">
                {result.canReopen && result.chosen && (
                  <Button size="sm" variant="primary" loading={busy === 'reopen'} onClick={() => void decide(result.chosen as string, { reopen: true })}>
                    Reopen and apply
                  </Button>
                )}
                <Button size="sm" variant={result.canReopen ? 'ghost' : 'secondary'} onClick={() => void advance()} disabled={busy === 'reopen'}>
                  {result.canReopen ? 'Leave it closed' : total > 1 ? 'Next decision' : 'Done'}
                  <ArrowRight className="ml-1 h-3.5 w-3.5" aria-hidden="true" />
                </Button>
                {!result.canReopen && result.outcome !== 'waiting_access' && !error && <span className="text-caption text-tertiary">Moving on in a moment…</span>}
                {item.card && <CardThreadLink objectiveId={item.card.id} className="ml-auto" />}
              </div>
              {error && <p role="alert" className="text-body-sm text-sig-bad-text">{error}</p>}
            </div>
          ) : (
            <DecisionCard
              titleId={titleId}
              question={b.question ? <span data-testid="stack-question"><LinkedText text={b.question} /></span> : 'What is being decided was not stated.'}
              loop={loopName}
              from={who}
              meta={
                <>
                  <span className="text-caption text-tertiary" title={urgency.why}>· {urgency.label}</span>
                  <AskedAt iso={d.created_at} prefix="asked " className="ml-auto text-caption text-tertiary" />
                </>
              }
              needs={needs}
              options={view.options}
              recommended={recommendedKey}
              recommendedAction={recommended && b.recommended_why ? <span data-testid="stack-recommendation"><LinkedText text={b.recommended_why} /></span> : undefined}
              selected={selected}
              onSelect={setSelected}
              note={note}
              onNoteChange={setNote}
              noteRef={noteRef}
              onDecide={key => void decide(key)}
              onDismiss={close}
              busy={locked}
              renderText={t => <LinkedText text={t} />}
              stickyActions
              secondaryActions={
                <div className="-mt-2 flex flex-col gap-3">
                  <RememberToggle decision={d} value={remember} onChange={setRemember} />
                  {denyOpen && (
                    <div data-testid="stack-deny-confirm" className="flex flex-wrap items-center gap-2 rounded-md bg-inset px-3 py-2 text-body-sm text-primary">
                      <span className="min-w-0 flex-1">Tell {who} none of these? Your note above goes with it as the reason.</span>
                      <Button size="sm" variant="danger" loading={busy === DENY_CHOICE} disabled={locked && busy !== DENY_CHOICE} onClick={() => void decide(DENY_CHOICE)}>Deny</Button>
                      <Button size="sm" variant="ghost" onClick={() => setDenyOpen(false)}>Cancel</Button>
                    </div>
                  )}
                  <div data-testid="popup-more" className="flex flex-wrap items-center gap-x-4 gap-y-2 text-label">
                    <button type="button" className="text-secondary hover:text-primary disabled:text-disabled" disabled={locked} onClick={openDeny}>
                      None of these
                    </button>
                    <button
                      type="button"
                      className="text-secondary hover:text-primary disabled:text-disabled"
                      disabled={locked || !note.trim()}
                      title={note.trim() ? undefined : 'Write your answer in the box above first'}
                      onClick={() => void decide(OWN_ANSWER_CHOICE, { answer: note.trim() })}
                    >
                      Send my note as the answer
                    </button>
                    {!hasSecretNeeds && (
                      <button type="button" aria-expanded={askOpen} className="text-secondary hover:text-primary" onClick={() => { setAskOpen(o => !o); setTimeout(() => qaRef.current?.focus(), 0) }}>
                        Ask {who} a question
                      </button>
                    )}
                    {!topBar && <span className="ml-auto">{stepper}</span>}
                  </div>
                  {!hasSecretNeeds && askOpen && (
                    <section aria-label={`Ask ${who} about this decision`} data-testid="stack-qa" className="rounded-md border border-line-default p-3">
                      <DecisionQA key={d.id} ref={qaRef} decision={d} onChange={onDecisionChange} who={who} variant="inline" />
                    </section>
                  )}
                  {error && <p role="alert" className="text-body-sm text-sig-bad-text">{error}</p>}
                  <p className="hidden text-caption text-tertiary sm:block">
                    Press <Kbd>?</Kbd> for keyboard shortcuts.
                  </p>
                </div>
              }
            >
              <DecisionSecretSection decision={d} onDecisionChange={onDecisionChange} />
              {hasSecretNeeds && (
                <section aria-label={`Ask ${who} about this decision`} data-testid="stack-qa" className="rounded-md border border-line-default p-3">
                  <DecisionQA
                    key={d.id}
                    ref={qaRef}
                    decision={d}
                    onChange={onDecisionChange}
                    who={who}
                    variant="inline"
                    className="mt-0 border-t-0 pt-0"
                    placeholder={`Ask ${who} (e.g. "how do I get this?")…`}
                    emptyHint={`Not sure how to get this credential? Ask ${who} here — the answer lands right below without leaving this decision.`}
                  />
                </section>
              )}
              <DecisionAccessBlock view={access.view} optionKey={selected} onChanged={() => void access.reload()} />
              {(item.card || item.loop || (!hasSecretNeeds && d.thread.length > 0)) && (
                <section className="flex flex-col gap-1.5">
                  <SectionLabel>Where it came from</SectionLabel>
                  <div className="flex flex-wrap items-center gap-2 text-body-sm">
                    {item.loop && <LoopChip id={item.loop.id} title={item.loop.title} testId="stack-loop-chip" />}
                    {item.card && <CardThreadLink objectiveId={item.card.id} title={item.card.title} />}
                    {!hasSecretNeeds && !askOpen && d.thread.length > 0 && (
                      <button type="button" className="text-caption text-secondary hover:text-primary" onClick={() => setAskOpen(true)}>
                        {d.thread.length} question{d.thread.length === 1 ? '' : 's'} and answers
                      </button>
                    )}
                  </div>
                </section>
              )}
              <DecisionLinkList decision={d} />
            </DecisionCard>
          )}
        </article>
      </PopupFrame>
      <ShortcutsModal open={help} onClose={() => setHelp(false)} />
    </>
  )
}
