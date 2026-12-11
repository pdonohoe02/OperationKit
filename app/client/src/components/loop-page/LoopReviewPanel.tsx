import { useState, type ReactNode } from 'react'
import { Link } from 'react-router-dom'
import { CheckCircle2, GitPullRequest, TriangleAlert } from 'lucide-react'
import { Button, FOCUS_RING, cn } from '../ui'
import { originalGoal, outcomeLacksEvidence, reviewPrs, reviewWarnings, type LoopDetail } from './loopView'

/* Loop review, "Goal vs done" (Calm redesign 5/9, obj 902313; Figma 36:3910,
   dark 70:3139, mobile 38:651; first built in obj 902223, design §9.4).

     GOAL · WHAT YOU ASKED FOR        DONE · WHAT <OWNER> REPORTS
     the goal (and the original one     the completion summary
     if it changed), the request        [PR 998 merged] [Card #902197] …
                                        each outcome with its evidence
                                        linked cards (final summary one tap away)
     warnings
     ─────────────────────────────────────────────── (page footer)
     Closing moves the loop to Done. Its cards stay on the board.
                                  [Send back with a note] [Close loop]

   The footer is <LoopReviewActions>, placed by the page at the bottom. The
   buttons show only to a person who may close (`viewer.can_close`); the server
   re-checks every click. */

const PR_STATE_TEXT: Record<string, { text: string; chip: string }> = {
  merged: { text: 'merged', chip: 'bg-sig-ok-tint text-sig-ok-text' },
  open: { text: 'open, not merged', chip: 'bg-sig-warn-tint text-sig-warn-text' },
  closed: { text: 'closed, not merged', chip: 'bg-sig-bad-tint text-sig-bad-text' },
  unknown: { text: 'merged state not known', chip: 'bg-inset text-secondary' },
}

const CHIP = 'inline-flex h-6 max-w-full items-center gap-1 rounded-sm px-2 text-caption font-medium'

/** The small-caps label (SectionLabel's look) as a literal heading, so the app map reads its words. */
const LABEL = 'text-caption font-medium uppercase tracking-eyebrow text-secondary'

function Column({ testId, children }: { testId: string; children: ReactNode }) {
  return (
    <div data-testid={testId} className="flex min-w-0 flex-col gap-3 rounded-xl border border-line-default bg-raised p-4 sm:p-5">
      {children}
    </div>
  )
}

export function LoopReviewPanel({ detail, ownerName, stacked = false }: {
  detail: LoopDetail
  ownerName: string
  /** One column (the Feed's foldable pane, obj 902317): goal above done instead of beside it. */
  stacked?: boolean
}) {
  const warnings = reviewWarnings(detail)
  const prs = reviewPrs(detail)
  const original = originalGoal(detail)
  const changed = original !== detail.goal
  const done = detail.cards.filter(c => c.status === 'done')
  const cancelled = detail.cards.filter(c => c.status === 'cancelled')
  const finished = [...done, ...cancelled]
  const [openCard, setOpenCard] = useState<number | null>(null)
  const canClose = !!detail.viewer?.can_close

  return (
    <section aria-labelledby="loop-review-title" data-testid="loop-review" className="mb-8 flex flex-col gap-4">
      <h2 id="loop-review-title" className="sr-only">The goal next to what was done</h2>
      {detail.sent_back_count > 0 && (
        <p className="text-caption text-secondary">Sent back {detail.sent_back_count} time{detail.sent_back_count === 1 ? '' : 's'} before.</p>
      )}

      <div className={cn('grid gap-4', !stacked && 'md:grid-cols-2')}>
        {/* Left: the goal */}
        <Column testId="loop-review-goal">
          <h3 className={LABEL}>Goal · what you asked for</h3>
          <p className="whitespace-pre-wrap break-words text-body text-primary">{detail.goal}</p>
          {changed && (
            <div className="rounded-md bg-sig-warn-tint px-3 py-2" data-testid="loop-review-original-goal">
              <h3 className={cn(LABEL, 'text-sig-warn-text')}>Original goal</h3>
              <p className="mt-1 whitespace-pre-wrap break-words text-body-sm text-primary">{original}</p>
            </div>
          )}
          {detail.context && <p className="whitespace-pre-wrap break-words text-body-sm text-secondary">{detail.context}</p>}
          {detail.origin_excerpt && (
            <div className="flex flex-col gap-1">
              <h3 className={LABEL}>The original request</h3>
              <blockquote className="whitespace-pre-wrap break-words border-l-2 border-line-strong pl-3 text-body-sm text-secondary">{detail.origin_excerpt}</blockquote>
            </div>
          )}
        </Column>

        {/* Right: what was done */}
        <Column testId="loop-review-done">
          <h3 className={LABEL}>Done · what {ownerName} reports</h3>
          {detail.completion_summary
            ? <p className="whitespace-pre-wrap break-words text-body text-primary">{detail.completion_summary}</p>
            : <p className="text-body-sm text-tertiary">No summary given.</p>}

          {/* Evidence chips: every PR with its merged state as GitHub reported it, then the finished cards. */}
          {(prs.length > 0 || finished.length > 0) && (
            <ul className="flex flex-wrap gap-2" aria-label="Evidence" data-testid="loop-review-prs">
              {prs.map(p => {
                const st = PR_STATE_TEXT[p.state]
                return (
                  <li key={p.url} data-testid="loop-review-pr" data-pr-state={p.state} className="min-w-0">
                    <a href={p.url} target="_blank" rel="noopener noreferrer" className={cn(CHIP, st.chip, 'hover:underline', FOCUS_RING)} title={p.url}>
                      <GitPullRequest className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                      <span className="truncate">{p.label} {st.text}</span>
                    </a>
                  </li>
                )
              })}
              {finished.map(c => (
                <li key={c.id} className="min-w-0">
                  <Link to={`/o/${c.id}`} className={cn(CHIP, 'bg-inset text-secondary hover:text-primary', FOCUS_RING)}>Card #{c.id}</Link>
                </li>
              ))}
            </ul>
          )}
          {prs.length === 0 && <p className="text-caption text-tertiary">No pull requests.</p>}

          {(detail.completion_outcomes ?? []).length > 0 && (
            <ul className="flex flex-col gap-2" data-testid="loop-review-outcomes">
              {(detail.completion_outcomes ?? []).map((o, i) => {
                const bare = outcomeLacksEvidence(o)
                return (
                  <li key={i} className={cn('rounded-md px-3 py-2', bare ? 'bg-sig-warn-tint' : 'bg-inset')} data-testid="loop-review-outcome">
                    <div className="flex items-start gap-1.5 text-body-sm text-primary">
                      {bare
                        ? <TriangleAlert className="mt-0.5 h-3.5 w-3.5 shrink-0 text-sig-warn-text" aria-hidden="true" />
                        : <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-sig-ok-text" aria-hidden="true" />}
                      <span className="break-words font-medium">{o.criterion}</span>
                    </div>
                    <p className="mt-0.5 whitespace-pre-wrap break-words pl-5 text-caption text-secondary">{o.evidence || 'No evidence given.'}</p>
                    {(o.card_ids?.length || o.pr_urls?.length) ? (
                      <div className="mt-1 flex flex-wrap gap-x-2 pl-5 text-caption">
                        {(o.card_ids ?? []).map(id => <Link key={id} to={`/o/${id}`} className="text-accent-text hover:underline">#{id}</Link>)}
                        {(o.pr_urls ?? []).map(u => (
                          <a key={u} href={u} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-0.5 text-accent-text hover:underline">
                            <GitPullRequest className="h-3 w-3" aria-hidden="true" />{u.replace(/^https?:\/\/github\.com\//, '')}
                          </a>
                        ))}
                      </div>
                    ) : null}
                  </li>
                )
              })}
            </ul>
          )}

          <div className="flex flex-col gap-1">
            <h3 className={LABEL}>Linked cards</h3>
            <p className="text-body-sm text-primary" data-testid="loop-review-card-counts">
              {done.length} done · {cancelled.length} cancelled{detail.hidden_cards > 0 ? ` · ${detail.hidden_cards} you cannot open` : ''}
            </p>
            {finished.length > 0 && (
              <ul className="flex flex-col gap-1">
                {finished.map(c => (
                  <li key={c.id} className="text-body-sm">
                    <button
                      type="button"
                      aria-expanded={openCard === c.id}
                      onClick={() => setOpenCard(openCard === c.id ? null : c.id)}
                      className={cn('rounded-sm text-left text-secondary hover:text-primary', FOCUS_RING)}
                      data-testid="loop-review-card"
                    >
                      <span className="tabular-nums">#{c.id}</span> {c.title}{' '}
                      <span className={c.status === 'cancelled' ? 'text-sig-bad-text' : 'text-sig-ok-text'}>({c.status === 'cancelled' ? 'cancelled' : 'done'})</span>
                    </button>
                    {openCard === c.id && (
                      <div className="mt-1 rounded-md bg-inset px-3 py-2">
                        <p className="whitespace-pre-wrap break-words text-body-sm text-primary">{c.final_summary || 'No final summary on this card.'}</p>
                        <Link to={`/o/${c.id}`} className="mt-1 inline-block text-caption text-accent-text hover:underline">Open card #{c.id}</Link>
                      </div>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </div>
        </Column>
      </div>

      {warnings.length > 0 && (
        <ul className="flex flex-col gap-1 rounded-md bg-sig-warn-tint px-3 py-2" data-testid="loop-review-warnings" role="note">
          {warnings.map(w => (
            <li key={w.key} className="flex gap-1.5 text-body-sm text-primary" data-warning={w.key}>
              <TriangleAlert className="mt-0.5 h-3.5 w-3.5 shrink-0 text-sig-warn-text" aria-hidden="true" />{w.text}
            </li>
          ))}
        </ul>
      )}

      {!canClose && (
        <p className="text-caption text-secondary" data-testid="loop-review-no-close">
          Only an admin of this workspace or the person who asked can close or send back this loop, signed in to the app in the browser.
        </p>
      )}
    </section>
  )
}

/**
 * The review footer (Figma 36:3910 bottom bar): one plain sentence, then
 * "Send back with a note" and the accent "Close loop". Sticks to the bottom of
 * the page while the loop waits for review. Render it only for a person who may close.
 */
export function LoopReviewActions({ onClose, onSendBack }: { onClose: () => void; onSendBack: () => void }) {
  return (
    <div
      data-testid="loop-review-actions"
      className="sticky bottom-[calc(3.5rem+env(safe-area-inset-bottom))] z-10 -mx-4 mt-6 flex flex-col gap-3 border-t border-line-default bg-canvas px-4 py-3 sm:bottom-0 sm:-mx-6 sm:flex-row sm:items-center sm:px-6 sm:pb-[calc(0.75rem+env(safe-area-inset-bottom))]"
    >
      <p className="hidden min-w-0 flex-1 text-body-sm text-secondary sm:block">Closing moves the loop to Done. Its cards stay on the board.</p>
      <div className="flex gap-2 [&>*]:flex-1 sm:[&>*]:flex-none">
        <Button variant="secondary" onClick={onSendBack} data-testid="loop-review-send-back">Send back with a note</Button>
        <Button variant="primary" onClick={onClose} data-testid="loop-review-close">Close loop</Button>
      </div>
    </div>
  )
}
