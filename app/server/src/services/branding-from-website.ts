/**
 * Branding from a company website (obj 902599).
 *
 * A fresh install's setup bot ({brand} Dev) is asked "here is my website, set up
 * my branding". This module does the reading and the writing, in two halves
 * with a person in between:
 *
 *   1. `proposeBrandingFromWebsite(url)` reads ONE public page through the
 *      SSRF-guarded fetch (the same guard web_fetch uses: private, loopback and
 *      metadata addresses are refused, every redirect hop is checked), picks out
 *      a product name, brand colours (theme-color, brand CSS variables, the most
 *      used non-grey colours) and logo / icon / favicon files, downloads those
 *      files (type checked by their bytes, 2 MB max, SVG sanitised) into a
 *      PROPOSAL folder, and returns a preview. Nothing the install shows changes.
 *   2. `applyBrandingProposal(id)` writes that proposal through the same code
 *      the Settings → Branding panel uses (`writeBrandingConfig`, the logo store),
 *      skipping and naming any env-locked field. It is only ever called after an
 *      admin confirmed: the Apply button on the preview card (admin, signed in in
 *      the browser) or the bot's `branding_apply` tool, which checks that the
 *      admin's confirming message came AFTER the preview (setup-tools.ts).
 *
 * Proposals live as files next to the uploaded logos
 * (`<data>/branding/proposals/<id>/`), so there is no table and no migration.
 * They expire after a day.
 */
import crypto from 'crypto'
import fs from 'fs'
import path from 'path'
import { createSafeFetch, type SafeFetch } from '../mcp-servers/safe-fetch.js'
import { getDb } from '../db/index.js'
import { recordSettingChange } from '../lib/setting-changes.js'
import {
  brandingDataDir,
  envLockedFields,
  resolveBrandName,
  resolveBrandTokens,
  writeBrandingConfig,
} from './branding-config.js'
import { UPLOADABLE_SLOTS, findCustomAsset, type Slot } from './branding-assets.js'
import { LogoStoreError, MAX_LOGO_BYTES, prepareLogo, storeBrandLogo, type LogoExt } from './branding-logo-store.js'

export const PROPOSAL_TTL_MS = 24 * 60 * 60 * 1000
const PAGE_MAX_BYTES = 3 * 1024 * 1024
const CSS_MAX_BYTES = 400 * 1024
const MAX_STYLESHEETS = 2
const FETCH_TIMEOUT_MS = 15_000
const USER_AGENT = 'Mozilla/5.0 (compatible; OperationKitBot/1.0; +https://operationkit.ai)'
const ID_RE = /^[a-f0-9]{16}$/

export class BrandingProposalError extends Error {
  constructor(message: string, readonly status = 400, readonly code = 'bad_request') {
    super(message)
  }
}

export interface ColorCandidate {
  hex: string
  /** Where it came from, in plain words ("theme-color", "CSS --brand-primary", "used 14 times in the page CSS"). */
  source: string
  score: number
}

export interface LogoCandidate {
  slot: Slot
  url: string
  /** Why this file was picked ("<link rel=apple-touch-icon>", "<img> with logo in its class"). */
  source: string
}

export interface ParsedBrand {
  name: string | null
  name_source: string | null
  colors: ColorCandidate[]
  logos: LogoCandidate[]
  stylesheets: string[]
  /** An inline <svg> marked as the logo (kept as text; sanitised before it is stored). */
  inline_logo_svg: string | null
}

export interface ProposalLogo {
  slot: Slot
  source_url: string
  source: string
  ext: LogoExt
  bytes: number
  file: string
}

export interface BrandingProposal {
  id: string
  url: string
  final_url: string
  created_at: string
  created_by_user_id: number | null
  created_by: string | null
  agent_slug: string | null
  /** The newest chat message id the person had sent when the preview was made; a confirmation must come after it. */
  after_message_id: number | null
  status: 'pending' | 'applied'
  applied_at?: string
  applied_by?: string
  applied?: AppliedSummary
  name: string | null
  name_source: string | null
  accent: string | null
  colors: ColorCandidate[]
  logos: ProposalLogo[]
  /** Logos found but not usable, and other things the person should know. */
  notes: string[]
  /** Fields set by the server's environment (OK_BRAND_*): Apply leaves them alone. */
  env_locked: string[]
  current: { name: string; accent: string; logos_set: Slot[] }
}

export interface AppliedSummary {
  name: string | null
  accent: string | null
  logos: Slot[]
  skipped_env_locked: string[]
  skipped: string[]
}

// ── HTML parsing (pure) ─────────────────────────────────────────────────────

const ENT: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'", '#x27': "'" }
function decode(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (ENT[e.toLowerCase()]) return ENT[e.toLowerCase()]
    if (e[0] === '#') {
      const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10)
      return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : m
    }
    return m
  })
}

/** Attributes of one tag, lower-cased names; values entity-decoded. */
export function tagAttrs(tag: string): Record<string, string> {
  const out: Record<string, string> = {}
  const re = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*(?:=\s*("([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g
  const inner = tag.replace(/^<\s*[a-zA-Z0-9:-]+/, '').replace(/\/?>$/, '')
  let m: RegExpExecArray | null
  while ((m = re.exec(inner))) {
    const name = m[1].toLowerCase()
    if (!(name in out)) out[name] = decode(m[3] ?? m[4] ?? m[5] ?? '')
  }
  return out
}

function tags(html: string, name: string): Array<Record<string, string>> {
  const re = new RegExp(`<${name}\\b[^>]*>`, 'gi')
  return [...html.matchAll(re)].map(m => tagAttrs(m[0]))
}

function absolute(href: string, base: string): string | null {
  const h = href.trim()
  if (!h || /^(javascript|data|mailto|tel):/i.test(h)) return null
  try {
    const u = new URL(h, base)
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.toString() : null
  } catch {
    return null
  }
}

/** #rgb / #rrggbb / rgb(r,g,b) → #rrggbb lower case; null for anything else (alpha forms, names). */
export function normalizeColor(raw: string): string | null {
  const v = raw.trim().toLowerCase()
  let m = /^#([0-9a-f]{3})$/.exec(v)
  if (m) return `#${m[1].split('').map(c => c + c).join('')}`
  m = /^#([0-9a-f]{6})$/.exec(v)
  if (m) return `#${m[1]}`
  m = /^rgba?\(\s*(\d{1,3})\s*[, ]\s*(\d{1,3})\s*[, ]\s*(\d{1,3})\s*(?:[,/]\s*(1|1\.0+|100%))?\s*\)$/.exec(v)
  if (m) {
    const parts = [m[1], m[2], m[3]].map(Number)
    if (parts.some(p => p > 255)) return null
    return `#${parts.map(p => p.toString(16).padStart(2, '0')).join('')}`
  }
  return null
}

/** Greys, near-white and near-black are page chrome, not a brand colour. */
export function isNeutral(hex: string): boolean {
  const n = parseInt(hex.slice(1), 16)
  const r = (n >> 16) & 255, g = (n >> 8) & 255, b = n & 255
  const max = Math.max(r, g, b), min = Math.min(r, g, b)
  const light = (max + min) / 2 / 255
  const sat = max === min ? 0 : (max - min) / (255 - Math.abs(max + min - 255))
  return sat < 0.18 || light > 0.94 || light < 0.08
}

const BRAND_VAR = /--([a-z0-9-]*(?:brand|primary|accent|theme|main|key)[a-z0-9-]*)\s*:\s*([^;}{]+)/gi
const COLOR_DECL = /(?:^|[;{\s])(?:color|background|background-color|fill|stroke|border-color|border-top-color|border-bottom-color)\s*:\s*([^;}{]+)/gi
const COLOR_TOKEN = /#[0-9a-f]{6}\b|#[0-9a-f]{3}\b|rgba?\([^)]*\)/gi

/** Colour candidates from theme meta + CSS text, best first. */
export function colorsFrom(html: string, css: string): ColorCandidate[] {
  const byHex = new Map<string, ColorCandidate>()
  const add = (hex: string | null, source: string, score: number) => {
    if (!hex || isNeutral(hex)) return
    const cur = byHex.get(hex)
    if (!cur) byHex.set(hex, { hex, source, score })
    else if (score > cur.score) byHex.set(hex, { hex, source, score: score + cur.score * 0.1 })
    else cur.score += score * 0.1
  }
  for (const meta of tags(html, 'meta')) {
    const key = (meta.name || meta.property || '').toLowerCase()
    if (key === 'theme-color') add(normalizeColor(meta.content || ''), 'theme-color in the page head', 1000)
    if (key === 'msapplication-tilecolor') add(normalizeColor(meta.content || ''), 'msapplication-TileColor in the page head', 600)
  }
  for (const m of css.matchAll(BRAND_VAR)) {
    for (const t of m[2].match(COLOR_TOKEN) ?? []) add(normalizeColor(t), `CSS variable --${m[1]}`, 300)
  }
  const counts = new Map<string, number>()
  for (const m of css.matchAll(COLOR_DECL)) {
    for (const t of m[1].match(COLOR_TOKEN) ?? []) {
      const hex = normalizeColor(t)
      if (hex && !isNeutral(hex)) counts.set(hex, (counts.get(hex) ?? 0) + 1)
    }
  }
  for (const [hex, n] of counts) add(hex, `used ${n} time${n === 1 ? '' : 's'} in the site's CSS`, Math.min(n, 50) * 4)
  return [...byHex.values()].sort((a, b) => b.score - a.score).slice(0, 6)
}

function siteNameFrom(html: string): { name: string | null; source: string | null } {
  const metas = tags(html, 'meta')
  const meta = (k: string) => metas.find(m => (m.property || m.name || '').toLowerCase() === k)?.content?.trim() || ''
  for (const [k, src] of [['og:site_name', 'og:site_name'], ['application-name', 'application-name'], ['apple-mobile-web-app-title', 'apple-mobile-web-app-title']] as const) {
    const v = meta(k)
    if (v) return { name: clean(v), source: src }
  }
  const t = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)
  if (t) {
    const title = decode(t[1]).replace(/\s+/g, ' ').trim()
    // "Acme | Home", "Home - Acme": the shortest side is usually the brand.
    const parts = title.split(/\s+[|\-–—:·•]\s+/).map(s => s.trim()).filter(Boolean)
    const pick = parts.length > 1 ? [...parts].sort((a, b) => a.length - b.length)[0] : parts[0]
    if (pick) return { name: clean(pick), source: 'the page title' }
  }
  return { name: null, source: null }
}

function clean(s: string): string {
  // eslint-disable-next-line no-control-regex
  return s.replace(/[\u0000-\u001f\u007f<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, 60)
}

function extOf(url: string): string {
  try { return path.extname(new URL(url).pathname).toLowerCase().replace('.', '') } catch { return '' }
}

/** Name, colour and logo candidates from one page's HTML (no network). */
export function parseBrandFromHtml(html: string, baseUrl: string, css = ''): ParsedBrand {
  const baseTag = tags(html, 'base')[0]?.href
  const base = (baseTag && absolute(baseTag, baseUrl)) || baseUrl
  const inlineCss = [...html.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)].map(m => m[1]).join('\n')
  const styleAttrs = [...html.matchAll(/\sstyle\s*=\s*"([^"]*)"/gi)].map(m => `{${m[1]}}`).join('\n')
  const { name, source: name_source } = siteNameFrom(html)
  const links = tags(html, 'link')
  const stylesheets = links
    .filter(l => /\bstylesheet\b/i.test(l.rel || '') && l.href)
    .map(l => absolute(l.href, base))
    .filter((u): u is string => !!u)
  const logos: LogoCandidate[] = []
  const push = (slot: Slot, url: string | null, source: string) => {
    if (url && !logos.some(l => l.slot === slot)) logos.push({ slot, url, source })
  }
  // Wordmark: an <img> that calls itself a logo (src, class, id or alt).
  for (const img of tags(html, 'img')) {
    const src = img.src || img['data-src'] || ''
    const hay = `${src} ${img.class || ''} ${img.id || ''} ${img.alt || ''}`.toLowerCase()
    if (!src || !/logo|brand/.test(hay)) continue
    if (!['svg', 'png', ''].includes(extOf(absolute(src, base) || ''))) continue
    push('wordmark', absolute(src, base), '<img> marked as the logo')
  }
  // Icon: the apple-touch-icon (a square PNG), else an SVG icon.
  const rels = (l: Record<string, string>) => (l.rel || '').toLowerCase().split(/\s+/)
  const sized = (l: Record<string, string>) => Number(/(\d+)x\d+/.exec(l.sizes || '')?.[1] || 0)
  const touch = links.filter(l => rels(l).some(r => r.startsWith('apple-touch-icon')) && l.href).sort((a, b) => sized(b) - sized(a))
  if (touch[0]) push('icon', absolute(touch[0].href, base), '<link rel=apple-touch-icon>')
  const icons = links.filter(l => rels(l).includes('icon') && l.href)
  const svgIcon = icons.find(l => (l.type || '').includes('svg') || extOf(l.href) === 'svg')
  if (svgIcon) push('icon', absolute(svgIcon.href, base), '<link rel=icon> (SVG)')
  const bigPng = icons.filter(l => (l.type || '').includes('png') || extOf(l.href) === 'png').sort((a, b) => sized(b) - sized(a))[0]
  if (bigPng && sized(bigPng) >= 96) push('icon', absolute(bigPng.href, base), '<link rel=icon> (large PNG)')
  // Favicon: the page's own icon link, else /favicon.ico.
  const fav = icons.find(l => ['ico', 'svg', 'png'].includes(extOf(l.href)) || /icon|svg|png/.test(l.type || '')) ?? icons[0]
  push('favicon', fav ? absolute(fav.href, base) : null, '<link rel=icon>')
  push('favicon', absolute('/favicon.ico', base), '/favicon.ico')
  // An inline <svg> that is the logo (common on modern sites).
  let inline_logo_svg: string | null = null
  for (const m of html.matchAll(/<svg\b[^>]*>[\s\S]*?<\/svg>/gi)) {
    const open = /<svg\b[^>]*>/i.exec(m[0])?.[0] ?? ''
    const a = tagAttrs(open)
    if (/logo|brand/i.test(`${a.class || ''} ${a.id || ''} ${a['aria-label'] || ''}`) && m[0].length < MAX_LOGO_BYTES) {
      inline_logo_svg = /xmlns=/.test(open) ? m[0] : m[0].replace(/<svg\b/i, '<svg xmlns="http://www.w3.org/2000/svg"')
      break
    }
  }
  return { name, name_source, colors: colorsFrom(html, `${inlineCss}\n${styleAttrs}\n${css}`), logos, stylesheets, inline_logo_svg }
}

// ── fetching ────────────────────────────────────────────────────────────────

export interface BrandingFetchDeps {
  /** MUST be SSRF-guarded in production; tests inject a stub. */
  fetch?: SafeFetch
  env?: NodeJS.ProcessEnv
  signal?: AbortSignal
  /** Where proposals are written (default: the install's branding data folder). */
  dataDir?: string
  now?: () => Date
}

let defaultFetch: SafeFetch | null = null
function fetcher(deps: BrandingFetchDeps): SafeFetch {
  if (deps.fetch) return deps.fetch
  if (deps.env) return createSafeFetch({ env: deps.env, allowHttp: true, timeoutMs: FETCH_TIMEOUT_MS, maxBodyBytes: PAGE_MAX_BYTES, maxRedirects: 5 })
  defaultFetch ??= createSafeFetch({ allowHttp: true, timeoutMs: FETCH_TIMEOUT_MS, maxBodyBytes: PAGE_MAX_BYTES, maxRedirects: 5 })
  return defaultFetch
}

function fetchError(url: string, err: unknown): BrandingProposalError {
  const msg = err instanceof Error ? err.message : String(err)
  if ((err as { code?: string })?.code === 'blocked_url') {
    const why = msg.replace(/;?\s*MCP servers must be on the public internet\.?/i, '').replace(/\s*Use the server's public https URL\.?/i, '').trim().replace(/\.$/, '')
    return new BrandingProposalError(`That address cannot be read: ${why}. Only public websites can be read.`, 400, 'blocked_url')
  }
  return new BrandingProposalError(`Could not read ${url}: ${msg}`.slice(0, 300), 502, 'fetch_failed')
}

async function getBytes(url: string, deps: BrandingFetchDeps, accept: string, max: number): Promise<{ buf: Buffer; finalUrl: string; status: number; type: string }> {
  let res: Response
  try {
    res = await fetcher(deps)(url, { headers: { 'User-Agent': USER_AGENT, Accept: accept }, signal: deps.signal })
  } catch (err) {
    throw fetchError(url, err)
  }
  const ab = await res.arrayBuffer().catch(err => { throw fetchError(url, err) })
  if (ab.byteLength > max) throw new BrandingProposalError(`${url} is larger than ${Math.round(max / 1024)} KB.`, 400, 'too_large')
  return { buf: Buffer.from(ab), finalUrl: res.url || url, status: res.status, type: (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase() }
}

export function normalizeWebsiteUrl(raw: unknown): string {
  let url = typeof raw === 'string' ? raw.trim() : ''
  if (!url) throw new BrandingProposalError('"url" is required: the company website, e.g. https://example.com.')
  if (!/^[a-z][a-z0-9+.-]*:/i.test(url)) url = `https://${url}`
  if (!/^https?:\/\//i.test(url)) throw new BrandingProposalError('Only http:// and https:// websites can be read.')
  try { return new URL(url).toString() } catch { throw new BrandingProposalError(`"${url}" is not a website address.`) }
}

function proposalsDir(dataDir: string): string {
  return path.join(dataDir, 'proposals')
}

function proposalDir(id: string, dataDir: string): string {
  if (!ID_RE.test(id)) throw new BrandingProposalError('Unknown branding proposal.', 404, 'not_found')
  return path.join(proposalsDir(dataDir), id)
}

function currentBranding(dataDir: string, env?: NodeJS.ProcessEnv) {
  return {
    name: resolveBrandName(env),
    accent: resolveBrandTokens(env).accent,
    logos_set: UPLOADABLE_SLOTS.filter(s => !!findCustomAsset(s, dataDir)),
  }
}

/** Drop proposals older than a day (best effort). */
function pruneOld(dataDir: string, now: Date): void {
  let entries: string[] = []
  try { entries = fs.readdirSync(proposalsDir(dataDir)) } catch { return }
  for (const e of entries) {
    if (!ID_RE.test(e)) continue
    try {
      const st = fs.statSync(path.join(proposalsDir(dataDir), e))
      if (now.getTime() - st.mtimeMs > PROPOSAL_TTL_MS * 2) fs.rmSync(path.join(proposalsDir(dataDir), e), { recursive: true, force: true })
    } catch { /* ignore */ }
  }
}

export interface ProposeInput {
  url: unknown
  userId?: number | null
  username?: string | null
  agentSlug?: string | null
  afterMessageId?: number | null
}

/** Read the website and write a proposal folder. Changes nothing the install shows. */
export async function proposeBrandingFromWebsite(input: ProposeInput, deps: BrandingFetchDeps = {}): Promise<BrandingProposal> {
  const url = normalizeWebsiteUrl(input.url)
  const dataDir = deps.dataDir ?? brandingDataDir(deps.env)
  const now = (deps.now ?? (() => new Date()))()
  const page = await getBytes(url, deps, 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.5', PAGE_MAX_BYTES)
  if (page.status >= 400) throw new BrandingProposalError(`${url} answered HTTP ${page.status}.`, 502, 'fetch_failed')
  const html = page.buf.toString('utf8')
  if (!/<html|<head|<body|<title|<!doctype html/i.test(html.slice(0, 20_000))) {
    throw new BrandingProposalError(`${url} did not return a web page (got ${page.type || 'an unknown type'}).`, 400, 'not_html')
  }
  const first = parseBrandFromHtml(html, page.finalUrl)
  const notes: string[] = []
  // Read up to two of the site's own stylesheets for colours (same site only).
  let css = ''
  const host = new URL(page.finalUrl).hostname.replace(/^www\./, '')
  for (const sheet of first.stylesheets.filter(s => new URL(s).hostname.replace(/^www\./, '').endsWith(host)).slice(0, MAX_STYLESHEETS)) {
    try {
      const r = await getBytes(sheet, deps, 'text/css,*/*;q=0.1', CSS_MAX_BYTES)
      if (r.status < 400) css += `\n${r.buf.toString('utf8')}`
    } catch { /* colours from the page alone */ }
  }
  const parsed = css ? parseBrandFromHtml(html, page.finalUrl, css) : first

  const id = crypto.randomBytes(8).toString('hex')
  const dir = proposalDir(id, dataDir)
  fs.mkdirSync(dir, { recursive: true })
  const logos: ProposalLogo[] = []
  const keep = (slot: Slot, buf: Buffer, sourceUrl: string, source: string): boolean => {
    try {
      const { ext, data } = prepareLogo(slot, buf)
      const file = `${slot}.${ext}`
      fs.writeFileSync(path.join(dir, file), data)
      logos.push({ slot, source_url: sourceUrl, source, ext, bytes: data.length, file })
      return true
    } catch (err) {
      notes.push(`${slot}: ${sourceUrl} was not used (${err instanceof LogoStoreError ? err.message : 'unreadable'})`)
      return false
    }
  }
  for (const cand of parsed.logos) {
    if (logos.some(l => l.slot === cand.slot)) continue
    try {
      const r = await getBytes(cand.url, deps, 'image/svg+xml,image/png,image/x-icon,image/*;q=0.8', MAX_LOGO_BYTES)
      if (r.status >= 400) {
        if (cand.source !== '/favicon.ico') notes.push(`${cand.slot}: ${cand.url} answered HTTP ${r.status}`)
        continue
      }
      keep(cand.slot, r.buf, cand.url, cand.source)
    } catch (err) {
      notes.push(`${cand.slot}: ${cand.url} could not be read (${err instanceof Error ? err.message : String(err)})`.slice(0, 300))
    }
  }
  if (!logos.some(l => l.slot === 'wordmark') && parsed.inline_logo_svg) {
    keep('wordmark', Buffer.from(parsed.inline_logo_svg, 'utf8'), page.finalUrl, 'inline <svg> logo in the page')
  }
  // The favicon doubles as the icon when the site has no bigger one (SVG/PNG only).
  if (!logos.some(l => l.slot === 'icon')) {
    const fav = logos.find(l => l.slot === 'favicon' && l.ext !== 'ico')
    if (fav) keep('icon', fs.readFileSync(path.join(dir, fav.file)), fav.source_url, `${fav.source} (also used as the app icon)`)
  }
  if (!logos.some(l => l.slot === 'wordmark')) notes.push('No logo image was found on the page; upload one in Settings → Branding if you want a wordmark.')
  if (!parsed.colors.length) notes.push('No brand colour was found on the page; the current accent stays unless you pick one.')

  const proposal: BrandingProposal = {
    id,
    url,
    final_url: page.finalUrl,
    created_at: now.toISOString(),
    created_by_user_id: input.userId ?? null,
    created_by: input.username ?? null,
    agent_slug: input.agentSlug ?? null,
    after_message_id: input.afterMessageId ?? null,
    status: 'pending',
    name: parsed.name,
    name_source: parsed.name_source,
    accent: parsed.colors[0]?.hex ?? null,
    colors: parsed.colors,
    logos,
    notes,
    env_locked: envLockedFields(deps.env),
    current: currentBranding(dataDir, deps.env),
  }
  fs.writeFileSync(path.join(dir, 'proposal.json'), JSON.stringify(proposal, null, 2))
  pruneOld(dataDir, now)
  return proposal
}

export function readBrandingProposal(id: string, dataDir: string = brandingDataDir()): BrandingProposal {
  const dir = proposalDir(id, dataDir)
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, 'proposal.json'), 'utf8')) as BrandingProposal
  } catch {
    throw new BrandingProposalError('Unknown branding proposal.', 404, 'not_found')
  }
}

/** One proposed logo file (for the preview thumbnails). */
export function proposalAsset(id: string, slot: string, dataDir: string = brandingDataDir()): { file: string; type: string } | null {
  const p = readBrandingProposal(id, dataDir)
  const logo = p.logos.find(l => l.slot === slot)
  if (!logo) return null
  const type = logo.ext === 'svg' ? 'image/svg+xml' : logo.ext === 'png' ? 'image/png' : 'image/x-icon'
  return { file: path.join(proposalDir(id, dataDir), logo.file), type }
}

export interface ApplyChoice {
  /** Override the proposed name ('' = keep the current name). */
  name?: string | null
  /** Override the proposed accent (one of the swatches or any #rrggbb; '' = keep the current accent). */
  accent?: string | null
  /** Which logo slots to apply; default every proposed logo. */
  logos?: string[]
}

export interface ApplyInput {
  actor: string
  actorUserId: number | null
  via: string
  choice?: ApplyChoice
}

/**
 * Write a proposal to the install, through the same code the Branding panel
 * uses. The CALLER has already checked that an admin confirmed (route / tool).
 */
export function applyBrandingProposal(id: string, input: ApplyInput, opts: { dataDir?: string; env?: NodeJS.ProcessEnv; now?: () => Date } = {}): { proposal: BrandingProposal; applied: AppliedSummary } {
  const dataDir = opts.dataDir ?? brandingDataDir(opts.env)
  const env = opts.env ?? process.env
  const now = (opts.now ?? (() => new Date()))()
  const p = readBrandingProposal(id, dataDir)
  if (p.status === 'applied') throw new BrandingProposalError('This branding proposal was already applied. Ask for a new preview to change it again.', 409, 'already_applied')
  if (now.getTime() - Date.parse(p.created_at) > PROPOSAL_TTL_MS) {
    throw new BrandingProposalError('This preview is more than a day old. Ask the bot to read the website again.', 409, 'expired')
  }
  const choice = input.choice ?? {}
  const locked = new Set(envLockedFields(env))
  const skipped_env_locked: string[] = []
  const skipped: string[] = []

  const nameRaw = choice.name !== undefined ? choice.name : p.name
  const name = typeof nameRaw === 'string' ? clean(nameRaw) : ''
  const accentRaw = choice.accent !== undefined ? choice.accent : p.accent
  const accent = typeof accentRaw === 'string' && accentRaw.trim() ? normalizeColor(accentRaw) : null
  if (typeof accentRaw === 'string' && accentRaw.trim() && !accent) throw new BrandingProposalError(`"${accentRaw}" is not a colour like #1a73e8.`)

  const before = { name: resolveBrandName(env), accent: resolveBrandTokens(env).accent }
  const patch: Parameters<typeof writeBrandingConfig>[0] = {}
  if (name) {
    if (locked.has('name')) skipped_env_locked.push('name')
    else patch.name = name
  }
  if (accent) {
    if (locked.has('accent')) skipped_env_locked.push('accent')
    else {
      // The hover / pressed / text shades follow the new accent unless the server pins them.
      patch.tokens = { accent }
      for (const k of ['accentHover', 'accentPress', 'accentFg'] as const) if (!locked.has(k)) patch.tokens[k] = null
    }
  }
  if (patch.name !== undefined || patch.tokens) writeBrandingConfig(patch, env)

  const wanted = choice.logos ? new Set(choice.logos) : null
  const logos: Slot[] = []
  for (const l of p.logos) {
    if (wanted && !wanted.has(l.slot)) continue
    try {
      storeBrandLogo(l.slot, fs.readFileSync(path.join(proposalDir(id, dataDir), l.file)), dataDir)
      logos.push(l.slot)
    } catch (err) {
      skipped.push(`${l.slot}: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  const applied: AppliedSummary = {
    name: patch.name ?? null,
    accent: patch.tokens?.accent ?? null,
    logos,
    skipped_env_locked,
    skipped,
  }
  // Audit (obj 902181): the same setting-change log every admin settings route writes.
  try {
    const db = getDb()
    const reason = `branding proposal ${p.id} from ${p.final_url}`
    if (applied.name) recordSettingChange(db, { key: 'branding.name', oldValue: before.name, newValue: applied.name, actor: input.actor, actorUserId: input.actorUserId, via: input.via, reason })
    if (applied.accent) recordSettingChange(db, { key: 'branding.accent', oldValue: before.accent, newValue: applied.accent, actor: input.actor, actorUserId: input.actorUserId, via: input.via, reason })
    for (const s of logos) recordSettingChange(db, { key: `branding.logo.${s}`, oldValue: null, newValue: `uploaded from ${p.logos.find(l => l.slot === s)?.source_url ?? p.final_url}`, actor: input.actor, actorUserId: input.actorUserId, via: input.via, reason })
  } catch (err) {
    console.warn('[branding] could not record the change:', (err as Error).message)
  }
  console.log(`[branding] proposal ${p.id} applied by ${input.actor} via ${input.via}: name=${applied.name ? 'set' : 'kept'} accent=${applied.accent ?? 'kept'} logos=${logos.join(',') || 'none'}${skipped_env_locked.length ? ` env-locked=${skipped_env_locked.join(',')}` : ''}`)

  const next: BrandingProposal = { ...p, status: 'applied', applied_at: now.toISOString(), applied_by: input.actor, applied }
  fs.writeFileSync(path.join(proposalDir(id, dataDir), 'proposal.json'), JSON.stringify(next, null, 2))
  return { proposal: next, applied }
}
