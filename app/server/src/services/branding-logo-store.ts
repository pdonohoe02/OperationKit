/**
 * Storing a brand logo file (obj 902599). ONE writer for the logo slots, used by
 * the Settings → Branding upload route and the setup bot's admin-confirmed
 * `branding_apply`, so both accept exactly the same files:
 *   - SVG, PNG or ICO only, 2 MB at most, the type checked by the file's own
 *     bytes (not by the name or a header the sender chose);
 *   - an SVG is sanitised first (scripts, event handlers, foreign objects and
 *     outside / javascript: links removed). The serve route also sends a
 *     sandboxing CSP, so this is a second wall, not the only one.
 */
import fs from 'fs'
import path from 'path'
import { brandingDataDir } from './branding-config.js'
import { SLOT_FILES, UPLOADABLE_SLOTS, type Slot } from './branding-assets.js'

export const MAX_LOGO_BYTES = 2 * 1024 * 1024

export type LogoExt = 'svg' | 'png' | 'ico'

export class LogoStoreError extends Error {
  readonly status = 400
}

/** The file type from its first bytes; null when it is none of SVG, PNG, ICO. */
export function sniffLogoType(buf: Buffer): LogoExt | null {
  if (buf.length >= 8 && buf.readUInt32BE(0) === 0x89504e47 && buf.readUInt32BE(4) === 0x0d0a1a0a) return 'png'
  if (buf.length >= 4 && buf[0] === 0 && buf[1] === 0 && buf[2] === 1 && buf[3] === 0) return 'ico'
  const head = buf.subarray(0, 4096).toString('utf8').replace(/^﻿/, '').trimStart()
  if (/^(<\?xml[^>]*>\s*)?(<!--[\s\S]*?-->\s*)*(<!DOCTYPE svg[^>]*>\s*)?<svg[\s>]/i.test(head)) return 'svg'
  return null
}

/**
 * Remove everything in an SVG that can run code or reach out: <script>,
 * <foreignObject>, <iframe>/<embed>/<object>, on* event attributes,
 * javascript:/data:text/html links, and href/xlink:href that leave the file.
 * Internal references (`#id`) and inline image data stay.
 */
export function sanitizeSvg(svg: string): string {
  let out = svg
  let prev: string
  do {
    prev = out
    out = out
      .replace(/<!DOCTYPE[^>[]*(\[[\s\S]*?\])?\s*>/gi, '')
      .replace(/<!ENTITY[\s\S]*?>/gi, '')
      .replace(/<(script|foreignObject|iframe|embed|object|handler|listener)\b[\s\S]*?<\/\1\s*>/gi, '')
      .replace(/<(script|foreignObject|iframe|embed|object|handler|listener)\b[^>]*\/?>/gi, '')
  } while (out !== prev)
  // Event handlers: onload="…", onclick='…', onerror=x
  out = out.replace(/\s+on[a-z]+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '')
  // Links: keep only in-document refs and inline raster images.
  out = out.replace(/\s+(xlink:href|href)\s*=\s*("([^"]*)"|'([^']*)'|([^\s>]+))/gi, (m, _attr: string, _q: string, a?: string, b?: string, c?: string) => {
    const v = (a ?? b ?? c ?? '').trim()
    if (v.startsWith('#')) return m
    if (/^data:image\/(png|jpe?g|gif|webp);base64,/i.test(v)) return m
    return ''
  })
  // CSS that pulls in outside content or runs script.
  out = out.replace(/@import[^;]*;?/gi, '').replace(/url\(\s*['"]?\s*(javascript|https?|\/\/)[^)]*\)/gi, 'none').replace(/expression\s*\(/gi, '(')
  return out
}

/** Bytes ready to write for a slot: type-checked, size-checked, SVG sanitised. */
export function prepareLogo(slot: Slot, buf: Buffer): { ext: LogoExt; data: Buffer } {
  if (!UPLOADABLE_SLOTS.includes(slot)) throw new LogoStoreError(`Unknown slot: ${slot}`)
  if (buf.length === 0) throw new LogoStoreError('The file is empty.')
  if (buf.length > MAX_LOGO_BYTES) throw new LogoStoreError('Logo files can be at most 2 MB.')
  const ext = sniffLogoType(buf)
  if (!ext) throw new LogoStoreError('Only SVG, PNG or ICO files are accepted.')
  // SLOT_FILES is what the serve side looks for: an .ico only counts as a favicon.
  if (!SLOT_FILES[slot].some(([name]) => name.endsWith(`.${ext}`))) {
    throw new LogoStoreError(`A ${ext.toUpperCase()} file cannot be used for ${slot}; use ${SLOT_FILES[slot].map(([n]) => n.split('.').pop()!.toUpperCase()).join(' or ')}.`)
  }
  const data = ext === 'svg' ? Buffer.from(sanitizeSvg(buf.toString('utf8')), 'utf8') : buf
  return { ext, data }
}

/** Write a logo into the install's branding folder (replacing any earlier file for that slot). */
export function storeBrandLogo(slot: Slot, buf: Buffer, dataDir: string = brandingDataDir()): { file: string; ext: LogoExt } {
  const { ext, data } = prepareLogo(slot, buf)
  fs.mkdirSync(dataDir, { recursive: true })
  // Clear any other extension previously uploaded for this slot (a stale file
  // would otherwise win findAsset's svg-before-png search order).
  for (const [name] of SLOT_FILES[slot]) fs.rmSync(path.join(dataDir, name), { force: true })
  const file = path.join(dataDir, `${slot}.${ext}`)
  fs.writeFileSync(file, data)
  return { file, ext }
}
