/**
 * Route constants shared across navigation surfaces (obj 900495, Sprint 4a).
 *
 * One place to change a path that more than one surface links to, so sibling
 * sprints coordinate on a constant instead of a string scattered across files.
 */

/** The System page (formerly "Dashboard"): AI usage, spend, host stats. */
export const SYSTEM_ROUTE = '/system'

/** Old System URLs. Kept as redirects so bookmarks keep working. */
export const LEGACY_SYSTEM_ROUTES = ['/dashboard', '/costs'] as const

/**
 * The one place to manage agents AND skills (nav label "Agents & Skills").
 * Tabs are addressed with `?tab=`. Settings no longer has its own copy
 * (obj 900684): /settings/agents-skills redirects here.
 */
export const AGENTS_ROUTE = '/agents'
// One tab level (obj 900807): the registry's old inner Roster / Assignments /
// Skill graph tabs are top-level tabs now. 'registry' is the roster.
export const AGENTS_TABS = ['registry', 'assignments', 'graph', 'board', 'templates'] as const
export type AgentsTab = typeof AGENTS_TABS[number]
export const agentsTabRoute = (tab: AgentsTab) => `${AGENTS_ROUTE}?tab=${tab}`

/** Jobs, and the anchor of its host-cron section (was Settings → Platform). */
export const JOBS_ROUTE = '/jobs'
/**
 * The old org-wide Loops list (obj 902222). Since obj 902316 it redirects to the
 * Feed (FEED_ROUTE); a loop's own page stays at /loops/<id> (loopRoute).
 */
export const LOOPS_ROUTE = '/loops'
/** The Feed (obj 902316, Calm redesign 8/9): every loop, decisions pinned on top. A top-level nav item. */
export const FEED_ROUTE = '/feed'
/**
 * One loop open in the Feed, `/feed?loop=<id>` (obj 902414): below 1280px the
 * Feed drills in, the loop takes the page and the browser's Back returns to the
 * list where it was. A loop's own page stays at /loops/<id> (loopRoute).
 */
export const FEED_LOOP_PARAM = 'loop'
export function feedLoopRoute(id: number): string {
  return `${FEED_ROUTE}?${FEED_LOOP_PARAM}=${id}`
}
/**
 * The Feed's filters, `/feed?bot=<slug>&asked=me|<user id>` (obj 902675): in the
 * URL, so "Back to Feed" on a loop's page returns to the list as it was filtered.
 */
export const FEED_BOT_PARAM = 'bot'
export const FEED_ASKED_PARAM = 'asked'
/**
 * Where a loop page's "Back to Feed" goes: the Feed, with the filters it had when
 * the loop was opened from it (`feedSearch`, kept in the link's history state).
 * Only the two filter params are carried over; anything else is dropped.
 */
export function feedBackRoute(feedSearch?: unknown): string {
  if (typeof feedSearch !== 'string') return FEED_ROUTE
  const from = new URLSearchParams(feedSearch)
  const keep = new URLSearchParams()
  for (const key of [FEED_BOT_PARAM, FEED_ASKED_PARAM]) {
    const value = from.get(key)
    if (value) keep.set(key, value)
  }
  const q = keep.toString()
  return q ? `${FEED_ROUTE}?${q}` : FEED_ROUTE
}
/** The Needs you decision stack (obj 901084). */
export const NEEDS_YOU_ROUTE = '/needs-you'
/**
 * One decision open in Needs you, `/needs-you?decision=<id>` (obj 902375): the
 * open decision is in the URL, so a link opens it and the browser's Back
 * returns to the list.
 */
export const NEEDS_YOU_DECISION_PARAM = 'decision'
export function needsYouDecisionRoute(id: number): string {
  return `${NEEDS_YOU_ROUTE}?${NEEDS_YOU_DECISION_PARAM}=${id}`
}
/** The Calm shared components preview (obj 902310): every component in light, dark and Clay. */
export const COMPONENTS_PREVIEW_ROUTE = '/preview/components'

/**
 * One loop's page, `/loops/<id>` (obj 902223, docs/design/LOOPS.md §9.3). The
 * Feed at `/feed` (FEED_ROUTE) links here. Every link to a loop goes
 * through this helper.
 */
/**
 * True when `href` is exactly where the app already is, query and hash
 * included. Tapping "Needs you" on `/needs-you?decision=12` (or "Feed" on
 * `/feed?loop=42`) is NOT the same place: it goes back to the list.
 */
export function isCurrentHref(href: string, loc: { pathname: string; search: string; hash: string }): boolean {
  return href === loc.pathname + loc.search + loc.hash
}

export function loopRoute(id: number): string {
  return `/loops/${id}`
}
export const HOST_CRON_ANCHOR = 'host-cron'
export const HOST_CRON_ROUTE = `${JOBS_ROUTE}#${HOST_CRON_ANCHOR}`
/** Queue auto-start + Job time limit card on the Jobs page's Runs tab (obj 901490): /jobs#queue-auto-start. */
export const QUEUE_AUTOSTART_ANCHOR = 'queue-auto-start'
export const QUEUE_AUTOSTART_ROUTE = `${JOBS_ROUTE}#${QUEUE_AUTOSTART_ANCHOR}`

/**
 * Where AI accounts (subscription seats) are managed. Sprint 4b (obj 900496)
 * renamed Settings → Seats to Settings → Models; '/settings/seats' now
 * redirects here. Every link (the System page's included) follows this one
 * constant.
 */
export const MODELS_SETTINGS_ROUTE = '/settings/models'

/**
 * Routes that scroll the whole page instead of a nested inner scroller
 * (obj 900680). Settings used to scroll inside <main>, which cut off its
 * bottom (most visibly on mobile, where the browser bar never collapses
 * because the document itself never scrolls). App.tsx passes this to
 * Layout's pageScroll; the page uses <PageContainer scroll="page">.
 */
export const PAGE_SCROLL_PREFIXES: ReadonlyArray<string> = ['/settings']

export function usesPageScroll(pathname: string): boolean {
  return PAGE_SCROLL_PREFIXES.some(p => pathname === p || pathname.startsWith(`${p}/`))
}

/**
 * Old URLs → their new homes (obj 900495). App.tsx renders exactly this table
 * as `<Navigate replace>` routes, and routes.redirects.test.tsx drives it
 * through a real router, so the two cannot drift.
 */
export const LEGACY_REDIRECTS: ReadonlyArray<{ from: string; to: string }> = [
  { from: '/dashboard', to: SYSTEM_ROUTE },
  { from: '/costs', to: SYSTEM_ROUTE },
  { from: '/agent-templates', to: agentsTabRoute('templates') },
  { from: '/settings/agents', to: agentsTabRoute('registry') },
  // Settings → Agents & Skills was a second copy of the registry (obj 900684).
  { from: '/settings/agents-skills', to: agentsTabRoute('registry') },
  { from: '/settings/platform', to: HOST_CRON_ROUTE },
  // The org-wide Loops list became the Feed (obj 902316). Exact path only: /loops/<id> is a loop's page.
  { from: LOOPS_ROUTE, to: FEED_ROUTE },
]

/**
 * Unfinished surfaces removed in obj 900543: Feed, Strategies, Development,
 * Status and Contacts (Notes at /loops was removed too; /loops was the
 * Loops feed from obj 902222, and /feed is the new loops Feed since obj 902316,
 * so neither is on this list). Their pages are gone; old URLs (bookmarks,
 * links in old messages) redirect to the board ('/') instead of 404-ing, so a
 * stale link always lands somewhere useful. `/*` entries cover sub-paths such as
 * /strategy/12 and /development/DEV-4. routes.redirects.test.tsx drives every
 * entry through a real router.
 */
export const REMOVED_ROUTES: ReadonlyArray<string> = [
  '/strategies',
  '/strategy/*',
  '/development/*',
  '/feedback',
  '/status',
  '/contacts',
]

/**
 * The Bots page: /chat and /chat/<bot> (obj 900865). App.tsx gives all of
 * these ONE page-transition key, so picking another bot updates the page in
 * place instead of unmounting and refetching it.
 */
export function isChatPath(pathname: string): boolean {
  return pathname === '/chat' || pathname.startsWith('/chat/')
}

/**
 * The page-transition key App.tsx hands PageTransition, which REMOUNTS its
 * children whenever the key changes. So the key names a page, not a URL:
 * - every board path (/, /w/<ws>, /o/<id>, …) is 'board', so switching
 *   workspace keeps the board and its WebSocket;
 * - every /settings/* tab is 'settings';
 * - every /chat and /chat/<bot> is 'chat' (obj 900865). A per-URL key here
 *   unmounted the whole Bots page on each bot click — sidebar, bot-list fetch
 *   and fade-in included — which made a switch slow and left a blank pane.
 */
export function pageTransitionKey(pathname: string, isBoardPath: boolean): string {
  if (pathname === '/archive') return 'archive'
  if (isBoardPath) return 'board'
  if (pathname.startsWith('/settings')) return 'settings'
  if (isChatPath(pathname)) return 'chat'
  return pathname
}
