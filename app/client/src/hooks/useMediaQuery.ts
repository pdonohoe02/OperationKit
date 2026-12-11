import { useEffect, useState } from 'react'

/** The board shows one lane at a time under tabs on a phone-width window: below
    Tailwind's `sm` (640px), the same line where the app's nav leaves the bottom bar.
    obj 902678: it was 767px, so a 669px-wide window (an unfolded foldable held
    upright) got the single phone lane stretched across it instead of columns. */
export const BOARD_MOBILE_QUERY = '(max-width: 639px)'

// jsdom (and very old browsers) have no matchMedia: treat every query as false.
const canMatch = () => typeof window !== 'undefined' && typeof window.matchMedia === 'function'

export function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(() => canMatch() && window.matchMedia(query).matches)
  useEffect(() => {
    if (!canMatch()) return
    const mq = window.matchMedia(query)
    const onChange = () => setMatches(mq.matches)
    onChange()
    mq.addEventListener('change', onChange)
    return () => mq.removeEventListener('change', onChange)
  }, [query])
  return matches
}

export function useIsBoardMobile(): boolean {
  return useMediaQuery(BOARD_MOBILE_QUERY)
}
