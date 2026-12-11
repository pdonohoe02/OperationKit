// @vitest-environment jsdom
/* obj 902575 — the phone nav moves into a foldable's camera strip. Detected from the
   window width and the side insets, never a device name. */
import { describe, it, expect, afterEach } from 'vitest'
import { createRoot } from 'react-dom/client'
import { flushSync } from 'react-dom'
import { edgeRailFor, resetNativeInsetsForTest, useEdgeRail, RAIL_MIN_PX, type EdgeRail } from './edgeRail'

const sendNative = (d: { width: number; height: number; top: number; right: number; bottom: number; left: number }) =>
  window.dispatchEvent(new CustomEvent('ok-native-resize', { detail: d }))

describe('edgeRailFor (the rule)', () => {
  it('folded Duo, 350px with a 44px strip on the right: a right rail', () => {
    expect(edgeRailFor(350, { left: 0, right: 44 })).toEqual({ side: 'right', width: RAIL_MIN_PX, reason: 'strip' })
  })
  it('a wider strip is used whole', () => {
    expect(edgeRailFor(350, { left: 0, right: 62 })).toEqual({ side: 'right', width: 62, reason: 'strip' })
  })
  it('held the other way round, the strip on the left: a left rail', () => {
    expect(edgeRailFor(350, { left: 50, right: 0 })?.side).toBe('left')
  })
  it('a regular phone in portrait (390×844, no side insets) keeps the bottom bar', () => {
    expect(edgeRailFor(390, { left: 0, right: 0 })).toBeNull()
  })
  it('symmetric insets are rounded corners, not a camera strip', () => {
    expect(edgeRailFor(375, { left: 30, right: 30 })).toBeNull()
  })
  it('a thin inset is not a strip', () => {
    expect(edgeRailFor(350, { left: 0, right: 20 })).toBeNull()
  })
  it('from 640px the sidebar is the nav (landscape phone, unfolded, tablet, desktop)', () => {
    expect(edgeRailFor(640, { left: 0, right: 47 })).toBeNull()
    expect(edgeRailFor(1024, { left: 0, right: 44 })).toBeNull()
  })
  it('no width yet: nothing', () => {
    expect(edgeRailFor(0, { left: 0, right: 44 })).toBeNull()
  })

  // obj 902678: a foldable's outer screen on its side (about 594 x 368-406).
  const none = { left: 0, right: 0 }
  it('a short landscape phone window gets a left rail with no strip at all', () => {
    expect(edgeRailFor(594, none, 368)).toEqual({ side: 'left', width: RAIL_MIN_PX, reason: 'short-landscape' })
    expect(edgeRailFor(594, none, 406)).toEqual({ side: 'left', width: RAIL_MIN_PX, reason: 'short-landscape' })
  })
  it('reserves left safe-area inset plus rail width on short landscape with symmetric rounded corners / notch', () => {
    expect(edgeRailFor(594, { left: 59, right: 59 }, 368)).toEqual({ side: 'left', width: 59 + RAIL_MIN_PX, reason: 'short-landscape' })
  })
  it('a camera strip still wins over the short-landscape rule', () => {
    expect(edgeRailFor(594, { left: 0, right: 62 }, 368)).toEqual({ side: 'right', width: 62, reason: 'strip' })
  })
  it('portrait phones keep the bottom bar: 382x580, 385x571, 390x844', () => {
    expect(edgeRailFor(382, none, 580)).toBeNull()
    expect(edgeRailFor(385, none, 571)).toBeNull()
    expect(edgeRailFor(390, none, 844)).toBeNull()
  })
  it('a portrait phone whose window shrinks under a keyboard keeps the bottom bar', () => {
    expect(edgeRailFor(390, none, 340)).toBeNull()
    expect(edgeRailFor(430, none, 380)).toBeNull()
  })
  it('a tall window of the same width keeps the bottom bar', () => {
    expect(edgeRailFor(594, none, 800)).toBeNull()
  })
  it('from 640px the sidebar is the nav, short or not', () => {
    expect(edgeRailFor(669, none, 400)).toBeNull()
    expect(edgeRailFor(951, none, 585)).toBeNull()
  })
  it('with no height given the old rule is unchanged', () => {
    expect(edgeRailFor(594, none)).toBeNull()
  })
})

describe('useEdgeRail (the hook)', () => {
  const width0 = window.innerWidth
  afterEach(() => {
    resetNativeInsetsForTest()
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: width0 })
  })

  function mount() {
    const seen: (EdgeRail | null)[] = []
    function Probe() { seen.push(useEdgeRail()); return null }
    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    flushSync(() => root.render(<Probe />))
    return { seen, done: () => { flushSync(() => root.unmount()); host.remove() } }
  }

  it('follows the native shell: a strip appears on fold and goes on unfold', () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 350 })
    const m = mount()
    expect(m.seen.at(-1)).toBeNull() // jsdom: env() insets are 0
    flushSync(() => sendNative({ width: 350, height: 720, top: 0, right: 44, bottom: 20, left: 0 }))
    expect(m.seen.at(-1)).toEqual({ side: 'right', width: RAIL_MIN_PX, reason: 'strip' })
    // Unfolded: 1024 wide, the sidebar takes over.
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1024 })
    flushSync(() => sendNative({ width: 1024, height: 720, top: 24, right: 0, bottom: 20, left: 0 }))
    expect(m.seen.at(-1)).toBeNull()
    m.done()
  })

  it('a page mounted after the native report still sees it', () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 350 })
    sendNative({ width: 350, height: 720, top: 0, right: 56, bottom: 0, left: 0 })
    const m = mount()
    expect(m.seen[0]).toEqual({ side: 'right', width: 56, reason: 'strip' })
    m.done()
  })
})
