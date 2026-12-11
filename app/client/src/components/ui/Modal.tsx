import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { Dialog, DialogBackdrop, DialogContent } from '@ui-sdk/react/dialog'
import { cn } from './cn'
import { FOLD_TWO_PANE_QUERY } from '../../lib/foldLayout.queries'

/* ─────────────────────────────────────────────────────────
   Modal — the ONE overlay wrapper for the platform, on the UI SDK dialog
   behavior (obj 900819). The SDK puts the panel in the browser's top layer,
   makes the page behind it inert (screen readers and Tab can no longer reach
   it), traps focus, closes on Escape and outside press, and returns focus
   to where it was. Motion keeps the shipped vocabulary: `center` pops in
   (`cc-pop-in`), `sheet` slides up on a phone (`cc-sheet-in`) and in from
   the right on desktop (`cc-drawer-in`), all reduced-motion guarded.

   Presentation only — colours and spacing come from tokens; confirm
   semantics live in ConfirmDialog.
   ───────────────────────────────────────────────────────── */

type Variant = 'center' | 'sheet'
/* Shared overlay widths (polish F4, #900805). Every centered overlay picks one
   of these instead of its own max-w: sm = small forms, md = default dialogs,
   lg = the card editor, the card search and the command palette. */
export type ModalSize = 'sm' | 'md' | 'lg'
export const MODAL_WIDTH: Record<ModalSize, string> = {
  sm: 'max-w-md',
  md: 'max-w-lg',
  lg: 'max-w-xl',
}
/* `top` pins a launcher (palette, search) near the top so its height can grow
   with results without the panel jumping around the vertical centre. */
const TOP_PLACEMENT = 'top-[max(12dvh,calc(1rem+env(safe-area-inset-top)))] bottom-auto mt-0'

/* obj 902678: a foldable opened flat has its fold down the middle of the window,
   which is exactly where a centred dialog sits. When the window is that shape
   (FOLD_TWO_PANE_QUERY: by size, or two reported viewport segments), a small or
   default dialog is centred in the RIGHT half instead, with a gutter between it
   and the fold; a default one (512px) gives up a little width to fit. The large
   size and any wider custom panel stay centred, and so does everything when a
   half would be narrower than FOLD_MIN_HALF_PX. */
export const FOLD_GUTTER_PX = 16
/** Widest panel that moves beside the fold: the default dialog, with a little slack. */
export const FOLD_MAX_PANEL_PX = 520
/** A half narrower than this is too tight for a dialog. */
export const FOLD_MIN_HALF_PX = 400

/** Room for a panel in one half of the window, clear of the fold and the edge. */
export function foldHalfWidth(windowWidth: number): number {
  return Math.floor(windowWidth / 2 - FOLD_GUTTER_PX * 1.5)
}

/** Pure rule: does a panel this wide go beside the fold of a window this wide? */
export function fitsBesideFold(panelWidth: number, windowWidth: number): boolean {
  return panelWidth > 0 && panelWidth <= FOLD_MAX_PANEL_PX && foldHalfWidth(windowWidth) >= FOLD_MIN_HALF_PX
}

const FOCUSABLE =
  'a[href],button:not([disabled]),textarea:not([disabled]),input:not([disabled]),select:not([disabled]),[tabindex]:not([tabindex="-1"])'

export function Modal({
  open,
  onClose,
  children,
  variant = 'center',
  labelledBy,
  describedBy,
  className,
  panelClassName,
  closeOnBackdrop = true,
  size = 'md',
  placement = 'center',
}: {
  open: boolean
  onClose: () => void
  children: ReactNode
  variant?: Variant
  labelledBy?: string
  describedBy?: string
  /** Extra classes on the backdrop. */
  className?: string
  /** Extra classes on the panel (sizing, etc.). */
  panelClassName?: string
  closeOnBackdrop?: boolean
  /** Width of a `center` panel, from the shared scale. */
  size?: ModalSize
  /** `top` = a launcher anchored near the top of the viewport. */
  placement?: 'center' | 'top'
}) {
  // Parents pass inline closures, so onClose changes identity on every render
  // (the board re-renders every ~3s for live sessions). Read it through a ref
  // so nothing re-subscribes or moves focus on those renders (obj 700071).
  const onCloseRef = useRef(onClose)
  useEffect(() => {
    onCloseRef.current = onClose
  })

  // Most callers unmount the Modal to close it rather than flipping `open`.
  // The SDK returns focus on a close it sees; an unmount it never sees, so put
  // focus back on the element that had it before the dialog opened.
  const contentRef = useRef<HTMLDivElement | null>(null)
  const restoreRef = useRef<HTMLElement | null>(null)
  if (open && restoreRef.current === null && typeof document !== 'undefined') {
    const active = document.activeElement
    restoreRef.current = active instanceof HTMLElement && active !== document.body ? active : null
  }
  if (!open) restoreRef.current = null
  useEffect(() => {
    return () => {
      const back = restoreRef.current
      if (!back) return
      queueMicrotask(() => {
        const now = document.activeElement
        if ((!now || now === document.body) && back.isConnected) back.focus()
      })
    }
  }, [])

  const isSheet = variant === 'sheet'

  const [besideFold, setBesideFold] = useState(false)
  useLayoutEffect(() => {
    // Read straight from matchMedia (absent in jsdom and very old browsers: stay centred).
    const mq = open && !isSheet && typeof window.matchMedia === 'function' ? window.matchMedia(FOLD_TWO_PANE_QUERY) : null
    if (!mq) { setBesideFold(false); return }
    let frame = 0
    let observer: ResizeObserver | null = null
    const check = () => {
      const panel = contentRef.current
      setBesideFold(!!panel && mq.matches && fitsBesideFold(panel.offsetWidth, window.innerWidth))
    }
    const start = () => {
      const panel = contentRef.current
      if (!panel) { frame = requestAnimationFrame(start); return }
      check()
      if (typeof ResizeObserver === 'function') { observer = new ResizeObserver(check); observer.observe(panel) }
    }
    start()
    window.addEventListener('resize', check)
    mq.addEventListener?.('change', check)
    return () => {
      cancelAnimationFrame(frame)
      observer?.disconnect()
      window.removeEventListener('resize', check)
      mq.removeEventListener?.('change', check)
    }
  }, [open, isSheet])

  return createPortal(
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) onCloseRef.current()
      }}
      closeOnOutsidePress={closeOnBackdrop}
    >
      <DialogBackdrop className={cn('cc-backdrop-in fixed inset-0 z-50 bg-[var(--scrim)]', className)} />
      <DialogContent
        ref={contentRef}
        aria-labelledby={labelledBy}
        aria-describedby={describedBy}
        data-fold-side={besideFold ? 'right' : undefined}
        // `inset-0 m-auto` centres the panel in its inset box; starting that box
        // just right of the middle centres it in the right half, clear of the fold
        // and any right safe-area inset (obj 902749).
        style={besideFold ? {
          left: `calc(50% + ${FOLD_GUTTER_PX / 2}px)`,
          right: `calc(${FOLD_GUTTER_PX / 2}px + env(safe-area-inset-right, 0px))`,
          maxWidth: `calc(50% - ${FOLD_GUTTER_PX * 1.5}px - env(safe-area-inset-right, 0px))`,
        } : undefined}
        initialFocus={() => {
          const panel = contentRef.current
          if (!panel) return null
          return panel.querySelector<HTMLElement>('[data-autofocus]') ?? panel.querySelector<HTMLElement>(FOCUSABLE) ?? panel
        }}
        className={cn(
          // Calm (obj 902310): raised panel, line-default hairline, modal /
          // drawer elevation; the drawer sits flush on the right edge.
          // obj 902749: respect safe-area insets on sheets, drawers and centered
          // dialogs so close/action buttons never sit under curved corners or notches.
          'fixed z-50 m-0 overflow-y-auto border border-line-default bg-raised p-0 text-primary outline-none',
          isSheet
            ? 'cc-sheet-in sm:cc-drawer-in shadow-drawer inset-x-0 bottom-0 top-auto max-h-[calc(100dvh-2rem-env(safe-area-inset-top))] w-full max-w-none rounded-t-xl pb-[env(safe-area-inset-bottom)] pl-[env(safe-area-inset-left)] pr-[env(safe-area-inset-right)] sm:inset-y-0 sm:left-auto sm:right-0 sm:h-full sm:max-h-none sm:w-[min(440px,100vw)] sm:rounded-none sm:border-y-0 sm:border-r-0 sm:pl-0 sm:pt-[env(safe-area-inset-top)]'
            : cn(
                'cc-pop-in shadow-modal top-[env(safe-area-inset-top)] bottom-[env(safe-area-inset-bottom)] left-[env(safe-area-inset-left)] right-[env(safe-area-inset-right)] m-auto h-fit max-h-[calc(100dvh-2rem-env(safe-area-inset-top)-env(safe-area-inset-bottom))] w-[calc(100%-2rem-env(safe-area-inset-left)-env(safe-area-inset-right))] rounded-xl',
                MODAL_WIDTH[size],
                placement === 'top' && TOP_PLACEMENT,
              ),
          panelClassName,
        )}
      >
        {children}
      </DialogContent>
    </Dialog>,
    document.body,
  )
}
