import { useCallback, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import {
  AlertDialog,
  AlertDialogBackdrop,
  AlertDialogClose,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogTitle,
} from '@ui-sdk/react/alert-dialog'
import { Button } from './Button'

/* ─────────────────────────────────────────────────────────
   ConfirmDialog + useConfirm — the in-app, themed replacement for
   native window.confirm() (audit OK-28). The native OS dialog blocks
   the thread and looks nothing like Mission Control; this renders the
   same question on the UI SDK alert dialog (role=alertdialog, focus trap,
   Escape = Cancel, focus returns to the trigger).

   Drop-in usage (turns the imperative `if (confirm(...))` into await):

     const { confirm, confirmDialog } = useConfirm()
     ...
     if (await confirm({ title: 'Delete objective?', message: '…', danger: true }))
       doDelete()
     ...
     return (<>{ ...page... }{confirmDialog}</>)
   ───────────────────────────────────────────────────────── */

export interface ConfirmOptions {
  title: string
  message?: ReactNode
  confirmLabel?: string
  cancelLabel?: string
  danger?: boolean
}

interface State extends ConfirmOptions {
  open: boolean
}

export function useConfirm() {
  const [state, setState] = useState<State>({ open: false, title: '' })
  const resolver = useRef<((v: boolean) => void) | null>(null)

  const confirm = useCallback((opts: ConfirmOptions) => {
    setState({ ...opts, open: true })
    return new Promise<boolean>((resolve) => {
      resolver.current = resolve
    })
  }, [])

  const settle = useCallback((v: boolean) => {
    resolver.current?.(v)
    resolver.current = null
    setState((s) => ({ ...s, open: false }))
  }, [])

  const confirmDialog = (
    <ConfirmDialog
      {...state}
      onConfirm={() => settle(true)}
      onCancel={() => settle(false)}
    />
  )

  return { confirm, confirmDialog }
}

/** The confirm modal's look without the dialog (Figma 32:1509): title,
 *  message, Cancel (secondary) and the confirm (primary, or the solid
 *  destructive button when `danger`). The components preview draws this;
 *  ConfirmDialog below renders the same layout inside the alert dialog. */
export function ConfirmPanel({
  title,
  message,
  confirmLabel = 'Confirm',
  cancelLabel = 'Cancel',
  danger,
  onConfirm,
  onCancel,
}: ConfirmOptions & { onConfirm?: () => void; onCancel?: () => void }) {
  return (
    <div className={CONFIRM_PANEL}>
      <h2 className={CONFIRM_TITLE}>{title}</h2>
      {message && <div className={CONFIRM_MESSAGE}>{message}</div>}
      <div className={CONFIRM_ACTIONS}>
        <Button variant="secondary" size="sm" onClick={onCancel}>{cancelLabel}</Button>
        <Button variant={danger ? 'destructive' : 'primary'} size="sm" onClick={onConfirm}>{confirmLabel}</Button>
      </div>
    </div>
  )
}

const CONFIRM_PANEL = 'w-full max-w-sm rounded-xl border border-line-default bg-raised p-5 text-primary shadow-modal'
const CONFIRM_TITLE = 'text-heading text-primary'
const CONFIRM_MESSAGE = 'mt-2 text-body-sm text-secondary'
const CONFIRM_ACTIONS = 'mt-5 flex justify-end gap-2'

export function ConfirmDialog({
  open,
  title,
  message,
  confirmLabel = 'Confirm',
  cancelLabel = 'Cancel',
  danger,
  onConfirm,
  onCancel,
}: State & { onConfirm: () => void; onCancel: () => void }) {
  // Alert dialog (obj 900819): role=alertdialog, always modal, focus starts on
  // Cancel, an outside press never answers it; Escape counts as Cancel.
  return createPortal(
    <AlertDialog
      open={open}
      onOpenChange={(next, details) => {
        if (next) return
        if (details.returnValue === 'confirm') onConfirm()
        else onCancel()
      }}
    >
      <AlertDialogBackdrop className="cc-backdrop-in fixed inset-0 z-50 bg-scrim" />
      <AlertDialogContent className={`cc-pop-in fixed top-[env(safe-area-inset-top)] bottom-[env(safe-area-inset-bottom)] left-[env(safe-area-inset-left)] right-[env(safe-area-inset-right)] z-50 m-auto h-fit max-h-[calc(100dvh-2rem-env(safe-area-inset-top)-env(safe-area-inset-bottom))] w-[calc(100%-2rem-env(safe-area-inset-left)-env(safe-area-inset-right))] overflow-y-auto outline-none ${CONFIRM_PANEL}`}>
        <AlertDialogTitle className={CONFIRM_TITLE}>{title}</AlertDialogTitle>
        {message && <AlertDialogDescription className={CONFIRM_MESSAGE}>{message}</AlertDialogDescription>}
        <div className={CONFIRM_ACTIONS}>
          <AlertDialogClose value="cancel" render={<Button variant="secondary" size="sm" />}>
            {cancelLabel}
          </AlertDialogClose>
          <AlertDialogClose value="confirm" render={<Button variant={danger ? 'destructive' : 'primary'} size="sm" />}>
            {confirmLabel}
          </AlertDialogClose>
        </div>
      </AlertDialogContent>
    </AlertDialog>,
    document.body,
  )
}
