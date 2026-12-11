// @vitest-environment jsdom
/**
 * Mobile auto-zoom, touch-action, and viewport stability guards (obj 902808).
 *
 * iOS Safari / WKWebView auto-zooms any editable input, textarea, select or
 * contenteditable whose computed font-size is < 16px, triggers double-tap zoom
 * on interactive controls lacking `touch-action: manipulation`, and can warp
 * screen ratios when text-size-adjust or horizontal overflow is unguarded.
 *
 * Crucially, pinch-to-zoom accessibility must stay intact (never set
 * `user-scalable=no` or `maximum-scale=1` in the viewport meta tag).
 */
import { describe, it, expect } from 'vitest'
import fs from 'fs'
import path from 'path'
import tailwindConfig from '../../tailwind.config'
import { INPUT_CLS } from '../components/ui/Field'
import { edgeRailFor } from './edgeRail'

const CLIENT_ROOT = path.resolve(__dirname, '../..')
const INDEX_HTML = fs.readFileSync(path.join(CLIENT_ROOT, 'index.html'), 'utf8')
const INDEX_CSS = fs.readFileSync(path.join(CLIENT_ROOT, 'src/index.css'), 'utf8')

describe('mobile viewport meta preserves pinch-to-zoom accessibility (obj 902808)', () => {
  const viewport = INDEX_HTML.match(/<meta\s+name="viewport"\s+content="([^"]+)"/)?.[1] ?? ''
  const directives = viewport.split(',').map(s => s.trim().toLowerCase())

  it('keeps width=device-width, initial-scale=1.0, and viewport-fit=cover', () => {
    expect(directives).toEqual(
      expect.arrayContaining(['width=device-width', 'initial-scale=1.0', 'viewport-fit=cover']),
    )
  })

  it('never disables pinch-to-zoom with user-scalable=no or maximum-scale=1', () => {
    expect(directives.some(d => /^user-scalable\s*=\s*(no|0)$/.test(d))).toBe(false)
    expect(directives.some(d => /^maximum-scale\s*=\s*1(\.0+)?$/.test(d))).toBe(false)
  })
})

describe('mobile CSS guards: text-size-adjust, touch-action, and >= 16px form floor (obj 902808)', () => {
  it('locks text-size-adjust to 100% on html to stop iOS landscape text inflation', () => {
    expect(INDEX_CSS).toMatch(/html\s*\{[^}]*-webkit-text-size-adjust:\s*100%/)
    expect(INDEX_CSS).toMatch(/html\s*\{[^}]*text-size-adjust:\s*100%/)
  })

  it('applies touch-action: manipulation to html, body and interactive controls without clobbering touch-none', () => {
    expect(INDEX_CSS).toMatch(/html,\s*body\s*\{[^}]*overflow-x:\s*clip/)
    expect(INDEX_CSS).toMatch(/html,\s*body\s*\{[^}]*overscroll-behavior-x:\s*none/)
    expect(INDEX_CSS).toMatch(/html,\s*body\s*\{[^}]*touch-action:\s*manipulation/)

    // Interactive controls live inside :where(...) (specificity 0) so explicit
    // `touch-none` on canvases / drag surfaces continues to win.
    const whereBlock = INDEX_CSS.match(/:where\(([\s\S]*?)\)\s*\{\s*touch-action:\s*manipulation;\s*\}/)
    expect(whereBlock, 'expected :where(...) { touch-action: manipulation; } block').not.toBeNull()
    const selectors = whereBlock![1]
    for (const token of ['a,', 'button,', 'input,', 'select,', 'textarea,', 'label,', '[role="button"]', '[role="tab"]']) {
      expect(selectors).toContain(token)
    }
  })

  it('enforces a >= 16px font-size floor on mobile and coarse-pointer form controls after Tailwind utilities', () => {
    // Must appear AFTER @tailwind utilities so it sits below utility rules in source order.
    const utilPos = INDEX_CSS.indexOf('@tailwind utilities;')
    const mediaRe = /@media\s*\(pointer:\s*coarse\),\s*\(max-width:\s*639\.98px\)\s*\{([\s\S]*?)\n\}/
    const match = INDEX_CSS.match(mediaRe)
    expect(match, 'expected @media (pointer: coarse), (max-width: 639.98px) block').not.toBeNull()
    expect(match!.index!).toBeGreaterThan(utilPos)

    const body = match![1]
    // Covers editable inputs, textareas, selects, and contenteditable hosts
    expect(body).toContain('input:not(')
    expect(body).toContain('textarea')
    expect(body).toContain('select')
    expect(body).toContain('[contenteditable]:not([contenteditable="false"])')
    // Preserves intentional display-sized inputs
    expect(body).toContain(':not(.text-xl, .text-2xl, .text-title, .text-page-title)')
    // Sets >= 16px floor
    const sizeMatch = body.match(/font-size:\s*(\d+(?:\.\d+)?)px/)
    expect(sizeMatch).not.toBeNull()
    expect(Number.parseFloat(sizeMatch![1])).toBeGreaterThanOrEqual(16)
  })

  it('does not affect desktop scale tokens: text-lg is 16px while desktop text-sm/base/body stay intact', () => {
    const fsScale = tailwindConfig.theme?.fontSize as Record<string, [string, Record<string, string>]>
    expect(fsScale.lg[0]).toBe('16px')
    expect(fsScale.body[0]).toBe('15px')
    expect(fsScale.base[0]).toBe('14px')
    expect(fsScale.sm[0]).toBe('13px')
    expect(fsScale.xs[0]).toBe('12px')
  })

  it('shared form primitives use text-lg (16px) on mobile and step down at sm:', () => {
    expect(INPUT_CLS).toMatch(/\btext-lg\b/)
    expect(INPUT_CLS).toMatch(/\bsm:text-sm\b/)

    const checkFiles: Array<[string, RegExp, RegExp]> = [
      ['src/components/ui/Toolbar.tsx', /\btext-lg\b/, /\bsm:text-sm\b/],
      ['src/components/ui/Composer.tsx', /\btext-lg\b/, /\bsm:text-body\b/],
      ['src/components/ui/Decision.tsx', /\btext-lg\b/, /\bsm:text-body-sm\b/],
      ['src/components/CommandPalette.tsx', /\btext-lg\b/, /\bsm:text-base\b/],
      ['src/components/decisions/DecisionQA.tsx', /\btext-lg\b/, /\bsm:text-sm\b/],
      ['src/components/decisions/DecisionBriefing.tsx', /\btext-lg\b/, /\bsm:text-sm\b/],
      ['src/components/agent-chat/ConversationComposer.tsx', /\btext-lg\b/, /\bsm:text-body\b/],
      ['src/components/agent-chat/ReplyThreadPanel.tsx', /\btext-lg\b/, /\bsm:text-base\b/],
      ['src/components/session-viewer/Composer.tsx', /\btext-lg\b/, /\bsm:text-base\b/],
    ]
    for (const [rel, mobileRe, desktopRe] of checkFiles) {
      const src = fs.readFileSync(path.join(CLIENT_ROOT, rel), 'utf8')
      expect(src, `${rel} should use mobile 16px (text-lg)`).toMatch(mobileRe)
      expect(src, `${rel} should preserve desktop sizing at sm:`).toMatch(desktopRe)
    }
  })
})

describe('mobile keyboard height reduction does not misfire edge-rail layout (obj 902808)', () => {
  const noInsets = { left: 0, right: 0 }

  it('portrait phones (375–430px) stay on bottom tabs even when keyboard shrinks height to 280–480px', () => {
    for (const [w, h] of [[375, 340], [390, 440], [393, 460], [414, 380], [430, 420]]) {
      expect(edgeRailFor(w, noInsets, h), `${w}x${h}`).toBeNull()
    }
  })
})
