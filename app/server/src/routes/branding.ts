/**
 * Branding (obj 719935, extended obj 900494) — the product name, accent
 * palette and logos a client install shows across the whole UI (sign-in,
 * tab title, topbar, favicon/app icons) and the Settings > Branding panel.
 *
 * GET routes are unauthenticated on purpose: the sign-in page and favicon
 * render before anyone is signed in, and nothing here is secret. On a client
 * install the whole site already sits behind Cloudflare Access.
 *
 * POST/DELETE routes (set name/tokens, upload/reset logos) are admin-only —
 * see docs/branding.md for the env var / config file / panel precedence.
 */
import { Router } from 'express'
import fs from 'fs'
import path from 'path'
import multer from 'multer'
import { requireAuth, requireAdmin, isBrowserAdmin, type AuthRequest } from '../middleware/auth.js'
import { PWA_START_PATH } from '../services/home-screen-app.js'
import { LogoStoreError, storeBrandLogo } from '../services/branding-logo-store.js'
import { BrandingProposalError, applyBrandingProposal, proposalAsset, readBrandingProposal, type BrandingProposal } from '../services/branding-from-website.js'
import { brandCssVars } from '@operationkit/shared'
import {
  resolveBrandName,
  resolveBrandTokens,
  envLockedFields,
  explicitTokenFields,
  isCustomized,
  writeBrandingConfig,
  resetBrandingConfig,
  resolvePoweredBy,
  brandingDataDir,
  DEFAULT_BRAND_NAME,
  type BrandTokens,
} from '../services/branding-config.js'

// The logo/asset lookup lives in services/branding-assets.ts (obj 902489, audit F25)
// so the mailer can use it without importing this route; re-exported for callers.
import { DEFAULT_ASSET_DIR, SLOT_FILES, UPLOADABLE_SLOTS, isWhiteLabeled, resolveAsset, type Slot } from '../services/branding-assets.js'
export { findCustomAsset, findAsset, isWhiteLabeled, resolveAsset, brandingDir, brandName, findLogo, type Slot } from '../services/branding-assets.js'

function escapeXml(v: string): string {
  return v.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string))
}

/** Generated favicon for a white-labeled install with no icon of its own:
 * the brand's first letter on its accent — never the default mark. */
export function monogramSvg(name: string, accent: string, fg: string): string {
  const letter = escapeXml((name.trim()[0] || '•').toUpperCase())
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="7" fill="${escapeXml(accent)}"/>`
    + `<text x="16" y="22" text-anchor="middle" font-family="system-ui,sans-serif" font-size="18" font-weight="700" fill="${escapeXml(fg)}">${letter}</text></svg>`
}

/** The CSS custom properties the client's applyBrandTokens() sets on <html>
 * (hooks/useBranding.ts brandTokenVars) — the same shared function. */
export function brandTokenCssVars(tokens: BrandTokens): Record<string, string> {
  return brandCssVars(tokens)
}

const HEX = /^#[0-9a-fA-F]{3,8}$/

/** An inline `<style>` carrying the install's resolved accent tokens. `html:root`
 * outranks index.css's `:root` default, so the first paint already uses the
 * install's accent instead of flashing the shipped one until /api/branding
 * answers (obj 900803). Only hex values are emitted — nothing else can reach CSS. */
export function brandTokenStyle(env: NodeJS.ProcessEnv = process.env): string {
  const vars = Object.entries(brandTokenCssVars(resolveBrandTokens(env)))
    .filter(([, v]) => HEX.test(v))
    .map(([k, v]) => `${k}:${v}`)
    .join(';')
  return `<style id="brand-tokens">html:root{${vars}}</style>`
}

/** Injects the install's brand name, favicon, accent tokens, web manifest and
 * apple-touch-icon into index.html, so even the first paint (before JS) shows
 * the client's brand, not the default (obj 900543, obj 900803). */
export function renderBrandedIndex(html: string, env: NodeJS.ProcessEnv = process.env): string {
  const name = escapeXml(resolveBrandName(env))
  const head = [
    brandTokenStyle(env),
    // use-credentials (obj 901869): a manifest is fetched WITHOUT cookies by
    // default, so behind Cloudflare Access it hit the login page and the app
    // was not installable. With it, the same signed-in cookies go along.
    '<link rel="manifest" href="/api/branding/manifest.webmanifest" crossorigin="use-credentials" />',
    '<link rel="apple-touch-icon" href="/api/branding/apple-touch-icon" />',
    `<meta name="apple-mobile-web-app-title" content="${name}" />`,
  ].join('\n    ')
  return html
    .replace(/<title>[^<]*<\/title>/, `<title>${name}</title>`)
    .replace(/<link rel="icon"[^>]*>/, '<link rel="icon" href="/api/branding/favicon" />')
    .replace(/<style id="brand-tokens">[^<]*<\/style>\s*/g, '')
    .replace(/<link rel="(?:manifest|apple-touch-icon)"[^>]*>\s*/g, '')
    .replace(/<meta name="apple-mobile-web-app-title"[^>]*>\s*/g, '')
    .replace(/<\/head>/, `  ${head}\n  </head>`)
}

/** Width x height of a PNG file, read from its IHDR chunk; null if not a PNG. */
export function pngSize(file: string): { width: number; height: number } | null {
  try {
    const fd = fs.openSync(file, 'r')
    try {
      const b = Buffer.alloc(24)
      if (fs.readSync(fd, b, 0, 24, 0) < 24) return null
      if (b.readUInt32BE(0) !== 0x89504e47 || b.toString('ascii', 12, 16) !== 'IHDR') return null
      return { width: b.readUInt32BE(16), height: b.readUInt32BE(20) }
    } finally {
      fs.closeSync(fd)
    }
  } catch {
    return null
  }
}

/**
 * Raster app icons shipped for the un-branded install (obj 901869). iPhone
 * ignores an SVG home-screen icon (it shows a screenshot of the page instead)
 * and Android wants 192/512 PNGs plus a maskable one. They are PNG renders of
 * the "O" mark in the shipped wordmark.svg (mobile/scripts/render-assets.mjs,
 * obj 902377), so a white-labeled install never gets them (obj 900543):
 * there the uploaded icon is used, and a PNG upload is what makes iPhone happy.
 */
export const DEFAULT_APP_ICONS = {
  'apple-touch-icon': { file: 'apple-touch-icon.png', sizes: '180x180' },
  '192': { file: 'app-icon-192.png', sizes: '192x192' },
  '512': { file: 'app-icon-512.png', sizes: '512x512' },
  maskable: { file: 'app-icon-maskable-512.png', sizes: '512x512' },
} as const
export type DefaultAppIcon = keyof typeof DEFAULT_APP_ICONS

/** The shipped raster app icon, or null on a white-labeled install / missing file. */
export function defaultAppIcon(which: DefaultAppIcon, env: NodeJS.ProcessEnv = process.env, dataDir: string = brandingDataDir(env)): string | null {
  if (isWhiteLabeled(env, dataDir)) return null
  const file = path.join(DEFAULT_ASSET_DIR, DEFAULT_APP_ICONS[which].file)
  return fs.existsSync(file) ? file : null
}

/** Shortest name a home screen shows without cutting a word in half. */
export function shortAppName(name: string): string {
  if (name.length <= 12) return name
  const cut = name.slice(0, 13).lastIndexOf(' ')
  return (cut > 0 ? name.slice(0, cut) : name.slice(0, 12)).trim()
}

type ManifestIcon = { src: string; type: string; purpose: string; sizes?: string }

/** Web app manifest built from the install's brand (name, accent, icon). */
export function brandManifest(env: NodeJS.ProcessEnv = process.env, dataDir: string = brandingDataDir(env)) {
  const name = resolveBrandName(env)
  const tokens = resolveBrandTokens(env)
  const icon = resolveAsset('icon', env, dataDir)
  let icons: ManifestIcon[]
  if (defaultAppIcon('apple-touch-icon', env, dataDir)) {
    // Un-branded install: the shipped PNG set (iPhone, Android, maskable).
    icons = [
      { src: '/api/branding/apple-touch-icon', type: 'image/png', purpose: 'any', sizes: DEFAULT_APP_ICONS['apple-touch-icon'].sizes },
      ...(['192', '512', 'maskable'] as const)
        .filter(k => defaultAppIcon(k, env, dataDir))
        .map(k => ({ src: `/api/branding/app-icon/${k}`, type: 'image/png', purpose: k === 'maskable' ? 'maskable' : 'any', sizes: DEFAULT_APP_ICONS[k].sizes })),
    ]
  } else if (icon && icon.type === 'image/png') {
    const size = pngSize(icon.file)
    icons = [{ src: '/api/branding/apple-touch-icon', type: 'image/png', purpose: 'any', ...(size ? { sizes: `${size.width}x${size.height}` } : {}) }]
  } else {
    icons = icon
      ? [{ src: '/api/branding/apple-touch-icon', type: icon.type, purpose: 'any', ...(icon.type === 'image/svg+xml' ? { sizes: 'any' } : {}) }]
      : [{ src: '/api/branding/apple-touch-icon', sizes: 'any', type: 'image/svg+xml', purpose: 'any' }]
  }
  return {
    id: '/',
    name,
    short_name: shortAppName(name),
    description: `${name}: bots, the board, settings and usage.`,
    // obj 902333: the launch goes through /api/pwa/start, a same-origin route
    // Cloudflare Access lets through, so a Home Screen app whose Access session
    // ran out reopens it HERE instead of being sent to <team>.cloudflareaccess.com
    // (which makes iPhone leave the app for Safari). It lands on `/`. `id` stays
    // '/' so an app installed before this is still the same app.
    start_url: PWA_START_PATH,
    scope: '/',
    display: 'standalone',
    theme_color: tokens.accent,
    background_color: '#ffffff',
    icons,
  }
}


const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 2 * 1024 * 1024 }, // 2MB — logos/icons, not photos
})

/** Asset URL carrying the file's mtime, so a fresh upload is never hidden by
 * the browser cache (served with max-age) — it shows on the next fetch. */
function assetUrl(slot: Slot, asset: { file: string }): string {
  let v = '0'
  try { v = String(Math.round(fs.statSync(asset.file).mtimeMs)) } catch { /* ignore */ }
  return `/api/branding/${slot}?v=${v}`
}

function urlFor(slot: Slot): string | null {
  const asset = resolveAsset(slot)
  return asset ? assetUrl(slot, asset) : null
}

function sendJson(_req: unknown, res: import('express').Response) {
  const tokens = resolveBrandTokens()
  res.setHeader('Cache-Control', 'no-cache')
  res.json({
    name: resolveBrandName(),
    logo_url: urlFor('wordmark'), // obj 719935 field name, kept
    wordmark_url: urlFor('wordmark'),
    wordmark_dark_url: urlFor('wordmark-dark'),
    icon_url: urlFor('icon'),
    // Calm logo kit (obj 902309): the mark on a dark background and the
    // stacked lockup. The client picks one per theme (pickLogo).
    icon_dark_url: urlFor('icon-dark'),
    stacked_url: urlFor('stacked'),
    stacked_dark_url: urlFor('stacked-dark'),
    favicon_url: urlFor('favicon') ?? '/api/branding/favicon',
    tokens,
    env_locked_fields: envLockedFields(),
    // Token fields set explicitly (env / config file); the rest are derived
    // from the accent or are the shipped defaults (obj 900750).
    explicit_token_fields: explicitTokenFields(),
    is_customized: isCustomized(),
    default_name: DEFAULT_BRAND_NAME,
    white_label: isWhiteLabeled(),
    powered_by: resolvePoweredBy(),
  })
}

const router = Router()

router.get('/', sendJson)

function serveAsset(slot: Slot) {
  return (_req: AuthRequest, res: import('express').Response) => {
    const asset = resolveAsset(slot)
    if (!asset && slot === 'favicon') {
      const t = resolveBrandTokens()
      res.setHeader('Content-Type', 'image/svg+xml')
      res.setHeader('Cache-Control', 'no-cache')
      res.send(monogramSvg(resolveBrandName(), t.accent, t.accentFg))
      return
    }
    if (!asset) {
      res.status(404).json({ error: `No ${slot} configured` })
      return
    }
    res.setHeader('Content-Type', asset.type)
    // An uploaded SVG must never run script in our origin.
    res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; sandbox")
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Cache-Control', 'public, max-age=300')
    fs.createReadStream(asset.file).pipe(res)
  }
}

router.get('/logo', serveAsset('wordmark')) // obj 719935 back-compat path
router.get('/wordmark', serveAsset('wordmark'))
router.get('/wordmark-dark', serveAsset('wordmark-dark'))
router.get('/icon', serveAsset('icon'))
router.get('/icon-dark', serveAsset('icon-dark'))
router.get('/stacked', serveAsset('stacked'))
router.get('/stacked-dark', serveAsset('stacked-dark'))
router.get('/favicon', serveAsset('favicon'))

// obj 900803: installable-app metadata from the install's own brand.
router.get('/manifest.webmanifest', (_req, res) => {
  res.setHeader('Content-Type', 'application/manifest+json')
  res.setHeader('Cache-Control', 'no-cache')
  res.send(JSON.stringify(brandManifest()))
})
// The install's icon (an upload, or the shipped icon on an un-branded install);
// a white-labeled install with no icon gets its generated monogram.
function sendPng(res: import('express').Response, file: string) {
  res.setHeader('Content-Type', 'image/png')
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('Cache-Control', 'public, max-age=300')
  fs.createReadStream(file).pipe(res)
}
router.get('/apple-touch-icon', (req: AuthRequest, res) => {
  // Un-branded install: the shipped 180px PNG (iPhone ignores an SVG touch icon).
  const shipped = defaultAppIcon('apple-touch-icon')
  if (shipped) return sendPng(res, shipped)
  if (resolveAsset('icon')) return serveAsset('icon')(req, res)
  const t = resolveBrandTokens()
  res.setHeader('Content-Type', 'image/svg+xml')
  res.setHeader('Cache-Control', 'no-cache')
  res.send(monogramSvg(resolveBrandName(), t.accent, t.accentFg))
})

// The rest of the shipped PNG set the manifest lists (obj 901869). 404 on a
// white-labeled install: its manifest never names these.
router.get('/app-icon/:which', (req, res) => {
  const which = req.params.which as DefaultAppIcon
  const file = which !== 'apple-touch-icon' && Object.hasOwn(DEFAULT_APP_ICONS, which) ? defaultAppIcon(which) : null
  if (!file) {
    res.status(404).json({ error: 'No app icon here' })
    return
  }
  sendPng(res, file)
})

// ── Admin: set brand name / accent tokens ──────────────────────────────────
router.post('/', requireAuth, requireAdmin, (req: AuthRequest, res) => {
  const body = req.body as { name?: string; tokens?: Record<string, string | null>; powered_by?: boolean }
  writeBrandingConfig({ name: body.name, tokens: body.tokens, powered_by: body.powered_by })
  sendJson(req, res)
})

router.post('/reset', requireAuth, requireAdmin, (req: AuthRequest, res) => {
  resetBrandingConfig()
  sendJson(req, res)
})

// ── Admin: upload a logo/icon/favicon file into the install's data dir ─────
router.post('/upload/:slot', requireAuth, requireAdmin, upload.single('file'), (req: AuthRequest, res) => {
  const slot = req.params.slot as Slot
  if (!UPLOADABLE_SLOTS.includes(slot)) {
    res.status(400).json({ error: `Unknown slot: ${slot}` })
    return
  }
  const file = req.file
  if (!file) {
    res.status(400).json({ error: 'No file uploaded' })
    return
  }
  // obj 902599: one writer for logo files (also used by the setup bot's
  // admin-confirmed branding_apply): type from the bytes, 2 MB, SVG sanitised.
  try {
    storeBrandLogo(slot, file.buffer)
  } catch (err) {
    if (err instanceof LogoStoreError) {
      res.status(400).json({ error: err.message })
      return
    }
    throw err
  }
  sendJson(req, res)
})

router.delete('/upload/:slot', requireAuth, requireAdmin, (req: AuthRequest, res) => {
  const slot = req.params.slot as Slot
  if (!UPLOADABLE_SLOTS.includes(slot)) {
    res.status(400).json({ error: `Unknown slot: ${slot}` })
    return
  }
  const dir = brandingDataDir()
  for (const [name] of SLOT_FILES[slot]) fs.rmSync(path.join(dir, name), { force: true })
  sendJson(req, res)
})

// ── obj 902599: branding previews made by the setup bot from a website ─────
// The bot's branding_from_website writes a proposal; the chat renders it from
// these routes and its Apply button calls /apply. Reading is admin-only; Apply
// needs an admin signed in in the browser (never an API key or a bot).

function proposalView(p: BrandingProposal) {
  return {
    ...p,
    logos: p.logos.map(l => ({ slot: l.slot, ext: l.ext, bytes: l.bytes, source: l.source, source_url: l.source_url, url: `/api/branding/proposals/${p.id}/asset/${l.slot}` })),
  }
}

function proposalError(res: import('express').Response, err: unknown): void {
  if (err instanceof BrandingProposalError) {
    res.status(err.status).json({ error: err.message, code: err.code })
    return
  }
  throw err
}

router.get('/proposals/:id', requireAuth, requireAdmin, (req: AuthRequest, res) => {
  try {
    res.setHeader('Cache-Control', 'no-cache')
    res.json(proposalView(readBrandingProposal(String(req.params.id))))
  } catch (err) {
    proposalError(res, err)
  }
})

router.get('/proposals/:id/asset/:slot', requireAuth, requireAdmin, (req: AuthRequest, res) => {
  try {
    const asset = proposalAsset(String(req.params.id), String(req.params.slot))
    if (!asset) {
      res.status(404).json({ error: 'No such logo in this preview' })
      return
    }
    res.setHeader('Content-Type', asset.type)
    res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; sandbox")
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Cache-Control', 'private, max-age=300')
    fs.createReadStream(asset.file).pipe(res)
  } catch (err) {
    proposalError(res, err)
  }
})

router.post('/proposals/:id/apply', requireAuth, requireAdmin, (req: AuthRequest, res) => {
  if (!isBrowserAdmin(req)) {
    res.status(403).json({ error: 'Only an admin signed in to the app in the browser can apply branding.', code: 'browser_admin_only' })
    return
  }
  const body = (req.body || {}) as { name?: unknown; accent?: unknown; logos?: unknown }
  try {
    const { proposal, applied } = applyBrandingProposal(String(req.params.id), {
      actor: `user:${req.user!.id}`,
      actorUserId: req.user!.id,
      via: 'POST /api/branding/proposals/:id/apply',
      choice: {
        ...(typeof body.name === 'string' ? { name: body.name } : {}),
        ...(typeof body.accent === 'string' ? { accent: body.accent } : {}),
        ...(Array.isArray(body.logos) ? { logos: body.logos.filter((x): x is string => typeof x === 'string') } : {}),
      },
    })
    res.json({ proposal: proposalView(proposal), applied })
  } catch (err) {
    proposalError(res, err)
  }
})

export default router
