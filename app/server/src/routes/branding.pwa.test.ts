/**
 * Installable app icons (obj 901869). iPhone ignores an SVG home-screen icon
 * and Android wants 192/512 PNGs plus a maskable one, so an un-branded install
 * gets the shipped PNG renders of the wordmark's O mark. A white-labeled install never gets
 * them (obj 900543): its manifest names its own uploaded icon, with the real
 * PNG size, or falls back to the SVG as before.
 */
import { describe, it, expect, afterEach } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { brandManifest, defaultAppIcon, pngSize, shortAppName, renderBrandedIndex, DEFAULT_APP_ICONS } from './branding.js'
import { resetBrandingConfig } from '../services/branding-config.js'

function tmpDataDir(extra: Record<string, string> = {}): { env: NodeJS.ProcessEnv; dir: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pwa-'))
  const env = { DB_PATH: path.join(root, 'cc.db'), ...extra } as NodeJS.ProcessEnv
  const dir = path.join(root, 'branding')
  fs.mkdirSync(dir, { recursive: true })
  return { env, dir }
}

/** A minimal PNG header: signature + IHDR with the given size. */
function pngHeader(width: number, height: number): Buffer {
  const b = Buffer.alloc(33)
  b.writeUInt32BE(0x89504e47, 0)
  b.writeUInt32BE(0x0d0a1a0a, 4)
  b.writeUInt32BE(13, 8)
  b.write('IHDR', 12, 'ascii')
  b.writeUInt32BE(width, 16)
  b.writeUInt32BE(height, 20)
  return b
}

describe('PWA icons (obj 901869)', () => {
  afterEach(() => resetBrandingConfig())

  it('ships every default PNG at the size its manifest entry claims', () => {
    const { env, dir } = tmpDataDir()
    for (const key of Object.keys(DEFAULT_APP_ICONS) as Array<keyof typeof DEFAULT_APP_ICONS>) {
      const file = defaultAppIcon(key, env, dir)
      expect(file, key).not.toBeNull()
      const size = pngSize(file as string)
      expect(size && `${size.width}x${size.height}`, key).toBe(DEFAULT_APP_ICONS[key].sizes)
    }
  })

  it('an un-branded install lists PNG icons for iPhone, Android and a maskable one', () => {
    const { env, dir } = tmpDataDir()
    const m = brandManifest(env, dir)
    expect(m.display).toBe('standalone')
    expect(m.start_url).toBe('/api/pwa/start')
    expect(m.id).toBe('/')
    expect(m.icons[0]).toMatchObject({ src: '/api/branding/apple-touch-icon', type: 'image/png', sizes: '180x180' })
    const sizes = m.icons.filter(i => i.type === 'image/png').map(i => i.sizes)
    expect(sizes).toEqual(expect.arrayContaining(['192x192', '512x512']))
    expect(m.icons.some(i => i.purpose === 'maskable')).toBe(true)
  })

  it('a white-labeled install never gets the shipped PNGs', () => {
    const { env, dir } = tmpDataDir({ OK_BRAND_NAME: 'Northwind' })
    for (const key of Object.keys(DEFAULT_APP_ICONS) as Array<keyof typeof DEFAULT_APP_ICONS>) {
      expect(defaultAppIcon(key, env, dir)).toBeNull()
    }
    const m = brandManifest(env, dir)
    expect(m.icons.every(i => !i.src.includes('/app-icon/'))).toBe(true)
    expect(m.icons[0]).toMatchObject({ src: '/api/branding/apple-touch-icon', type: 'image/svg+xml', sizes: 'any' })
  })

  it('an uploaded PNG icon is listed with its real size', () => {
    const { env, dir } = tmpDataDir()
    fs.writeFileSync(path.join(dir, 'icon.png'), pngHeader(640, 640))
    const m = brandManifest(env, dir)
    expect(m.icons).toEqual([{ src: '/api/branding/apple-touch-icon', type: 'image/png', purpose: 'any', sizes: '640x640' }])
  })

  it('pngSize refuses anything that is not a PNG', () => {
    const { dir } = tmpDataDir()
    const f = path.join(dir, 'x.png')
    fs.writeFileSync(f, '<svg/>')
    expect(pngSize(f)).toBeNull()
    expect(pngSize(path.join(dir, 'missing.png'))).toBeNull()
  })

  it('short_name cuts on a word, never mid-word', () => {
    expect(shortAppName('Operation Kit')).toBe('Operation')
    expect(shortAppName('Northwind')).toBe('Northwind')
    expect(shortAppName('Supercalifragilistic')).toBe('Supercalifra')
  })

  it('the manifest link sends the signed-in cookies (works behind Cloudflare Access)', () => {
    const out = renderBrandedIndex('<html><head><title>x</title><link rel="icon" href="/f" /></head></html>', {} as NodeJS.ProcessEnv)
    expect(out).toContain('<link rel="manifest" href="/api/branding/manifest.webmanifest" crossorigin="use-credentials" />')
  })

  it('index.html opens full screen from the home screen', () => {
    const html = fs.readFileSync(path.resolve(import.meta.dirname, '..', '..', '..', 'client', 'index.html'), 'utf8')
    expect(html).toContain('<meta name="apple-mobile-web-app-capable" content="yes" />')
    expect(html).toContain('<meta name="mobile-web-app-capable" content="yes" />')
  })

  // obj 902678: nothing on the web side may pin the app to one orientation or one
  // size. (The framed window on a foldable iPhone came from the SDK the native app
  // was built with; these keep the web side from ever becoming a second cause.)
  it('the manifest never locks the orientation', () => {
    const { env, dir } = tmpDataDir()
    expect(Object.keys(brandManifest(env, dir))).not.toContain('orientation')
  })

  it('the page fills the screen edge to edge and never blocks zoom', () => {
    const html = fs.readFileSync(path.resolve(import.meta.dirname, '..', '..', '..', 'client', 'index.html'), 'utf8')
    const viewport = /<meta name="viewport" content="([^"]*)"/.exec(html)?.[1] ?? ''
    expect(viewport).toContain('width=device-width')
    expect(viewport).toContain('viewport-fit=cover')
    expect(viewport).not.toMatch(/user-scalable|maximum-scale|minimum-scale/)
  })
})
