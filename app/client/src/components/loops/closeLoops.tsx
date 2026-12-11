import { useCallback, useState } from 'react'
import type { LoopCloseCard } from '@operationkit/shared'
import { LOOP_CLOSE_UNDO_WINDOW_MS } from '../../../../shared/loops'
import { api } from '../../lib/api'
import { actionErrorMessage } from '../../lib/format'
import { Button } from '../ui'
import { toast } from '../ui/Toaster'
import { notifyNeedsYouChanged } from '../decisions/DecisionQA'
import { notifyLoopsChanged } from './loops-api'

const humanError = (err: unknown) => actionErrorMessage(err, 'Something went wrong')

/* One-click Close for "Ready to close" loops (obj 902832, L-27 A7).

   Closing is a person's click in the browser. The server decides which linked
   review cards the close may mark done (never one with an unmerged pull
   request, a failed review, an open decision or a blocker) and answers with the
   cards it closed and the ones it left open. The toast offers Undo: the server
   puts the loop back in review and those cards back in review. */

/** How long the Undo toast stays up. The server accepts an undo for longer (LOOP_CLOSE_UNDO_WINDOW_MS). */
export const CLOSE_UNDO_TOAST_MS = Math.min(10_000, LOOP_CLOSE_UNDO_WINDOW_MS)

export interface CloseLoopResult {
  ok: true
  loop?: Record<string, unknown>
  closed_cards: number[]
  held_cards: LoopCloseCard[]
}

interface BulkCloseResult {
  results: Array<{ id: number; ok: boolean; error?: string; closed_cards?: number[]; held_cards?: LoopCloseCard[] }>
}

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`
}

/** "2 cards marked done · 1 card left open: #12 (its pull request is not merged)" */
export function closeResultLine(closed: number[], held: LoopCloseCard[]): string | undefined {
  const parts: string[] = []
  if (closed.length) parts.push(`${plural(closed.length, 'card', 'cards')} marked done`)
  if (held.length) {
    const names = held.slice(0, 3).map(h => `#${h.id}${h.reasons[0] ? ` (${h.reasons[0]})` : ''}`).join(', ')
    parts.push(`${plural(held.length, 'card', 'cards')} left open: ${names}${held.length > 3 ? ', …' : ''}`)
  }
  return parts.length ? parts.join(' · ') : undefined
}

function changed(): void {
  notifyNeedsYouChanged()
  notifyLoopsChanged()
}

/** POST /loops/:id/undo-close for each loop; reports once. */
export async function undoCloseLoops(ids: number[], after?: () => void): Promise<void> {
  const failed: string[] = []
  for (const id of ids) {
    try {
      await api.post(`/loops/${id}/undo-close`, {})
    } catch (err) {
      failed.push(humanError(err))
    }
  }
  changed()
  after?.()
  if (failed.length) toast.error('Could not undo the close', { description: failed[0] })
  else toast.success(ids.length === 1 ? 'Close undone. The loop is back in review.' : `Close undone for ${ids.length} loops`)
}

/** The "Closed" toast with its Undo button. */
export function closedToast(title: string, ids: number[], description: string | undefined, after?: () => void): void {
  toast.success(title, {
    description,
    duration: CLOSE_UNDO_TOAST_MS,
    action: { label: 'Undo', onAction: () => undoCloseLoops(ids, after) },
  })
}

/** Close one loop. `closeReviewCards` also marks its eligible review cards done. */
export async function closeLoop(
  loop: { id: number; ref: string },
  opts: { closeReviewCards: boolean; note?: string; after?: () => void; notify?: boolean },
): Promise<CloseLoopResult> {
  const r = await api.post<CloseLoopResult>(`/loops/${loop.id}/close`, { note: opts.note || undefined, close_review_cards: opts.closeReviewCards || undefined })
  // `notify: false` = the caller tells the badges itself (the loop page's modal).
  if (opts.notify !== false) {
    changed()
    opts.after?.()
  }
  closedToast(`Closed: ${loop.ref}`, [loop.id], closeResultLine(r.closed_cards ?? [], r.held_cards ?? []), opts.after)
  return r
}

/** Close several loops in one call; each is checked on its own by the server. */
export async function closeLoopsBulk(ids: number[], after?: () => void): Promise<void> {
  const r = await api.post<BulkCloseResult>('/loops/bulk-close', { ids, close_review_cards: true })
  const done = r.results.filter(x => x.ok)
  const failed = r.results.filter(x => !x.ok)
  changed()
  after?.()
  if (done.length) {
    closedToast(
      `Closed ${plural(done.length, 'loop', 'loops')}`,
      done.map(x => x.id),
      closeResultLine(done.flatMap(x => x.closed_cards ?? []), done.flatMap(x => x.held_cards ?? [])),
      after,
    )
  }
  if (failed.length) toast.error(`${plural(failed.length, 'loop', 'loops')} not closed`, { description: failed[0].error })
}

/** Selection + busy state for a list of closable loops. */
export function useLoopCloseSelection(after?: () => void) {
  const [selected, setSelected] = useState<Set<number>>(() => new Set())
  const [busy, setBusy] = useState<number | 'bulk' | null>(null)
  const toggle = useCallback((id: number) => {
    setSelected(prev => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }, [])
  const closeOne = useCallback(async (loop: { id: number; ref: string }) => {
    setBusy(loop.id)
    try {
      await closeLoop(loop, { closeReviewCards: true, after })
      setSelected(prev => { const next = new Set(prev); next.delete(loop.id); return next })
    } catch (err) {
      toast.error(`Could not close ${loop.ref}`, { description: humanError(err) })
    } finally {
      setBusy(null)
    }
  }, [after])
  const closeSelected = useCallback(async (visibleIds: number[]) => {
    const ids = visibleIds.filter(id => selected.has(id))
    if (!ids.length) return
    setBusy('bulk')
    try {
      await closeLoopsBulk(ids, after)
      setSelected(new Set())
    } catch (err) {
      toast.error('Could not close the selected loops', { description: humanError(err) })
    } finally {
      setBusy(null)
    }
  }, [after, selected])
  return { selected, busy, toggle, closeOne, closeSelected }
}

export type LoopCloseSelection = ReturnType<typeof useLoopCloseSelection>

/** A row's select box and Close button. Shown only for a loop the viewer may close. */
export function LoopCloseControls({ loop, sel }: { loop: { id: number; ref: string; title: string }; sel: LoopCloseSelection }) {
  return (
    <span className="inline-flex shrink-0 items-center gap-2" data-testid="loop-close-controls" data-loop-id={loop.id}>
      <input
        type="checkbox"
        className="h-4 w-4 accent-[color:var(--accent-solid)]"
        aria-label={`Select ${loop.ref} ${loop.title}`}
        checked={sel.selected.has(loop.id)}
        onChange={() => sel.toggle(loop.id)}
        data-testid="loop-close-select"
      />
      <Button size="sm" variant="secondary" loading={sel.busy === loop.id} disabled={sel.busy != null && sel.busy !== loop.id} onClick={() => void sel.closeOne(loop)} data-testid="loop-close-one">
        Close
      </Button>
    </span>
  )
}

/** "Close 3 selected", shown while at least one closable loop of the list is ticked. */
export function LoopBulkCloseBar({ ids, sel }: { ids: number[]; sel: LoopCloseSelection }) {
  const n = ids.filter(id => sel.selected.has(id)).length
  if (n === 0) return null
  return (
    <div className="flex flex-wrap items-center gap-3 border-b border-line-default bg-sidebar px-3 py-2 text-body-sm text-secondary" data-testid="loop-bulk-close">
      <span>{plural(n, 'loop', 'loops')} selected. Their review cards that are safe to close are marked done too.</span>
      <Button size="sm" variant="primary" loading={sel.busy === 'bulk'} disabled={sel.busy != null && sel.busy !== 'bulk'} onClick={() => void sel.closeSelected(ids)} data-testid="loop-bulk-close-button">
        Close {n} selected
      </Button>
    </div>
  )
}
