# Branding your install

Every install ships with the Operation Kit defaults — the Calm design
tokens (obj 902309): a black-and-white core with one Blue accent, light theme
by default with a dark toggle, the OK logo kit (mark, horizontal and stacked
lockups, each for light and dark backgrounds) and favicon. You can re-brand without
touching code or rebuilding
the container: ask the built-in setup bot to read your website (fastest),
use the Settings → Branding admin panel, drop in a config file, or set env vars.

## Quickest: let the setup bot read your website

On the **Agents** page, open the built-in **`<your brand>` Dev** bot (it is
called "Operation Kit Dev" until you rename the product) as an **admin** and
paste:

> Here is my company website: `https://example.com`. Read the brand name,
> colors and logo from it and set up this install's branding (name, accent
> color, logo files). Show me a preview first and apply it once I confirm.

(The same prompt, with your website filled in, is on Settings → Branding with
a Copy button.) The bot then:

1. reads the public page with `branding_from_website` (the same SSRF-guarded
   fetch as its web tools: private, loopback and cloud-metadata addresses are
   refused). It picks the name (`og:site_name`, `application-name`, the page
   title), brand colours (`theme-color`, brand CSS variables such as
   `--brand-primary`, the most used non-grey colours in the site's own CSS)
   and logo files (an `<img>` or inline `<svg>` marked as the logo, the
   `apple-touch-icon`, the favicon);
2. shows a **preview** in the chat: the name, colour swatches (pick another
   one if you like), logo thumbnails and anything it could not use.
   **Nothing is saved yet**;
3. applies it only after you confirm: press **Apply branding** on the preview,
   or answer "yes, apply it" in a new message. It writes through the same code
   as the panel (`config/branding.json` for the name and accent, the logo
   files into the branding data folder; SVG, PNG or ICO, 2 MB max, SVGs
   sanitised). A field set by an `OK_BRAND_*` env var is left alone and the
   bot says so.

These setup tools (`setup` in the bot's tool list:
`setup_status`, `branding_read`, `branding_from_website`, `branding_apply`)
exist only for admins, never on a wake, and the apply step also needs the
admin signed in in the browser. Each change is recorded in the setting-change
log. **Setup → Bot tools** shows whether they (and the bots' web tools) are on,
with a one-click **Turn on**.

## White-labeling = one accent + your logo

The UI follows the Calm design (obj 902309): every page background, card,
sidebar, border and line of text is a **neutral grey** in both light and dark
mode, and the brand appears in exactly one place — the **accent token set**
(`--accent-solid`, `-solid-hover`, `-solid-press`, `-tint`, `-on-solid`,
`-text`, `-focus`). It is used for primary buttons, links, focus rings and the
selected-item marker; never as a page, card or sidebar fill. Status colours
are separate and never follow the brand: "Needs you" is orange (`--sig-needs`)
and "Ready for review" is violet (`--sig-review`).

So re-branding an install is:

1. Set the **accent** (one hex — env, config file or the Branding panel).
2. Upload your **logos / favicon** (or leave the defaults).

That's it. The hover and pressed shades, the text-on-accent colour, a
per-theme **accent text** colour that clears WCAG AA 4.5:1 on both the light
and dark grounds, and the focus-ring colour are **derived** from that one hex
(`app/shared/brand-color.ts`, `deriveAccent`). Text on a solid accent is
**white** whenever white reads at 3:1 or better (WCAG AA for large text and
controls) — the Blue default and most brand colours — and flips to black only
on light brand colours such as yellow (`onSolidFor`). The server's first paint
and the client publish the same variables (`brandCssVars`). Set any of
them explicitly only if you want to override the derivation — the panel shows
them as "Auto (from accent)" until you do.

## What's configurable

| What | Default |
|---|---|
| Product name | `Operation Kit` |
| Accent (primary) — **the one brand lever** | `#1084FE` (Calm Blue) |
| Accent hover / pressed | `#0572E0` / `#0460C2` for the default; derived from any other accent |
| Text-on-accent | `#FFFFFF` for the default; derived (white or black by contrast) |
| Success color (light, dark) — semantic, not brand | `#1F8A4C` / `#4FBF7F` |
| Danger color (light, dark) — semantic, not brand | `#D12B2B` / `#F26B6B` |
| Wordmark — horizontal lockup (light bg, dark bg) | shipped OK wordmark SVGs |
| Icon — the mark (light bg, dark bg; sign-in mark, app icons) | shipped OK icon SVGs |
| Stacked logo (light bg, dark bg) | shipped OK stacked SVGs |
| Favicon | shipped OK favicon |

The Calm "Clay" brand (`#C8643F`, hover `#B35535`, press `#9A4729`) is the
design's alternate brand; `app/client/src/lib/accent-whitelabel.test.tsx`
swaps it in and checks the primary button turns Clay with white text.

Success / danger (plus warning, needs-you orange, review violet and info) are **status**
colours — they carry meaning, not brand, and most installs never change them
(the panel keeps them under "Advanced").

Everything else in the UI (neutral surfaces, text, hairlines, the status
pipeline, agent-identity colors) lives in CSS custom properties in
`app/client/src/index.css`, named after the Calm Figma variables (`--bg-canvas`,
`--text-secondary`, `--line-default`, `--sig-needs-tint`, …) — there is no
other hardcoded brand color to hunt down; Tailwind's theme
(`app/client/tailwind.config.ts`) resolves every utility class (`bg-canvas`,
`text-primary`, `bg-sig-needs-tint`, `bg-accent-solid`, and the older
`bg-surface-0`, `text-accent`, …) to the same custom properties, for both
light and dark (`[data-theme="dark"]`). Type (`text-page-title` … `text-mono`,
Inter + JetBrains Mono), radius (`rounded-xs` … `rounded-pill`) and elevation
(`shadow-popover`, `shadow-modal`, `shadow-drawer`) are tokens too.

## Precedence (highest wins)

1. **Environment variables** — set at the OS/container/compose level; these
   cannot be overridden by the panel or the config file. Good for a fixed,
   ops-managed deploy.
2. **`config/branding.json`** — gitignored, per-install runtime state (a
   committed `config/branding.json.example` documents the shape). The
   Settings > Branding admin panel writes this file. A server **restart is
   enough** — no rebuild — because it's read fresh from the mounted source
   tree on every request (see "no-rebuild" below for the one exception).
3. **Built-in Operation Kit brand 1.0 defaults.**

### Environment variables

```bash
OK_BRAND_NAME=Acme Operations
OK_BRAND_ACCENT=#1565C0          # the only one most installs need
# optional overrides — derived from the accent / semantic defaults if unset:
# OK_BRAND_ACCENT_HOVER=#0D47A1
# OK_BRAND_ACCENT_PRESS=#0A3880
# OK_BRAND_ACCENT_FG=#FFFFFF
# OK_BRAND_VERIFY=#1A7F37
# OK_BRAND_VERIFY_ON_DARK=#3FB950
# OK_BRAND_CAUTION=#D1242F
# OK_BRAND_CAUTION_ON_DARK=#F85149
```

A color value must be a valid `#rrggbb`/`#rgb` hex string — anything else is
silently rejected and the next source in the precedence chain is used
instead (this is also how the server refuses an injected non-color value).

### Config file

```bash
cp config/branding.json.example config/branding.json
# edit config/branding.json, then restart the backend:
bash scripts/self-deploy.sh backend   # or: docker compose restart command-center
```

The example sets only `name` and `accent` — that is all a white-label
install needs. Add a shade or status key only to pin it on purpose.

**Upgrading an older install.** Before the single-accent model the Branding
panel saved all eight tokens on every Save, so an older
`config/branding.json` may still hold the previous shipped defaults
(`accentHover #2727C9`, `accentPress #2323A9`, `accentFg #F3F0E8`,
`verify #0B7643`, `verifyOnDark #63D18F`, `caution #BD321B`,
`cautionOnDark #F47D67`), or the obj-900750 defaults that shipped before the
Calm redesign (`accent #2B2BE8`, `verify #1A7F37`, `verifyOnDark #3FB950`,
`caution #D1242F`, `cautionOnDark #F85149`). Those exact values are read as **unset**
(`LEGACY_DEFAULT_TOKENS` in `branding-config.ts`), so changing only the
accent still re-derives every shade, and the next panel Save removes them
from the file. Any other value you set by hand is kept.

### Settings → Branding panel

Sign in as an admin and open **Settings → Branding** (`/settings/branding`;
`app/client/src/components/settings/BrandingPanel.tsx`). It shows a live preview as you edit, a **Reset to default**
button, and disables any field that's locked by an environment variable
(labeled "env-locked"). Saving writes `config/branding.json` through
`POST /api/branding` and applies the new tokens to the whole app immediately
— no restart needed for a panel-driven change. Save sends only what you
changed: shades left on "Auto" are cleared (derived from the accent), and a
status colour is written only when you edit it, so the defaults are never
frozen into the file.

## Logos, icon & favicon

The logo kit has four orientations — the mark on a light background, the
mark on a dark background, the horizontal lockup and the stacked lockup — and
the app picks the right file per theme (`pickLogo` in
`app/client/src/components/BrandLogo.tsx`). Upload a wordmark (horizontal
lockup, optionally a separate dark-background variant), an icon (square mark —
used on the sign-in page and to derive the favicon/app icons) and its
dark-background variant, a stacked logo (light and dark), and/or a favicon,
from the Branding panel. SVG, PNG or ICO, 2MB max. A dark-background file you
leave unset falls back to the light one. Uploads land in the install's data
dir (next to the SQLite DB, under `branding/`) and are served from
`GET /api/branding/{wordmark,wordmark-dark,icon,icon-dark,stacked,stacked-dark,favicon}`
— falling back to the shipped Operation Kit default for any slot you haven't
set. Clear a slot in the panel to revert just that asset to the default.

## "No rebuild if feasible"

Env vars and `config/branding.json` take effect on a **backend restart**
(`mode=backend`/`both` in `self-deploy.sh` — tmux sessions survive, the
frontend doesn't rebuild). Logo uploads and panel saves take effect
**immediately**, no restart. The one thing that needs a full frontend build is
changing `app/client/index.html`'s pre-React skeleton colors or the default
favicon data URI baked there for the very first paint — that's cosmetic
(it's replaced the instant React mounts and `/api/branding` resolves) and not
part of the normal re-branding flow above.

## Or have a coding agent set this up

The in-app setup bot above is the easy route. If you would rather use a coding
agent (Claude Code or similar) with this repo open, paste the same prompt from
the Branding panel and add "per docs/branding.md". A capable agent will: fetch the site, pick out the primary brand color (and
a sensible hover/pressed shade), grab the logo/favicon assets, and either set
`OK_BRAND_*` env vars or write `config/branding.json`, plus drop the logo
files via the Branding panel's upload endpoints (`POST
/api/branding/upload/{wordmark,wordmark-dark,icon,icon-dark,stacked,stacked-dark,favicon}`) or directly into
the install's `branding/` data directory.

## Custom domain

Branding is independent of which domain serves the install. See
[docs/custom-domain.md](./custom-domain.md) for DNS, Cloudflare Tunnel and
Access setup — that's also linked from the Branding panel.
