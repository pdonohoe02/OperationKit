/* obj 902575 — which layout each window gets. The queries are plain strings fed to
   both matchMedia (hooks) and Tailwind (`split:`, `fold:`, `short:`), so they are
   evaluated here with a small matcher for the forms they use (width / height /
   orientation, `and`, `,` = or). Real-browser screenshots at the same sizes are in
   tests/smoke/calm-902575-duo-layouts/. */
import { describe, it, expect } from 'vitest'
import tailwindConfig from '../../tailwind.config'
import { DRILL_IN_QUERY, FOLD_TWO_PANE_QUERY, LIST_SPLIT_QUERY, SHORT_PHONE_QUERY } from './foldLayout.queries'

type Win = { w: number; h: number }

function feature(f: string, { w, h }: Win): boolean {
  const m = f.trim().match(/^\(\s*([a-z-]+)\s*:\s*([a-z0-9.]+)\s*\)$/)
  if (!m) throw new Error(`unsupported media feature: ${f}`)
  const [, name, raw] = m
  const px = Number.parseFloat(raw)
  switch (name) {
    case 'min-width': return w >= px
    case 'max-width': return w <= px
    case 'min-height': return h >= px
    case 'max-height': return h <= px
    case 'orientation': return raw === 'landscape' ? w > h : w <= h
    case 'horizontal-viewport-segments': return px === 1 // one screen in every case below
    default: throw new Error(`unsupported media feature: ${name}`)
  }
}
const matches = (query: string, win: Win) =>
  query.split(',').some(part => part.split(/\band\b/).every(f => feature(f, win)))

const SIZES = {
  folded: { w: 350, h: 720 }, // folded iPhone Duo, portrait
  phone: { w: 390, h: 844 }, // a regular phone
  unfolded: { w: 1024, h: 720 }, // unfolded Duo / iPad, landscape
  ipadPortrait: { w: 834, h: 1194 },
  duoFlatOld: { w: 951, h: 669 },
  desktop: { w: 1440, h: 900 },
}

describe('layout queries per window (obj 902575)', () => {
  it('1024×720 landscape: the Agents list sits beside the chat', () => {
    expect(matches(LIST_SPLIT_QUERY, SIZES.unfolded)).toBe(true)
    expect(matches(LIST_SPLIT_QUERY, SIZES.duoFlatOld)).toBe(true)
  })
  it('a desktop keeps the split it had (1280px and up)', () => {
    expect(matches(LIST_SPLIT_QUERY, SIZES.desktop)).toBe(true)
    expect(matches(LIST_SPLIT_QUERY, { w: 1280, h: 1400 })).toBe(true)
  })
  it('phones, the folded cover screen and a portrait tablet drill in', () => {
    for (const s of [SIZES.folded, SIZES.phone, SIZES.ipadPortrait]) {
      expect(matches(LIST_SPLIT_QUERY, s)).toBe(false)
      expect(matches(DRILL_IN_QUERY, s)).toBe(true)
    }
    // A landscape PHONE-sized window (below 840px) still drills in.
    expect(matches(LIST_SPLIT_QUERY, { w: 812, h: 375 })).toBe(false)
    // Short landscape phones (height < 500px, e.g. iPhone 14/15 Pro Max sideways)
    // also drill in and keep centered dialogs instead of splitting into narrow panes (obj 902749).
    for (const s of [{ w: 844, h: 390 }, { w: 932, h: 430 }]) {
      expect(matches(LIST_SPLIT_QUERY, s)).toBe(false)
      expect(matches(FOLD_TWO_PANE_QUERY, s)).toBe(false)
    }
    // Tall enough unfolded foldables in landscape (height >= 500px) still split.
    expect(matches(LIST_SPLIT_QUERY, { w: 951, h: 585 })).toBe(true)
    expect(matches(FOLD_TWO_PANE_QUERY, { w: 951, h: 585 })).toBe(true)
  })
  it('the other drill-in pages are unchanged: Needs you / Feed still drill in at 1024', () => {
    expect(matches(DRILL_IN_QUERY, SIZES.unfolded)).toBe(true)
    expect(matches(DRILL_IN_QUERY, SIZES.desktop)).toBe(false)
  })
  it('the folded cover screen is the short phone layout; 390×844 is a plain phone', () => {
    expect(matches(SHORT_PHONE_QUERY, SIZES.folded)).toBe(true)
    expect(matches(SHORT_PHONE_QUERY, SIZES.phone)).toBe(false)
    expect(matches(FOLD_TWO_PANE_QUERY, SIZES.unfolded)).toBe(true)
  })
  it('Tailwind `split:` is the same query string', () => {
    const screens = (tailwindConfig.theme?.extend as { screens: Record<string, { raw: string }> }).screens
    expect(screens.split).toEqual({ raw: LIST_SPLIT_QUERY })
  })

  it('mobile keyboard height reduction never misfires fold or split breakpoints (obj 902808)', () => {
    // Portrait phones (375–430px) with soft keyboard open
    for (const s of [{ w: 375, h: 360 }, { w: 390, h: 480 }, { w: 393, h: 440 }, { w: 430, h: 500 }]) {
      expect(matches(FOLD_TWO_PANE_QUERY, s), `fold ${s.w}x${s.h}`).toBe(false)
      expect(matches(LIST_SPLIT_QUERY, s), `split ${s.w}x${s.h}`).toBe(false)
    }
    // Landscape phones with soft keyboard open
    for (const s of [{ w: 667, h: 180 }, { w: 844, h: 190 }, { w: 932, h: 210 }]) {
      expect(matches(FOLD_TWO_PANE_QUERY, s), `fold ${s.w}x${s.h}`).toBe(false)
      expect(matches(LIST_SPLIT_QUERY, s), `split ${s.w}x${s.h}`).toBe(false)
    }
    // Portrait tablets (768–834px) with soft keyboard open
    for (const s of [{ w: 768, h: 620 }, { w: 834, h: 700 }]) {
      expect(matches(FOLD_TWO_PANE_QUERY, s), `fold ${s.w}x${s.h}`).toBe(false)
      expect(matches(LIST_SPLIT_QUERY, s), `split ${s.w}x${s.h}`).toBe(false)
    }
  })
})
