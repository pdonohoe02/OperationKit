import type { Config } from 'tailwindcss'
import { FOLD_TWO_PANE_QUERY, LIST_SPLIT_QUERY, SHORT_PHONE_QUERY } from './src/lib/foldLayout.queries'

/**
 * Every theme colour is a CSS custom property, and Tailwind 3 cannot apply an
 * opacity modifier to a bare `var(--x)` — so `bg-accent/10`,
 * `border-status-done/25` etc. (260+ uses) silently generated NO CSS, which
 * left tints missing and borders falling back to the text colour (the harsh
 * white outlines on dark). Wrapping each colour in color-mix with
 * <alpha-value> makes every modifier work in both themes (obj 900543).
 */
function alpha(cssVar: string): string {
  return `color-mix(in srgb, ${cssVar} calc(<alpha-value> * 100%), transparent)`
}
function withAlpha<T>(v: T): T {
  if (typeof v === 'string') return (v.startsWith('var(') ? alpha(v) : v) as T
  if (v && typeof v === 'object') {
    return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, withAlpha(x)])) as T
  }
  return v
}

export default {
  content: ['./index.html', './src/**/*.{ts,tsx}'],
  darkMode: 'class',
  theme: {
    // Type scale (polish F1, #900802): six steps, each with its line height.
    // Replaces Tailwind's stock sizes so every screen draws from the same set;
    // `type-scale-guard.test.ts` fails on any arbitrary text-[Npx].
    fontSize: {
      xs: ['12px', { lineHeight: '16px' }],
      sm: ['13px', { lineHeight: '18px' }],
      base: ['14px', { lineHeight: '20px' }],
      lg: ['16px', { lineHeight: '24px' }],
      xl: ['20px', { lineHeight: '28px' }],
      '2xl': ['24px', { lineHeight: '32px' }],
      // Calm type scale (obj 902309, Figma 40:2). Inter; mono = JetBrains Mono.
      // Size / line height / weight / tracking per ROLE. New screens use these;
      // the six steps above stay for existing screens until they are restyled.
      'page-title': ['32px', { lineHeight: '40px', fontWeight: '600', letterSpacing: '-0.5px' }],
      title: ['24px', { lineHeight: '32px', fontWeight: '600', letterSpacing: '-0.3px' }],
      heading: ['16px', { lineHeight: '24px', fontWeight: '600' }],
      body: ['15px', { lineHeight: '24px', fontWeight: '400' }],
      'body-strong': ['15px', { lineHeight: '24px', fontWeight: '500' }],
      'body-sm': ['13px', { lineHeight: '20px', fontWeight: '400' }],
      label: ['13px', { lineHeight: '16px', fontWeight: '500' }],
      caption: ['12px', { lineHeight: '16px', fontWeight: '400' }],
      mono: ['12px', { lineHeight: '16px', fontWeight: '400' }],
    },
    // One tracking per role: tight for titles and buttons, eyebrow for small caps.
    letterSpacing: {
      tight: '-0.01em',
      normal: '0',
      eyebrow: '0.06em',
    },
    extend: {
      // Phone + foldable (obj 902317, lib/foldLayout.ts): `fold:` = a foldable opened
      // flat or a window spanning two screens (two panes); `short:` = a short
      // phone-sized screen (a foldable's outer screen).
      screens: {
        fold: { raw: FOLD_TWO_PANE_QUERY },
        short: { raw: SHORT_PHONE_QUERY },
        // obj 902575: the Agents list beside the open chat (desktop, or any landscape window from 840px).
        split: { raw: LIST_SPLIT_QUERY },
      },
      // Calm surfaces (obj 902309): bg-canvas, bg-sidebar, bg-raised, bg-inset,
      // bg-hover, bg-field, bg-inverse, bg-scrim — index.css, light + dark.
      backgroundColor: withAlpha({
        canvas: 'var(--bg-canvas)',
        sidebar: 'var(--bg-sidebar)',
        raised: 'var(--bg-raised)',
        inset: 'var(--bg-inset)',
        hover: 'var(--bg-hover)',
        field: 'var(--bg-field)',
        inverse: 'var(--bg-inverse)',
        scrim: 'var(--bg-scrim)',
      }),
      colors: withAlpha({
        // Every color below resolves a CSS custom property defined in index.css
        // (light + dark via [data-theme]). Surfaces, text and hairlines are
        // NEUTRAL; the only brand colour is `accent` (obj 900750). An install
        // re-brands by setting the accent (OK_BRAND_ACCENT / config/branding.json
        // / Settings > Branding) + a logo — never by editing this file.
        // See docs/branding.md.
        surface: {
          0: 'var(--surface-0)',
          1: 'var(--surface-1)',
          2: 'var(--surface-2)',
          3: 'var(--surface-3)',
          4: 'var(--surface-4)',
          DEFAULT: 'var(--surface-0)',
          raised: 'var(--surface-1)',
          overlay: 'var(--surface-2)',
          selected: 'var(--surface-selected)',
          inset: 'var(--surface-inset)',
          field: 'var(--surface-field)',
        },
        fg: {
          0: 'var(--fg-0)',
          1: 'var(--fg-1)',
          2: 'var(--fg-2)',
          3: 'var(--fg-3)',
        },
        line: {
          DEFAULT: 'var(--line)',
          default: 'var(--line-default)',
          soft: 'var(--line-soft)',
          strong: 'var(--line-strong)',
        },
        // Calm signals (obj 902309). needs = ORANGE (needs you), review =
        // VIOLET (ready for review). bg-sig-needs-tint + text-sig-needs-text
        // is the chip pairing; the bare colour is for dots, bars and icons.
        sig: {
          ok: { DEFAULT: 'var(--sig-ok)', text: 'var(--sig-ok-text)', tint: 'var(--sig-ok-tint)' },
          warn: { DEFAULT: 'var(--sig-warn)', text: 'var(--sig-warn-text)', tint: 'var(--sig-warn-tint)' },
          bad: { DEFAULT: 'var(--sig-bad)', hover: 'var(--sig-bad-hover)', text: 'var(--sig-bad-text)', tint: 'var(--sig-bad-tint)' },
          needs: { DEFAULT: 'var(--sig-needs)', text: 'var(--sig-needs-text)', tint: 'var(--sig-needs-tint)' },
          review: { DEFAULT: 'var(--sig-review)', text: 'var(--sig-review-text)', tint: 'var(--sig-review-tint)' },
        },
        // legacy alias: `border-border`, `border-border-hover` still resolve.
        border: {
          DEFAULT: 'var(--line)',
          hover: 'var(--line-strong)',
        },
        // the ONE brand accent — default Calm Blue, configurable per install.
        // Use it for primary actions, links, focus and the selected-item bar
        // only — never as a page / card / sidebar fill.
        // The Calm accent set (obj 902309): accent-solid, -solid-hover,
        // -solid-press, -tint, -on-solid, -text, -focus. `bg-accent` /
        // `text-accent-fg` (older names) resolve to the same tokens, so text on
        // every solid accent button is accent-on-solid (white for Blue).
        accent: {
          DEFAULT: 'var(--accent-solid)',
          hover: 'var(--accent-solid-hover)',
          press: 'var(--accent-solid-press)',
          fg: 'var(--accent-on-solid)',
          solid: 'var(--accent-solid)',
          'solid-hover': 'var(--accent-solid-hover)',
          'solid-press': 'var(--accent-solid-press)',
          tint: 'var(--accent-tint)',
          'on-solid': 'var(--accent-on-solid)',
          text: 'var(--accent-text)',
          focus: 'var(--accent-focus)',
        },
        // §04 status pipeline — collapsed to one accent + status green/amber.
        // human = accent (needs-you), done = verify-green; machine states stay cool.
        status: {
          planning: 'var(--st-planning)',
          queue: 'var(--st-queue)',
          working: 'var(--st-working)',
          ai: 'var(--st-ai)',
          review: 'var(--st-review)',
          human: 'var(--st-human)',
          done: 'var(--st-done)',
          cancelled: 'var(--st-cancelled)',
        },
        // §04 orthogonal flags — red/caution is reserved for `blocked` only.
        flag: {
          blocked: 'var(--ok-alarm)',
          live: 'var(--ok-verify)',
        },
        // semantic status colours (meaning, never brand)
        success: 'var(--success)',
        warning: 'var(--warning)',
        danger: 'var(--danger)',
        info: 'var(--info)',
        // older names for the same semantic triad
        signal: {
          verify: 'var(--ok-verify)',
          amber: 'var(--ok-amber)',
          alarm: 'var(--ok-alarm)',
        },
        // §05 agent identity — desaturated on purpose; routes don't compete with status.
        agent: {
          cto: 'var(--agent-cto)',
          cmo: 'var(--agent-cmo)',
          coo: 'var(--agent-coo)',
          cfo: 'var(--agent-cfo)',
          general: 'var(--agent-general)',
        },
      }),
      // Accent-coloured TEXT and outlines use --accent-text: identical to the
      // accent on light, lifted on dark so it stays ≥ AA on Ink (obj 900543).
      textColor: withAlpha({
        signal: { verify: 'var(--t-verify)', amber: 'var(--t-amber)', alarm: 'var(--t-alarm)' },
        success: 'var(--t-success)',
        warning: 'var(--t-warning)',
        danger: 'var(--t-danger)',
        info: 'var(--t-info)',
        flag: { blocked: 'var(--t-alarm)', live: 'var(--t-verify)' },
        agent: { cto: 'var(--t-agent-cto)', cmo: 'var(--t-agent-cmo)', coo: 'var(--t-agent-coo)', cfo: 'var(--t-agent-cfo)', general: 'var(--t-agent-general)' },
        status: {
          planning: 'var(--t-planning)', queue: 'var(--t-queue)', working: 'var(--t-working)', ai: 'var(--t-ai)',
          review: 'var(--t-review)', human: 'var(--t-human)', done: 'var(--t-done)', cancelled: 'var(--t-cancelled)',
        },
        accent: {
          DEFAULT: 'var(--accent-text)',
          hover: 'var(--accent-text)',
          press: 'var(--accent-text)',
          fg: 'var(--accent-on-solid)',
          'on-solid': 'var(--accent-on-solid)',
          text: 'var(--accent-text)',
        },
        // Calm text (obj 902309): primary, secondary (sidebar text, meta),
        // tertiary (placeholders, decoration), disabled, on-inverse, on-danger.
        primary: 'var(--text-primary)',
        secondary: 'var(--text-secondary)',
        tertiary: 'var(--text-tertiary)',
        disabled: 'var(--text-disabled)',
        'on-inverse': 'var(--text-on-inverse)',
        'on-danger': 'var(--text-on-danger)',
      }),
      // A bare `border` (no colour class) used Tailwind's gray-200 — a near-white
      // hairline on dark. Default it to the theme's line token instead.
      borderColor: withAlpha({
        DEFAULT: 'var(--line)',
        // Accent BORDERS (focus, selected option, drag-over) use the readable
        // accent text tone so they stay visible on the dark neutral ground.
        accent: { DEFAULT: 'var(--accent-text)', hover: 'var(--accent-text)', press: 'var(--accent-text)', fg: 'var(--accent-on-solid)', solid: 'var(--accent-solid)', focus: 'var(--accent-focus)' },
      }),
      ringColor: withAlpha({ accent: { DEFAULT: 'var(--focus-ring)', focus: 'var(--accent-focus)' } }),
      outlineColor: withAlpha({ accent: { DEFAULT: 'var(--focus-ring)', focus: 'var(--accent-focus)' } }),
      fontFamily: {
        // obj 902309: one UI face everywhere — Inter, self-hosted (Calm type
        // scale) — nothing brand-specific to swap on a white-label install.
        // `brand`/`display` are kept as aliases so existing classes keep
        // working. JetBrains Mono = machine data.
        brand: 'var(--font-ui)',
        display: 'var(--font-ui)',
        sans: 'var(--font-ui)',
        mono: 'var(--font-mono)',
      },
      borderRadius: {
        // Calm radius (obj 902309, Figma 40:40): xs 2, sm 4, md 6 (controls),
        // lg 8 (cards, tables), composer 10, xl 12 (modals), pill.
        xs: 'var(--radius-xs)',
        sm: 'var(--radius-sm)',
        md: 'var(--radius-md)',
        lg: 'var(--radius-lg)',
        composer: 'var(--radius-composer)',
        xl: 'var(--radius-xl)',
        pill: 'var(--radius-pill)',
      },
      boxShadow: {
        // §03 — cards never carry shadow; these are overlay-only. Theme-aware
        // (index.css): soft neutral grey in light, a hairline + deep black in dark.
        pop: 'var(--shadow-pop)',
        float: 'var(--shadow-float)',
        drawer: 'var(--shadow-drawer)',
        // Calm elevation names (obj 902309): popover, modal, drawer.
        popover: 'var(--elevation-popover)',
        modal: 'var(--elevation-modal)',
      },
      transitionTimingFunction: {
        out: 'cubic-bezier(.22,.61,.36,1)',
        inout: 'cubic-bezier(.45,0,.25,1)',
      },
      transitionDuration: {
        fast: '110ms',
        base: '150ms',
        slow: '240ms',
      },
      maxWidth: {
        prose: '64ch',
      },
    },
  },
  plugins: [],
} satisfies Config
