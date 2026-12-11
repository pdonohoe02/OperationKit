import { useEffect, useRef, useState } from 'react'

/** A card waiting for a person's review opens with its Brief showing (obj 902832). */
export function briefOpenByDefault(status: string | null | undefined): boolean {
  return status === 'review'
}

/**
 * The Brief panel's open state. Closed by default, except on a card in review:
 * the person is there to check the result, so the summary, the review and the
 * artifact are in front of them without a click. It also opens when the card
 * ARRIVES in review while the page is open. A person's own toggle is kept
 * otherwise.
 */
export function useBriefOpen(status: string | null | undefined): [boolean, (open: boolean) => void] {
  const [open, setOpen] = useState(() => briefOpenByDefault(status))
  const last = useRef(status)
  useEffect(() => {
    if (last.current !== status && briefOpenByDefault(status)) setOpen(true)
    last.current = status
  }, [status])
  return [open, setOpen]
}
