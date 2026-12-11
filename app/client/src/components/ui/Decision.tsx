import { useId, type ReactNode, type Ref } from 'react'
import { Minus, Plus } from 'lucide-react'
import { cn } from './cn'
import { Button } from './Button'
import { StatusChip } from './StatusChip'
import { Modal } from './Modal'

/* ─────────────────────────────────────────────────────────
   Decisions (obj 902310). Operator, comment 1: decisions are NOT in chat. Each
   lives on its loop in Needs you as a DecisionItem row (Figma 32:127) and
   opens the DecisionCard pop-up (32:111): what it needs from you, the
   options with pros and cons, the recommended action, a place to answer,
   and Not now / Choose the other option / Approve recommended.

   Presentation only: the parent owns the note, the selection and what a
   choice does (the decide route). DecisionDialog is the card in a Modal.
   ───────────────────────────────────────────────────────── */

export interface DecisionOption {
  key: string
  label: string
  pros?: string[]
  cons?: string[]
  /** What happens right after it is chosen (shown as "Then: …"). */
  next?: string
}

/** A small section label inside a decision or drawer ("WHAT IT NEEDS FROM YOU"). */
export function SectionLabel({ children, className, id }: { children: ReactNode; className?: string; id?: string }) {
  return (
    <h3 id={id} className={cn('text-caption font-medium uppercase tracking-eyebrow text-secondary', className)}>
      {children}
    </h3>
  )
}

/** The option the "other" button picks: the selected one when it is not the
 *  recommendation, else the first option that is not recommended. */
export function otherOptionKey(options: DecisionOption[], recommended: string | undefined, selected?: string): string | undefined {
  if (selected && selected !== recommended) return selected
  return options.find((o) => o.key !== recommended)?.key
}

export function DecisionCard({
  question,
  loop,
  from,
  needs,
  options,
  recommended,
  recommendedAction,
  selected,
  onSelect,
  note,
  onNoteChange,
  onDecide,
  onDismiss,
  busy,
  titleId,
  className,
  meta,
  children,
  secondaryActions,
  noteRef,
  renderText = (t) => t,
  stickyActions = false,
}: {
  question: ReactNode
  /** The loop it is attached to ("Pricing page refresh"). */
  loop?: string
  /** The bot that asked. */
  from?: string
  /** What it needs from you. */
  needs: ReactNode
  options: DecisionOption[]
  recommended?: string
  /** The recommended action, in words. */
  recommendedAction?: ReactNode
  selected?: string
  onSelect?: (key: string) => void
  note: string
  onNoteChange: (next: string) => void
  /** The person chose `key` (with the note). */
  onDecide: (key: string, note: string) => void
  /** Not now: close without answering. */
  onDismiss?: () => void
  /** A choice is being sent: buttons wait. */
  busy?: boolean
  /** Id for the question heading (aria-labelledby of the dialog). */
  titleId?: string
  className?: string
  /** Extra things on the chip row (urgency, "2 of 5", when it was asked). */
  meta?: ReactNode
  /** Extra sections between the recommended action and the note (links, questions). */
  children?: ReactNode
  /** A quiet row under the buttons (other ways to answer). */
  secondaryActions?: ReactNode
  /** The note box, so a shortcut can focus it. */
  noteRef?: Ref<HTMLTextAreaElement>
  /** Renders option text (e.g. turns links into anchors). */
  renderText?: (text: string) => ReactNode
  /** Pin the buttons to the bottom of a scrolling pop-up, so a long briefing never hides them. */
  stickyActions?: boolean
}) {
  const auto = useId()
  const qid = titleId ?? `dq${auto.replace(/:/g, '')}`
  const groupName = `opts${auto.replace(/:/g, '')}`
  const other = otherOptionKey(options, recommended, selected)
  const origin = [loop && `Loop: ${loop}`, from && `from ${from}`].filter(Boolean).join(' · ')
  return (
    <div data-testid="decision-card" className={cn('flex flex-col gap-5 p-5 sm:p-6', className)}>
      <div className="flex flex-col gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <StatusChip tone="needs" />
          {origin && <span className="text-caption text-secondary">{origin}</span>}
          {meta}
        </div>
        <h2 id={qid} className="break-words text-title text-primary">{question}</h2>
      </div>

      <section className="flex flex-col gap-1.5">
        <SectionLabel>What it needs from you</SectionLabel>
        <div className="text-body text-primary">{needs}</div>
      </section>

      {options.length > 0 && (
        <section className="flex flex-col gap-2" role="radiogroup" aria-label="Your options">
          <SectionLabel>Your options</SectionLabel>
          {options.map((o) => {
            const isSel = selected === o.key
            const isRec = recommended === o.key
            return (
              <label
                key={o.key}
                className={cn(
                  'flex cursor-pointer gap-3 rounded-lg border p-3 transition-colors duration-fast',
                  isSel ? 'border-accent-solid bg-accent-tint' : 'border-line-default bg-raised hover:border-line-strong hover:bg-hover',
                )}
              >
                <input
                  type="radio"
                  name={groupName}
                  value={o.key}
                  checked={isSel}
                  onChange={() => onSelect?.(o.key)}
                  className="mt-1 h-4 w-4 shrink-0 accent-[color:var(--accent-solid)]"
                />
                <span className="flex min-w-0 flex-1 flex-col gap-1.5">
                  <span className="flex flex-wrap items-center gap-2">
                    <span className="text-body-strong text-primary">{o.label}</span>
                    {isRec && <StatusChip tone="working" dot={false}>Recommended</StatusChip>}
                  </span>
                  {(o.pros ?? []).map((p, i) => (
                    <span key={`p${i}`} className="flex gap-1.5 text-body-sm text-secondary">
                      <Plus aria-label="Pro" className="mt-0.5 h-3.5 w-3.5 shrink-0 text-sig-ok-text" />
                      <span className="min-w-0 break-words">{renderText(p)}</span>
                    </span>
                  ))}
                  {(o.cons ?? []).map((c, i) => (
                    <span key={`c${i}`} className="flex gap-1.5 text-body-sm text-secondary">
                      <Minus aria-label="Con" className="mt-0.5 h-3.5 w-3.5 shrink-0 text-sig-bad-text" />
                      <span className="min-w-0 break-words">{renderText(c)}</span>
                    </span>
                  ))}
                  {o.next && <span className="text-caption text-tertiary">Then: {renderText(o.next)}</span>}
                </span>
              </label>
            )
          })}
        </section>
      )}

      {recommendedAction && (
        <section className="flex flex-col gap-1.5">
          <SectionLabel>Recommended action</SectionLabel>
          <div className="rounded-md bg-inset px-3 py-2 text-body-sm text-primary">{recommendedAction}</div>
        </section>
      )}

      {children}

      <section className="flex flex-col gap-1.5">
        <label htmlFor={`${qid}-note`}>
          <SectionLabel>Anything the bot should know? (optional)</SectionLabel>
        </label>
        <textarea
          id={`${qid}-note`}
          ref={noteRef}
          rows={3}
          value={note}
          onChange={(e) => onNoteChange(e.target.value)}
          placeholder="Add a note or the info it needs…"
          className={cn(
            'w-full resize-y rounded-md border border-line-strong bg-field px-3 py-2 text-lg text-primary outline-none placeholder:text-tertiary sm:text-body-sm',
            'focus-visible:border-accent-focus focus-visible:ring-2 focus-visible:ring-accent-focus/25',
          )}
        />
      </section>

      <div
        data-testid="decision-actions"
        className={cn(
          'flex flex-col-reverse gap-2 border-t border-line-default pt-4 sm:flex-row sm:items-center sm:justify-end',
          stickyActions && 'sticky bottom-0 z-10 -mx-5 bg-raised px-5 pb-3 sm:-mx-6 sm:px-6',
        )}
      >
        {onDismiss && (
          <Button variant="ghost" size="sm" onClick={onDismiss} disabled={busy} className="sm:mr-auto">
            Not now
          </Button>
        )}
        {other && (
          <Button variant="secondary" size="sm" onClick={() => onDecide(other, note)} disabled={busy}>
            Choose the other option
          </Button>
        )}
        {recommended && (
          <Button variant="primary" size="sm" onClick={() => onDecide(recommended, note)} loading={busy}>
            Approve recommended
          </Button>
        )}
      </div>
      {secondaryActions}
    </div>
  )
}

/** The decision pop-up: DecisionCard in the shared Modal (sheet on a phone). */
export function DecisionDialog({
  open,
  onClose,
  ...card
}: Omit<Parameters<typeof DecisionCard>[0], 'onDismiss' | 'titleId'> & { open: boolean; onClose: () => void }) {
  const titleId = `decision-${useId().replace(/:/g, '')}`
  return (
    <Modal open={open} onClose={onClose} labelledBy={titleId} size="lg">
      <DecisionCard {...card} titleId={titleId} onDismiss={onClose} />
    </Modal>
  )
}

/** One decision row on Needs you: question, one-line summary, who/where/when,
 *  the orange chip and Review (which opens the DecisionCard). */
export function DecisionItem({
  question,
  summary,
  meta,
  when,
  onReview,
  selected = false,
  className,
}: {
  question: string
  summary?: string
  /** "Example CTO · loop: Pricing page refresh · 12 min ago" (parts joined with ·). */
  meta?: string | string[]
  /** When it was asked, kept at the end of the meta line and never truncated:
   *  the meta text before it truncates instead (obj 902545). */
  when?: ReactNode
  onReview: () => void
  /** The one showing in the pane beside the list (foldable two-pane, obj 902317). */
  selected?: boolean
  className?: string
}) {
  const metaText = Array.isArray(meta) ? meta.filter(Boolean).join(' · ') : meta
  return (
    <div
      data-testid="decision-item"
      aria-current={selected ? 'true' : undefined}
      className={cn(
        'group flex items-start gap-3 border-b border-line-default px-1 py-3 transition-colors duration-fast last:border-b-0 hover:bg-hover sm:px-3',
        selected && 'bg-hover',
        className,
      )}
    >
      <div className="min-w-0 flex-1">
        <p className="truncate text-body-strong text-primary">{question}</p>
        {summary && <p className="truncate text-body-sm text-secondary">{summary}</p>}
        {(metaText || when) && (
          <p data-testid="decision-item-meta" className="mt-0.5 flex min-w-0 items-baseline text-caption text-tertiary">
            {metaText && <span className="min-w-0 truncate">{metaText}</span>}
            {metaText && when && <span aria-hidden="true" className="shrink-0 whitespace-pre"> · </span>}
            {when && <span className="shrink-0">{when}</span>}
          </p>
        )}
      </div>
      <div className="flex shrink-0 items-center gap-2">
        {/* Phone too (Figma 38:2): the orange chip is how Needs you reads at a glance. */}
        <StatusChip tone="needs" />
        <Button variant="secondary" size="sm" onClick={onReview} aria-label={`Review: ${question}`}>
          Review
        </Button>
      </div>
    </div>
  )
}
