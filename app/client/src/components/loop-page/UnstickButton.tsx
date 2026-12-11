import { useState } from 'react'
import { LifeBuoy } from 'lucide-react'
import { Button } from '../ui'
import { toast } from '../ui/Toaster'
import { api } from '../../lib/api'
import { notifyLoopsChanged } from '../loops/loops-api'

/* Unstick (obj 902669): ask the loop's owner bot to pick a stuck loop up now.
   The same wake the loop sweep queues by itself. The server answers with what
   happened in one plain line: the owner bot was woken, the loop was passed to
   the workspace's fallback bot, or no bot could take it and it needs a person
   (with the reason). Pressing it approves nothing: the wake is the bot, and it
   cannot merge, deploy, decide, close or drop. One component for the loop page
   and the Feed row. */

function humanError(e: unknown): string {
  return e instanceof Error ? e.message : 'Something went wrong'
}

export interface UnstickAnswer {
  ok: boolean
  unstick: { stage: 'owner' | 'fallback' | 'handled' | 'person' | null; bot: string | null; reason: string | null; woken: boolean; message: string }
}

export function UnstickButton({ loopId, loopRef, label = 'Unstick', size = 'xs', variant = 'secondary', onDone, className }: {
  loopId: number
  /** "L-12": names the loop in the toast. */
  loopRef: string
  label?: string
  size?: 'xs' | 'sm'
  variant?: 'secondary' | 'ghost' | 'primary'
  onDone?: (answer: UnstickAnswer) => void
  className?: string
}) {
  const [busy, setBusy] = useState(false)
  const press = async () => {
    if (busy) return
    setBusy(true)
    try {
      const r = await api.post<UnstickAnswer>(`/loops/${loopId}/unstick`, {})
      if (r.unstick.stage === 'person') toast.error(`${loopRef} needs you`, { description: r.unstick.reason ?? r.unstick.message })
      else toast.success(`${loopRef}: ${r.unstick.message}`)
      notifyLoopsChanged()
      onDone?.(r)
    } catch (e) {
      toast.error(`Could not unstick ${loopRef}`, { description: humanError(e) })
    } finally {
      setBusy(false)
    }
  }
  return (
    <Button
      size={size}
      variant={variant}
      loading={busy}
      leftIcon={<LifeBuoy className="h-3 w-3" aria-hidden="true" />}
      onClick={() => { void press() }}
      title="Wake the owner bot to get this loop moving. It approves nothing."
      aria-label={`${label}: ${loopRef}`}
      data-testid="loop-unstick"
      className={className}
    >
      {label}
    </Button>
  )
}
