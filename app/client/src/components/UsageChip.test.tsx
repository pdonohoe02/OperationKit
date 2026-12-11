// @vitest-environment jsdom
/**
 * obj 902560 — the sidebar usage pill ran past the 240px sidebar:
 * "$106.14 est. · 284.3M tokens today" was one nowrap, shrink-0 line whose
 * parts were switched on by VIEWPORT breakpoints (lg/xl), so a wide window
 * printed all of it inside the narrow bar.
 *
 * jsdom has no layout engine (every scrollWidth is 0), so the real geometry is
 * measured in Chromium in tests/smoke/sidebar-usage-chip/. Here we pin the CSS
 * contract that makes containment hold at any sidebar width: the full chip is a
 * block-level flex box capped at its parent (min-w-0, max-w-full,
 * overflow-hidden), nothing in it is shrink-0 nowrap text, no part is chosen by
 * a viewport breakpoint, and each text line truncates. The collapsed bar stays
 * icon-only; the phone chip stays dollars only.
 */
import { describe, it, expect, vi, afterEach } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'

const totals = vi.hoisted(() => ({ value: { sessions: 34, tokens: 284_328_269, cost: 106.1440584 } }))
vi.mock('../hooks/useTodayUsage', () => ({ useSharedTodayUsage: () => totals.value }))

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

import { UsageChip } from './UsageChip'
import { SYSTEM_ROUTE } from '../lib/routes'

let root: Root | null = null
let host: HTMLDivElement | null = null

function mount(node: React.ReactElement, widthClass: string, widthPx: number) {
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  act(() => {
    root!.render(
      // The expanded sidebar's tools column: w-60 (240px) minus px-2 either side.
      <div data-testid="sidebar" className={`${widthClass} px-2`} style={{ width: `${widthPx}px` }}>
        <div className="flex flex-col gap-0.5">{node}</div>
      </div>,
    )
  })
  return host.querySelector<HTMLAnchorElement>('[data-testid="usage-chip"]')!
}

afterEach(() => {
  if (root) act(() => root!.unmount())
  host?.remove()
  root = null
  host = null
})

const classesOf = (el: Element) => (el.getAttribute('class') ?? '').split(/\s+/).filter(Boolean)
const allClasses = (el: Element) => [el, ...el.querySelectorAll('*')].flatMap(classesOf)

describe('sidebar usage pill stays inside the sidebar (obj 902560)', () => {
  it.each([
    ['default expanded width (w-60)', 'w-60', 240],
    ['a slightly narrower bar', 'w-52', 208],
  ])('at %s: capped at its parent, no viewport breakpoints, each line truncates', (_l, cls, px) => {
    const chip = mount(<UsageChip enabled className="mb-1 w-full" />, cls, px)
    const c = classesOf(chip)
    // Block-level flex box that can only be as wide as the sidebar column.
    expect(c).toEqual(expect.arrayContaining(['flex', 'min-w-0', 'max-w-full', 'overflow-hidden', 'w-full']))
    expect(c).not.toContain('inline-flex')
    expect(c).not.toContain('shrink-0')
    expect(c).not.toContain('whitespace-nowrap')
    // What fits is decided by the sidebar, never the window.
    expect(allClasses(chip).filter(k => /^(sm|md|lg|xl|2xl):/.test(k))).toEqual([])
    expect(allClasses(chip).filter(k => k === 'hidden')).toEqual([])
    // Two short lines, each with an ellipsis if the bar is narrower still.
    const lines = chip.querySelector('[data-testid="usage-chip-lines"]')!
    expect(classesOf(lines)).toEqual(expect.arrayContaining(['min-w-0', 'flex-1', 'flex-col']))
    const rows = [...lines.children]
    expect(rows).toHaveLength(2)
    for (const row of rows) expect(classesOf(row)).toEqual(expect.arrayContaining(['block', 'truncate']))
    // Same numbers as before, all visible.
    expect(rows[0].textContent).toBe('$106.14 est. today')
    expect(rows[1].textContent).toBe('284.3M tokens')
    expect(chip.querySelector('[data-testid="usage-chip-cost"]')!.textContent).toBe('$106.14')
    expect(chip.querySelector('[data-testid="usage-chip-tokens"]')!.textContent).toBe('284.3M tokens')
    // The full sentence is in the tooltip and the accessible name; the link still goes to System.
    expect(chip.getAttribute('title')).toMatch(/^Usage today: \$106\.14 estimated, 284\.3M tokens\./)
    expect(chip.getAttribute('aria-label')).toBe(chip.getAttribute('title'))
    expect(chip.getAttribute('href')).toBe(SYSTEM_ROUTE)
  })

  it('collapsed sidebar: icon only, the numbers only in the tooltip and name', () => {
    const chip = mount(<UsageChip enabled iconOnly />, 'w-14', 56)
    expect(chip.textContent).toBe('')
    expect(chip.querySelector('svg')).not.toBeNull()
    expect(classesOf(chip)).toEqual(expect.arrayContaining(['h-8', 'w-8', 'shrink-0']))
    expect(chip.getAttribute('aria-label')).toMatch(/\$106\.14 estimated, 284\.3M tokens/)
    expect(chip.getAttribute('title')).toMatch(/\$106\.14 estimated, 284\.3M tokens/)
  })

  it('phone bar: still the compact dollars-only chip', () => {
    const chip = mount(<UsageChip enabled compact />, 'w-auto', 390)
    expect(chip.textContent).toBe('$106')
    expect(chip.querySelector('svg')).toBeNull()
    expect(classesOf(chip)).toEqual(expect.arrayContaining(['inline-flex', 'shrink-0', 'whitespace-nowrap']))
  })
})
