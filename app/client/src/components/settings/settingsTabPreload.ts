/**
 * Preload the code of each Settings tab (obj 902550).
 *
 * Every tab is its own lazy chunk (App.tsx, obj 700585). The router updates in a
 * transition, so the first click on a tab whose chunk was never fetched left the
 * old tab selected and its content on screen until the chunk arrived: the "first
 * switch is slow, later ones are instant" report. SettingsPage now fetches every
 * tab's chunk once the page is idle, and the hovered / focused / pressed tab at
 * once, so the click finds the code already loaded.
 *
 * The specifiers MUST stay identical to the `lazy(() => import(...))` lines in
 * App.tsx (same module = same chunk, and the browser only fetches it once);
 * settingsTabPreload.test.ts checks that every route has a loader here.
 */
export const SETTINGS_TAB_LOADERS: Record<string, () => Promise<unknown>> = {
  models: () => import('./SettingsSeats'),
  'api-mcp': () => import('../AccountSettings'),
  integrations: () => import('./SettingsConnectors'),
  secrets: () => import('./SettingsSecrets'),
  'phone-app': () => import('./SettingsPhoneApp'),
  workspaces: () => import('./SettingsOrg'),
  branding: () => import('./SettingsBranding'),
  email: () => import('./SettingsEmail'),
  notifications: () => import('./SettingsNotifications'),
  browser: () => import('./SettingsBrowser'),
  'knowledge-search': () => import('./SettingsKnowledgeSearch'),
  'full-auto': () => import('./SettingsFullAuto'),
}

const started = new Map<string, Promise<unknown>>()
const loaded = new Set<string>()

/** True once a tab's code has arrived, so switching to it cannot wait on the network. */
export function isSettingsTabLoaded(key: string): boolean {
  return loaded.has(key)
}

/** Start fetching one tab's code. Safe to call often: one fetch per tab, and a
    failed fetch (offline) is forgotten so the next hover tries again. */
export function preloadSettingsTab(key: string): Promise<unknown> | undefined {
  const load = SETTINGS_TAB_LOADERS[key]
  if (!load) return undefined
  let p = started.get(key)
  if (!p) {
    p = load().then(mod => {
      loaded.add(key)
      return mod
    }, err => {
      started.delete(key)
      throw err
    })
    // Nobody awaits an idle preload; a failure must not become an unhandled rejection.
    p.catch(() => {})
    started.set(key, p)
  }
  return p
}

type IdleWindow = Window & {
  requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number
  cancelIdleCallback?: (id: number) => void
}

/** Preload the given tabs once the browser is idle (a timer where there is no
    requestIdleCallback). Returns a cancel function for an effect cleanup. */
export function preloadSettingsTabsWhenIdle(keys: string[]): () => void {
  const w = window as IdleWindow
  const run = () => { for (const k of keys) void preloadSettingsTab(k)?.catch(() => {}) }
  if (w.requestIdleCallback) {
    const id = w.requestIdleCallback(run, { timeout: 1500 })
    return () => w.cancelIdleCallback?.(id)
  }
  const id = window.setTimeout(run, 200)
  return () => window.clearTimeout(id)
}

/** Test hook: forget which tabs were fetched. */
export function resetSettingsTabPreloads() {
  started.clear()
  loaded.clear()
}
