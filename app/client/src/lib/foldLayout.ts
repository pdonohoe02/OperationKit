import { useMediaQuery } from '../hooks/useMediaQuery'
import { DRILL_IN_QUERY, FOLD_TWO_PANE_QUERY, LIST_SPLIT_QUERY, SHORT_PHONE_QUERY } from './foldLayout.queries'

/* Phone and foldable layouts (obj 902317, Calm redesign 9/9; Figma page 21,
   "Wireframes mobile + Duo").

     phone          below 640px wide (393×852): bottom tabs, sheets. Tailwind's
                    default `sm:` boundary, unchanged.
     fold, single   a foldable's outer screen (466×678): the phone layout, with
                    the home tightened for the short screen (`short` below).
     fold, open     a foldable opened flat (951×669), or a window that spans two
                    screens: TWO PANES, the list on the left screen and what you
                    picked on the right (the Feed). Bots and Needs you drill in
                    instead (useDrillIn, below).

   Two ways in, both needed: a real dual-screen device reports
   `horizontal-viewport-segments: 2` (the Viewport Segments API, Chromium on
   Surface Duo / foldables, also what DevTools emulates). A foldable that
   reports one segment, and an emulated 951×669, are caught by size: wide
   enough for two panes, but short and landscape, which a desktop window
   rarely is. A desktop 1440×900 keeps the centred list and the pop-up.

   The same strings feed Tailwind (`fold:` and `short:` variants in
   tailwind.config.ts) and `useFoldTwoPane()` for the one choice CSS cannot
   make (render the decision inline vs in a Modal). Screens are never forked:
   one component, these breakpoints. */

export { DRILL_IN_QUERY, FOLD_TWO_PANE_QUERY, LIST_SPLIT_QUERY, SHORT_PHONE_QUERY }

/* Drill-in (obj 902375). Operator, 2026-12-05, on his phone, Surface Duo and an
   iPad: with the left sidebar (obj 902359), a list beside its detail was three
   columns and too tight. Below 1280px (phone, Duo single or opened flat,
   tablets in either orientation) Bots and Needs you DRILL IN like a phone chat
   app: the list fills the page, picking a row opens it full-width with a Back
   button, and the URL names what is open, so the browser's Back returns to the
   list. From 1280px (`xl:`) the list and the detail sit side by side again. */

/** True below 1280px: list pages show the list OR the open item, never both. */
export function useDrillIn(): boolean {
  return useMediaQuery(DRILL_IN_QUERY)
}

/* The Agents page splits wider than the other drill-in pages (obj 902575). Operator,
   2026-12-07, on an unfolded iPhone Duo and landscape: the open chat should sit
   beside the agent list, as on a desktop. From 840px in landscape (or 1280px in
   any orientation) the bot list (300px) and the chat share the window; the
   Work / side-thread panels still open OVER the chat below 1280px (useDrillIn),
   so it never becomes three columns. Needs you, the Feed and Agent setup keep
   the 1280px drill-in. */

/** True when the Agents list and the open chat sit side by side. */
export function useListSplit(): boolean {
  return useMediaQuery(LIST_SPLIT_QUERY)
}

/** True while the window is a foldable opened flat (two panes). */
export function useFoldTwoPane(): boolean {
  return useMediaQuery(FOLD_TWO_PANE_QUERY)
}
