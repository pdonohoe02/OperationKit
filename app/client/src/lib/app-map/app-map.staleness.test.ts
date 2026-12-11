/**
 * obj 901493 — the app map chat bots read (`shared/app-map.generated.json`) must
 * match the client's real router, navigation and pages.
 *
 * The first test regenerates the map from the source and compares it with the
 * committed file, so adding, moving, renaming or removing a route, a tab or a
 * settings panel fails CI until `npm run gen:app-map --workspace=client` is run
 * and the new map is committed. The "catches a change" tests prove that guard
 * works by editing a COPY of the source.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ROUTE_NOTES, generateAppMap, renderAppMapFile } from './generate'
import type { AppMap } from '../../../../shared/app-map'

const SRC = join(__dirname, '..', '..')
const GENERATED = join(SRC, '..', '..', 'shared', 'app-map.generated.json')

const live = generateAppMap({ srcDir: SRC })
const page = (map: AppMap, path: string) => map.pages.find(p => p.path === path)

describe('app map: the committed file is current', () => {
  it('matches what the generator produces from the source', () => {
    const committed = readFileSync(GENERATED, 'utf8')
    const fresh = renderAppMapFile(live)
    expect(
      committed === fresh,
      'shared/app-map.generated.json is out of date: a route, tab or panel changed. Run `npm run gen:app-map --workspace=client` and commit the result.',
    ).toBe(true)
  })
})

describe('app map: what it says', () => {
  it('puts Queue auto-start under Automations > System, admin only, with the job time limit field', () => {
    const jobs = page(live, '/jobs')!
    expect(jobs.click_path).toEqual(['Automations'])
    expect(jobs.audience).toBe('admin')
    const panel = jobs.panels.find(p => p.name === 'Queue auto-start')!
    expect(panel.trail).toEqual(['System'])
    expect(panel.audience).toBe('admin')
    expect(panel.settings).toContain('Job time limit (minutes)')
    expect(jobs.tabs.find(t => t.label === 'Scheduled tasks')?.url).toBe('?view=tasks')
  })

  it('has no Settings > Platform page: the old URL is a redirect to Workflows', () => {
    expect(page(live, '/settings/platform')).toBeUndefined()
    expect(live.redirects).toContainEqual({ from: '/settings/platform', to: '/jobs#host-cron' })
    for (const p of live.pages) expect(p.click_path.join(' > ')).not.toMatch(/Platform/)
  })

  it('reads the Settings tabs and who sees them from SettingsPage', () => {
    // obj 902311: Settings is in the Calm sidebar now, so its tabs no longer start at the avatar menu.
    expect(page(live, '/settings/secrets')).toMatchObject({ click_path: ['Settings', 'Secrets'], audience: 'everyone' })
    expect(page(live, '/settings/branding')).toMatchObject({ click_path: ['Settings', 'Branding'], audience: 'admin' })
    const secrets = page(live, '/settings/secrets')!
    expect(secrets.tabs.map(t => `${t.label}:${t.audience}`)).toEqual(['Mine:everyone', 'Shared:admin', 'Test credentials:admin'])
  })

  it('reads the sidebar from Layout, admin rows included (obj 902359: no avatar menu)', () => {
    expect(page(live, '/')!.click_path).toEqual(['Board'])
    expect(page(live, '/chat')!.click_path).toEqual(['Agents'])
    expect(page(live, '/knowledge')!.click_path).toEqual(['Memory'])
    expect(page(live, '/needs-you')!.click_path).toEqual(['Needs you'])
    expect(page(live, '/agents')).toMatchObject({ click_path: ['Agent setup'], audience: 'admin' })
    expect(page(live, '/system')).toMatchObject({ click_path: ['System'], audience: 'admin' })
    expect(JSON.stringify(live)).not.toContain('Avatar menu')
  })

  it('every page says how to reach it', () => {
    for (const p of live.pages) {
      expect(p.click_path.length > 0 || !!p.how, `${p.path} has neither a menu path nor a ROUTE_NOTES entry`).toBe(true)
    }
  })

  it('every ROUTE_NOTES entry names a real page and real menu labels', () => {
    const menuLabels = new Set(live.pages.filter(p => !ROUTE_NOTES[p.path]?.click.length).flatMap(p => p.click_path))
    for (const [path, note] of Object.entries(ROUTE_NOTES)) {
      expect(page(live, path), `ROUTE_NOTES has ${path}, which is no longer a page`).toBeDefined()
      for (const label of note.click) expect(menuLabels.has(label), `ROUTE_NOTES ${path}: "${label}" is not a menu label`).toBe(true)
    }
  })

  it('no path is both a page and a redirect, and none is listed twice', () => {
    const paths = live.pages.map(p => p.path)
    expect(new Set(paths).size).toBe(paths.length)
    for (const r of live.redirects) expect(paths).not.toContain(r.from)
  })

  it('holds static text only: no values that look like credentials or addresses', () => {
    const text = JSON.stringify(live)
    expect(text).not.toMatch(/sk-[A-Za-z0-9]{16,}|cc_live_|ghp_[A-Za-z0-9]{10,}|[\w.+-]+@[\w-]+\.[a-z]{2,}/)
  })
})

// Each generateAppMap() walks the whole client tree (well under 1s here, a few times that on a
// loaded CI runner), so a test generates ONCE and renders that same map: calling the generator
// twice per test is what pushed "a new route" past vitest's 5s limit in CI (PR 1005).
describe('app map: the generator catches a change', () => {
  let copy: string
  const edit = (file: string, fn: (text: string) => string) => {
    const p = join(copy, file)
    const before = readFileSync(p, 'utf8')
    const after = fn(before)
    expect(after, `the edit to ${file} did not apply`).not.toBe(before)
    writeFileSync(p, after)
    return () => writeFileSync(p, before)
  }
  const regenerated = () => renderAppMapFile(generateAppMap({ srcDir: copy }))
  const committed = renderAppMapFile(live)

  beforeAll(() => {
    copy = mkdtempSync(join(tmpdir(), 'app-map-'))
    cpSync(SRC, copy, { recursive: true, filter: src => !/\.test\.tsx?$/.test(src) && !/[\\/](assets|fonts)$/.test(src) })
  })
  afterAll(() => rmSync(copy, { recursive: true, force: true }))

  // Each of these re-runs the full generator over a copied source tree (every
  // component under src/), so as the app grows this is genuinely slower than
  // vitest's 5s default on a loaded CI runner — not a bug in the generator.
  const GENERATOR_TIMEOUT = 30_000

  it('an untouched copy gives the same map', { timeout: GENERATOR_TIMEOUT }, () => {
    expect(regenerated()).toBe(committed)
  })

  it('a new route', { timeout: GENERATOR_TIMEOUT }, () => {
    const undo = edit('App.tsx', t => t.replace('<Route path="/login"', '<Route path="/billing" element={<SystemPage />} />\n          <Route path="/login"'))
    const map = generateAppMap({ srcDir: copy })
    expect(page(map, '/billing')).toBeDefined()
    expect(renderAppMapFile(map)).not.toBe(committed)
    undo()
  })

  it('a removed route', { timeout: GENERATOR_TIMEOUT }, () => {
    const undo = edit('App.tsx', t => t.replace('<Route path="knowledge-search" element={<SettingsKnowledgeSearch />} />', ''))
    const map = generateAppMap({ srcDir: copy })
    expect(page(map, '/settings/knowledge-search')).toBeUndefined()
    expect(renderAppMapFile(map)).not.toBe(committed)
    undo()
  })

  it('a panel moved to another tab', { timeout: GENERATOR_TIMEOUT }, () => {
    // Queue auto-start out of the System branch, above the Scheduled tasks | Workflows | System switch.
    const undo = edit('components/JobsBoard.tsx', t =>
      t.replace('{isAdmin && <QueueAutostartPanel />}', '')
        .replace("{view === 'workflows' ? (<>", "{isAdmin && <QueueAutostartPanel />}\n      {view === 'workflows' ? (<>"))
    const map = generateAppMap({ srcDir: copy })
    const panel = page(map, '/jobs')!.panels.find(p => p.name === 'Queue auto-start')!
    expect(panel.trail).toEqual([])
    expect(renderAppMapFile(map)).not.toBe(committed)
    undo()
  })

  it('a removed panel', { timeout: GENERATOR_TIMEOUT }, () => {
    const undo = edit('components/JobsBoard.tsx', t => t.replace('{isAdmin && <QueueAutostartPanel />}', ''))
    expect(page(generateAppMap({ srcDir: copy }), '/jobs')!.panels.find(p => p.name === 'Queue auto-start')).toBeUndefined()
    undo()
  })

  it('a renamed panel, a renamed setting and a renamed menu entry', { timeout: GENERATOR_TIMEOUT }, () => {
    const undo1 = edit('components/settings/QueueAutostartPanel.tsx', t => t.replace('>Queue auto-start</h3>', '>Auto-start</h3>').replace('>Job time limit (minutes)</label>', '>Time limit</label>'))
    const undo2 = edit('components/Layout.tsx', t => t.replace("label: 'Automations',", "label: 'Jobs & Automations',"))
    const jobs = page(generateAppMap({ srcDir: copy }), '/jobs')!
    expect(jobs.click_path).toEqual(['Jobs & Automations'])
    expect(jobs.panels.find(p => p.name === 'Auto-start')?.settings).toContain('Time limit')
    undo1(); undo2()
    expect(regenerated()).toBe(committed)
  })

  it('a new Settings tab', { timeout: GENERATOR_TIMEOUT }, () => {
    const undo1 = edit('App.tsx', t => t.replace('<Route path="email" element={<SettingsEmail />} />', '<Route path="email" element={<SettingsEmail />} />\n            <Route path="billing" element={<SettingsEmail />} />'))
    const undo2 = edit('components/settings/SettingsPage.tsx', t => t.replace("{ key: EMAIL, label: 'Email' },", "{ key: EMAIL, label: 'Email' },\n          { key: 'billing', label: 'Billing' },"))
    expect(page(generateAppMap({ srcDir: copy }), '/settings/billing')).toMatchObject({ click_path: ['Settings', 'Billing'], audience: 'admin' })
    undo1(); undo2()
  })
})
