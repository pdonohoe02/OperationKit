import { useEffect, useState } from 'react'

/* The side rail on a foldable's outer screen (obj 902575).

   Operator, 2026-12-07, on the folded iPhone Duo (~350px wide): the right edge of the
   cover screen is a strip under the camera that holds only the clock, Wi-Fi and
   battery. The page already pads by that strip (env(safe-area-inset-right), obj
   902333), so it was empty, while the bottom tab bar took ~56px of the short
   screen. When such a strip exists the primary nav (Needs you, Agents, Board,
   Feed, Memory, with their counts) moves into it as a slim vertical rail and the
   bottom bar goes away.

   Detected from the insets and the width, never a device name:
     - phone width (below 640px, where the sidebar takes over), and
     - one side's inset is at least MIN_STRIP_PX, and clearly wider than the
       other side's (a camera strip, not rounded corners, which are symmetric).
   A regular phone in portrait has 0 left/right insets, so it keeps its bottom bar.

   Insets come from the native shell's `ok-native-resize` event when it has sent
   one (the real UIKit safe area), else from a probe that reads the CSS
   env(safe-area-inset-*) values (Safari, the Home Screen app). The screenshot
   harness sends the same event to stand in for the device. */

export interface EdgeRail {
  side: 'left' | 'right'
  /** Width of the rail in CSS px: the strip, never thinner than RAIL_MIN_PX. */
  width: number
  /** Why there is a rail: a camera `strip` down one side (a narrow, tall window), or
      a `short-landscape` window with no strip (obj 902678). */
  reason: 'strip' | 'short-landscape'
}

export interface EdgeInsets {
  top: number
  right: number
  bottom: number
  left: number
}

/** Below this the sidebar is not shown, so the phone nav is ours to place (Tailwind `sm`). */
export const PHONE_MAX_PX = 639
/** A side inset this wide is a strip, not a rounded corner. */
export const MIN_STRIP_PX = 24
/** The strip side must be at least this much wider than the other side. */
export const MIN_ASYMMETRY_PX = 16
/** Thinnest rail: a 44px tap target plus its border and a little air. */
export const RAIL_MIN_PX = 52

/* A short, wide phone window (obj 902678): a foldable's outer screen on its side is
   about 594 x 368-406 CSS px. The top bar plus the bottom tab bar took ~105px of
   that, so a bot chat showed its composer and nothing else. There the nav goes up
   the side as the same rail and the bottom bar goes away, strip or no strip.
   From 480px wide, so a portrait phone whose window shrinks under an on-screen
   keyboard (never 480 wide) keeps its bottom bar. */
export const SHORT_LANDSCAPE_MIN_WIDTH_PX = 480
export const SHORT_LANDSCAPE_MAX_HEIGHT_PX = 480

/** Pure rule: where the rail goes for this window, or null for the bottom bar. */
export function edgeRailFor(width: number, insets: Pick<EdgeInsets, 'left' | 'right'>, height?: number): EdgeRail | null {
  if (!(width > 0) || width > PHONE_MAX_PX) return null
  const left = Math.max(0, insets.left || 0)
  const right = Math.max(0, insets.right || 0)
  const strip = Math.max(left, right)
  if (strip >= MIN_STRIP_PX && Math.abs(right - left) >= MIN_ASYMMETRY_PX) {
    return { side: right > left ? 'right' : 'left', width: Math.max(Math.round(strip), RAIL_MIN_PX), reason: 'strip' }
  }
  if (height !== undefined && height > 0 && height <= SHORT_LANDSCAPE_MAX_HEIGHT_PX
    && width >= SHORT_LANDSCAPE_MIN_WIDTH_PX && width > height) {
    // No camera strip to sit in: the rail goes on the left, where the wider layouts keep their nav.
    // Symmetric landscape insets (notch / curved corners) cannot hold buttons, so the rail sits
    // INSIDE the safe area: its outer box starts at left: 0 (painting the bezel background) and
    // pads left by the inset, reserving inset + RAIL_MIN_PX total width (obj 902749).
    return { side: 'left', width: Math.round(left) + RAIL_MIN_PX, reason: 'short-landscape' }
  }
  return null
}

/* The native shell's last report. Module level, so a page mounted after the event
   still sees it (the shell sends it once per size change, not per component). */
let nativeInsets: EdgeInsets | null = null
const listeners = new Set<() => void>()

function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0
}

function onNativeResize(e: Event) {
  const d = (e as CustomEvent).detail as Partial<EdgeInsets> | null | undefined
  if (!d || typeof d !== 'object') return
  nativeInsets = { top: num(d.top), right: num(d.right), bottom: num(d.bottom), left: num(d.left) }
  for (const l of listeners) l()
}

if (typeof window !== 'undefined') window.addEventListener('ok-native-resize', onNativeResize)

/** Test hook: forget the native report. */
export function resetNativeInsetsForTest(): void {
  nativeInsets = null
}

/** The CSS env() insets, read through a hidden probe (0 where the browser has none). */
function cssInsets(): EdgeInsets {
  if (typeof document === 'undefined' || !document.body) return { top: 0, right: 0, bottom: 0, left: 0 }
  const probe = document.createElement('div')
  probe.setAttribute('aria-hidden', 'true')
  probe.style.cssText = 'position:fixed;visibility:hidden;pointer-events:none;top:0;left:0;width:0;height:0;'
    + 'padding-top:env(safe-area-inset-top);padding-right:env(safe-area-inset-right);'
    + 'padding-bottom:env(safe-area-inset-bottom);padding-left:env(safe-area-inset-left);'
  document.body.appendChild(probe)
  const cs = getComputedStyle(probe)
  const px = (v: string) => Number.parseFloat(v) || 0
  const out = { top: px(cs.paddingTop), right: px(cs.paddingRight), bottom: px(cs.paddingBottom), left: px(cs.paddingLeft) }
  probe.remove()
  return out
}

function measure(): EdgeRail | null {
  if (typeof window === 'undefined') return null
  return edgeRailFor(window.innerWidth, nativeInsets ?? cssInsets(), window.innerHeight)
}

const same = (a: EdgeRail | null, b: EdgeRail | null) => a === b || (!!a && !!b && a.side === b.side && a.width === b.width && a.reason === b.reason)

/** The rail for the current window, re-measured on resize, rotation and every native report. */
export function useEdgeRail(): EdgeRail | null {
  const [rail, setRail] = useState<EdgeRail | null>(measure)
  useEffect(() => {
    const update = () => setRail(prev => {
      const next = measure()
      return same(prev, next) ? prev : next
    })
    update()
    listeners.add(update)
    window.addEventListener('resize', update)
    window.addEventListener('orientationchange', update)
    return () => {
      listeners.delete(update)
      window.removeEventListener('resize', update)
      window.removeEventListener('orientationchange', update)
    }
  }, [])
  return rail
}
