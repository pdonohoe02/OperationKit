/* The phone / foldable media queries (obj 902317). Plain strings with no imports, so
   tailwind.config.ts can load them for the `fold:` and `short:` variants. What they mean:
   lib/foldLayout.ts. */

/** Opened flat / spanning two screens: list left, detail right.
    Requires min-height 500px on the size-based fallback so short landscape
    phones (e.g. 844×390, 932×430) keep centered dialogs and single-column lists. */
export const FOLD_TWO_PANE_QUERY =
  '(horizontal-viewport-segments: 2), (min-width: 840px) and (max-width: 1199px) and (min-height: 500px) and (max-height: 800px) and (orientation: landscape)'

/** A short phone-sized screen (a foldable's outer screen, a phone in a split view). */
export const SHORT_PHONE_QUERY = '(max-width: 639px) and (max-height: 720px)'

/** Phone, foldable and tablet widths (obj 902375): a list page drills in. Below
    Tailwind's `xl` (1280px), so `xl:` classes are the wide split. */
export const DRILL_IN_QUERY = '(max-width: 1279px)'

/** The Agents page puts its list beside the open chat (obj 902575): a desktop
    from 1280px as before, and any tall-enough LANDSCAPE window from 840px too
    (an unfolded foldable like 951×585 or 1024×720, an iPad on its side). Short
    landscape phones (844×390, 932×430) and portrait tablets/phones drill in so
    the chat pane never gets squeezed into a narrow column. Tailwind's `split:`
    variant is this query. */
export const LIST_SPLIT_QUERY = '(min-width: 1280px), (min-width: 840px) and (min-height: 500px) and (orientation: landscape)'

