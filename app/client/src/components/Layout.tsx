import { useState, useEffect, useMemo, useRef, type ReactNode, type MouseEvent as ReactMouseEvent } from 'react'
import { Moon, Sun } from 'lucide-react'
import { useBoardTheme } from '../preview/BoardShell'
import { useBranding } from '../hooks/useBranding'
import { BrandLogo } from './BrandLogo'
import { useAuth } from '../context/AuthContext'
import { useNavigate } from '../context/nav'
import { useWorkspaces, invalidateWorkspacesCache } from '../hooks/useWorkspaces'
import { api } from '../lib/api'
import { OrgSwitcher } from './OrgSwitcher'
import type { Workspace } from '@operationkit/shared'
import { CommandPalette } from './lazy-overlays'
import { AlertBell } from './AlertBell'
import { useNeedsYouCount } from './decisions/NeedsYouBadge'
import { NeedsYouLiveSocket } from './decisions/NeedsYouLiveSocket'
import { displayName } from './decisions/home-view'
import { useLoopsSummary } from './loops/loops-api'
import { UsageChip } from './UsageChip'
import { AlertsFeedProvider } from '../hooks/useAlertsFeed'
import { TodayUsageProvider } from '../hooks/useTodayUsage'
import { NavIcon, type NavIconName } from './nav-icons'
import { BottomTabs, EdgeRailTabs, type NavEntry } from './ui/Navigation'
import { AppSidebar } from './AppSidebar'
import { useSidebarCollapsed } from '../hooks/useSidebarCollapsed'
import { Avatar } from './ui/Avatar'
import { CalmIcon, type CalmIconName } from './ui/icons'
import { IconButton } from './ui/Button'
import { commandPaletteShortcut } from '../lib/platform'
import { Menu, MenuContent, MenuGroup, MenuGroupLabel, MenuItem, MenuSeparator, MenuTrigger } from './ui/Menu'
import { useOnScreenKeyboard, ZOOM_SCALE_EPSILON } from '../hooks/useOnScreenKeyboard'
import { prefetchContext } from './contextPrefetch'
import { SYSTEM_ROUTE, LEGACY_SYSTEM_ROUTES, AGENTS_ROUTE, JOBS_ROUTE, LOOPS_ROUTE, FEED_ROUTE, NEEDS_YOU_ROUTE, agentsTabRoute } from '../lib/routes'
import { SAFE_BOTTOM, SAFE_TOP, SHELL_SIDE_INSETS } from '../lib/safeArea'
import { RAIL_MIN_PX, useEdgeRail } from '../lib/edgeRail'

interface LayoutProps {
  children: ReactNode
  /** Selected workspace slugs. An empty array means "All Workspaces". */
  selectedWorkspaces: Workspace[]
  onWorkspacesChange: (ws: Workspace[]) => void
  /**
   * Page-scroll mode (obj 900680): the DOCUMENT scrolls instead of <main>.
   * The shell grows with its content, both top bars stick to the top, and
   * <main> no longer clips. Routes opt in through usesPageScroll() in
   * lib/routes.ts. Off = the fixed-height shell the board needs.
   */
  pageScroll?: boolean
}

/* ─────────────────────────────────────────────────────────────────────────
   Navigation IA — Calm app shell (obj 902311, Figma Sidebar 32:356, Top bar
   32:1239, Bottom tabs 32:1282). Builds on Sprint 4a (obj 900495).
   ----------------------------------------------------------------------------
     • NAV_ITEMS — one model, three renderings:
         desktop  ONE left SIDEBAR (obj 902359, AppSidebar): brand + collapse
                  toggle, workspace switcher, Search, the nav, the admin pages,
                  usage, alerts, theme, and the person (Log out). Collapsed =
                  icons with tooltips; the choice is saved per browser.
         desktop  a slim TITLE BAR over the page: the page title only. Page
                  actions stay in each page's own header.
         phone    a minimal top bar + the BOTTOM TABS (the `phone` items).
       Order (Figma): Needs you · Agents · Board · Loops · Memory · Automations ·
       Settings. Needs you carries the ORANGE count of decisions waiting (Operator,
       comment 9). Sidebar text is the lighter grey, plain grey lines (comment 10).
       The Loops slot is card 8's page (every loop; obj 902222, renamed from
       Feed in B1 obj 902846, itself a rename from Loops in obj 902316), shown
       only while settings.loops_enabled is on.
       Labels: Context → Memory (the URL stays /knowledge, a bookmark).
     • The phone avatar menu: the `account` rows (Settings for everyone, then
       System and Bot setup for global admins), Automations (admins; no room in
       the five bottom tabs), "Jump to page or card" and Log out. On desktop
       those rows are plain sidebar rows (System and Bot setup under Admin).

   The unfinished surfaces (Contacts, Strategies, Development, Notes, Status,
   the old project Feed) were removed in obj 900543; their old URLs redirect to
   the board (REMOVED_ROUTES in lib/routes.ts). /feed is the Loops page
   (obj 902316, labelled Loops since B1 obj 902846), a different page that took
   the free URL.
   ───────────────────────────────────────────────────────────────────────── */

type NavGate = 'admin' | 'loops'

interface NavItem {
  href: string
  label: string
  /** Shorter label for the 390px bottom bar, where the tabs share the width. */
  shortLabel?: string
  /** The Calm icon, or `navIcon` for a page with no Calm slot (System, Bot setup). */
  icon?: CalmIconName
  navIcon?: NavIconName
  aliases: string[]
  gate?: NavGate
  /** 'admin' rows sit under the sidebar's Admin heading (global admins only). */
  section?: 'admin'
  /** A count bubble: 'needs' = decisions waiting (orange), 'loops' = loops that need the person (grey). */
  badge?: 'needs' | 'loops'
  /** Shown in the phone bottom tabs (max five). */
  phone?: boolean
  /** Also a row of the phone avatar menu (the phone has no sidebar). */
  account?: boolean
}

export const NAV_ITEMS: NavItem[] = [
  // The home of the Calm redesign: every decision waiting on the person, plus loops to close.
  { href: NEEDS_YOU_ROUTE, label: 'Needs you', icon: 'needs-you', aliases: [], badge: 'needs', phone: true },
  // Talking to a bot. The href stays /chat (obj 900327).
  { href: '/chat', label: 'Agents', icon: 'bots', aliases: [], phone: true },
  { href: '/', label: 'Board', icon: 'board', aliases: ['/archive'], phone: true },
  // obj 902222, renamed Feed in obj 902316, then Loops in B1 obj 902846 (Calm redesign 8/9):
  // every loop, decisions pinned. Only while loops are on (the API answers 403 loops_disabled
  // until settings.loops_enabled='1'). /loops redirects here and a loop's page (/loops/<id>)
  // lights this entry up.
  { href: FEED_ROUTE, label: 'Loops', icon: 'loops', aliases: [LOOPS_ROUTE], gate: 'loops', badge: 'loops', phone: true },
  // obj 900675 named it Context; the Calm design calls it Memory. URL unchanged.
  { href: '/knowledge', label: 'Memory', icon: 'memory', aliases: ['/docs'], phone: true },
  // obj 900675 named it Workflows; B1 obj 902846 renamed it Automations (the /jobs page's
  // own tabs are Scheduled tasks | Workflows | System).
  { href: JOBS_ROUTE, label: 'Automations', icon: 'workflows', aliases: [], gate: 'admin' },
  { href: '/settings', label: 'Settings', icon: 'settings', aliases: [], account: true },
  // obj 902359: these two were the avatar menu's admin rows; on desktop they are sidebar rows now.
  { href: SYSTEM_ROUTE, label: 'System', navIcon: 'dashboard', aliases: [...LEGACY_SYSTEM_ROUTES], gate: 'admin', section: 'admin', account: true },
  { href: AGENTS_ROUTE, label: 'Agent setup', navIcon: 'system', aliases: ['/agent-templates'], gate: 'admin', section: 'admin', account: true },
]


interface PaletteEntry {
  label: string
  keywords?: string[]
  onSelect: () => void
}

/** Extra words a palette row answers to — old names and close synonyms. */
const PALETTE_KEYWORDS: Record<string, string[]> = {
  '/chat': ['bots', 'chat', 'assistant', 'sessions'],
  '/': ['cards', 'kanban', 'home'],
  '/knowledge': ['context', 'knowledge base', 'docs', 'notes', 'wiki'],
  [NEEDS_YOU_ROUTE]: ['decisions', 'approvals', 'home', 'inbox'],
  [FEED_ROUTE]: ['loops', 'feed', 'projects', 'goals', 'sign off'],
  [JOBS_ROUTE]: ['jobs', 'routines', 'runs', 'workflows'],
  '/settings': ['preferences', 'models', 'api', 'mcp', 'branding'],
  [SYSTEM_ROUTE]: ['health', 'status', 'usage', 'spend', 'cost'],
  [AGENTS_ROUTE]: ['agents', 'bots & skills', 'skills', 'registry'],
}

/** One row per label: the first one wins (the gated nav order). */
export function dedupePaletteItems<T extends { label: string }>(items: T[]): T[] {
  const seen = new Set<string>()
  return items.filter(i => {
    const k = i.label.toLowerCase()
    if (seen.has(k)) return false
    seen.add(k)
    return true
  })
}

/**
 * Pages that read the org selection, and so show the PHONE bar's org switcher
 * (obj 900666): the board family plus Knowledge, Loops, Jobs and Agent setup,
 * plus Needs you, the Agents chat and a loop's own page (B1 obj 902846: those
 * three also read the workspace selection — `/chat` filters per-bot loop
 * counts by workspace, `/needs-you` and a loop page scope to it too — but had
 * no switcher to change it on a phone). The desktop sidebar always shows it
 * (obj 902359).
 */
export function isOrgScopedPath(path: string): boolean {
  return path === '/' || path === '/archive'
    || /^\/w\/[\w-]+\/?$/.test(path)
    || /^\/o\/\d+\/?$/.test(path)
    || path === '/knowledge' || path.startsWith('/knowledge/')
    || path === FEED_ROUTE || path === LOOPS_ROUTE || path.startsWith(`${LOOPS_ROUTE}/`)
    || path === JOBS_ROUTE || path === AGENTS_ROUTE
    || path === NEEDS_YOU_ROUTE
    || path === '/chat' || path.startsWith('/chat/')
}

/** Visible height (keyboard open) under which the phone top bar also steps aside (obj 901376). */
const TIGHT_VISIBLE_PX = 520

/**
 * The top bar's title for a path: the nav page it belongs to, else the admin
 * page's own name, else the product name. Pages keep their own headings below.
 */
export function pageTitleFor(path: string, brandName: string): string {
  if (path === NEEDS_YOU_ROUTE) return 'Needs you'
  if (path === '/chat' || path.startsWith('/chat/')) return 'Agents'
  if (path === '/' || path === '/archive' || /^\/w\//.test(path) || /^\/o\//.test(path)) return 'Board'
  if (path === FEED_ROUTE || path === LOOPS_ROUTE) return 'Loops'
  // Figma 38:651 (phone) named a loop's page "Loop review" (obj 902317); B1
  // obj 902846 aligned it on "Loops", the same word as the nav and the list page.
  if (path.startsWith(`${LOOPS_ROUTE}/`)) return 'Loops'
  if (path === '/knowledge' || path.startsWith('/knowledge/')) return 'Memory'
  if (path === JOBS_ROUTE) return 'Automations'
  if (path === '/settings' || path.startsWith('/settings/')) return 'Settings'
  if (path === SYSTEM_ROUTE || (LEGACY_SYSTEM_ROUTES as readonly string[]).includes(path)) return 'System'
  if (path === AGENTS_ROUTE) return 'Agent setup'
  if (path === '/setup' || path.startsWith('/setup/')) return 'Setup'
  return brandName
}

export function Layout({ children, selectedWorkspaces, onWorkspacesChange, pageScroll = false }: LayoutProps) {
  const { user, logout } = useAuth()
  const navigate = useNavigate()
  const { workspaces: orgRecords, loading: orgsLoading, refresh: refreshOrgs, shortOf } = useWorkspaces()
  const currentPath = window.location.pathname
  // obj 901376: the phone keyboard covers the bottom of the layout viewport
  // without resizing it. While it is up the shell shrinks to the visible
  // height (fixed-height pages only; a page-scroll route scrolls the document
  // as before) and the bottom tab bar steps aside.
  const keyboard = useOnScreenKeyboard()
  const shellHeight = pageScroll ? null : keyboard.height
  const tightForTyping = shellHeight !== null && shellHeight < TIGHT_VISIBLE_PX
  const wasKeyboardActiveRef = useRef(false)
  useEffect(() => {
    if (pageScroll) {
      wasKeyboardActiveRef.current = false
      return
    }
    const vv = window.visualViewport
    const isZoomed = () => !!vv && vv.scale > ZOOM_SCALE_EPSILON
    const resetViewportScroll = () => {
      if (isZoomed()) return
      if (window.scrollX !== 0 || window.scrollY !== 0 || (vv && (vv.offsetTop !== 0 || vv.offsetLeft !== 0))) {
        window.scrollTo(0, 0)
      }
    }
    const keyboardActive = keyboard.open || shellHeight !== null
    if (!keyboardActive) {
      // obj 902808: when the mobile soft keyboard closes on iOS Safari /
      // WKWebView, the layout viewport can remain panned downward, pushing the
      // top bar off-screen and leaving a gap at the bottom. Restore (0, 0)
      // after keyboard dismissal unless the user intentionally pinch-zoomed.
      let raf = 0
      if (wasKeyboardActiveRef.current) {
        resetViewportScroll()
        raf = requestAnimationFrame(resetViewportScroll)
      }
      wasKeyboardActiveRef.current = false
      return () => { if (raf) cancelAnimationFrame(raf) }
    }
    wasKeyboardActiveRef.current = true
    // iOS Safari also pans the page up to reveal the focused field. The shell
    // already fits the visible area, so that pan only pushes the top bar off
    // screen: put the page back at the top whenever it happens (without
    // fighting intentional pinch-zoom).
    resetViewportScroll()
    vv?.addEventListener('scroll', resetViewportScroll)
    window.addEventListener('scroll', resetViewportScroll)
    return () => {
      vv?.removeEventListener('scroll', resetViewportScroll)
      window.removeEventListener('scroll', resetViewportScroll)
    }
  }, [pageScroll, keyboard.open, shellHeight])

  // Intercept plain left-clicks on nav anchors → in-app navigation (no reload).
  // Modified clicks (cmd/ctrl/shift/alt) and non-primary buttons fall through to
  // the real <a href> so middle/cmd-click still opens a new tab and URLs stay
  // shareable. Closes any open menus on a successful in-app nav.
  const onNavClick = (href: string) => (e: ReactMouseEvent<HTMLElement>) => {
    if (e.defaultPrevented) return
    if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return
    e.preventDefault()
    navigate(href)
    setUserMenu(null)
  }
  const isAdmin = user?.role === 'admin'
  const isSystemPath = currentPath === SYSTEM_ROUTE || (LEGACY_SYSTEM_ROUTES as readonly string[]).includes(currentPath)
  const { theme, toggleTheme } = useBoardTheme()
  const brandName = useBranding().name
  // The org switcher scopes the whole app (obj 900666). The desktop sidebar
  // always shows it (obj 902359: one steady nav); the phone bar shows it only on
  // pages that read the selection (board family, Knowledge, Feed, Jobs, Agents).
  const showWorkspace = isOrgScopedPath(currentPath)

  const canSeeSettings = useMemo(() => {
    if (isAdmin) return true
    return user?.workspaces?.some(w => w.role === 'admin') ?? false
  }, [isAdmin, user?.workspaces])

  // Loops (obj 902222) and Needs you (L-27 A5+C4(A)): both share the exact same
  // active workspace scope as Board & Feed (single selected workspace, else all).
  const activeWorkspace = user && selectedWorkspaces.length === 1 ? selectedWorkspaces[0] : undefined
  const { summary: loopSummary, enabled: loopsOn } = useLoopsSummary({
    workspace: activeWorkspace,
  })
  const loopsBadge = loopSummary?.needs_person ?? 0
  const loopsReadyToClose = loopSummary ? (loopSummary.closable_review ?? loopSummary.counts.review) : 0
  const loopsNeedsYou = loopSummary?.counts.needs_you ?? 0
  // True human blockers waiting on the person in active workspace (open decisions +
  // Needs access + blocking card asks + unstick_stage='person' loops, excluding Ready to close).
  const { count: needsCount, blockersCount: needsBlockersCount } = useNeedsYouCount({ workspace: activeWorkspace })
  const needsBadge = needsCount ?? 0

  // Apply permission gating once, against the single nav model.
  const gatePass = (item: NavItem) => {
    if (item.gate === 'admin') return isAdmin
    if (item.gate === 'loops') return loopsOn === true
    return true
  }

  const navItems = useMemo(
    () => NAV_ITEMS.filter(gatePass),
    // gatePass reads isAdmin and loopsOn.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [isAdmin, loopsOn]
  )
  const badgeOf = (item: NavItem): number => (item.badge === 'loops' ? loopsBadge : item.badge === 'needs' ? needsBadge : 0)
  const navLabel = (item: NavItem): string => {
    const n = badgeOf(item)
    if (n <= 0) return item.label
    if (item.badge === 'needs') {
      return needsBlockersCount > 0
        ? `${item.label}, ${n} item${n === 1 ? '' : 's'} waiting`
        : `${item.label}, ${n} decision${n === 1 ? '' : 's'} waiting`
    }
    if (loopsReadyToClose > 0 && loopsNeedsYou === 0) {
      return `${item.label}, ${loopsReadyToClose} ready to close`
    }
    return `${item.label}, ${n} need${n === 1 ? 's' : ''} you`
  }

  // Phone avatar menu rows the caller may see (already gated: System and Bot
  // setup are global admins only, the same gate they had under "More").
  const accountRows = useMemo(() => navItems.filter(i => i.account), [navItems])

  const isActive = (item: NavItem) => {
    if (item.href === '/') return currentPath === '/' || currentPath === '/archive' || /^\/w\//.test(currentPath) || /^\/o\//.test(currentPath)
    if (item.href === FEED_ROUTE) return currentPath === FEED_ROUTE || currentPath === LOOPS_ROUTE || currentPath.startsWith(`${LOOPS_ROUTE}/`)
    if (item.href === '/knowledge') return currentPath === '/knowledge' || currentPath.startsWith('/knowledge/') || item.aliases.includes(currentPath)
    return currentPath === item.href || currentPath.startsWith(item.href + '/') || item.aliases.includes(currentPath)
  }
  const activeItem = navItems.find(isActive)
  const menuActive = accountRows.some(isActive)

  const toEntry = (item: NavItem): NavEntry => ({
    key: item.href,
    href: item.href,
    label: item.label,
    shortLabel: item.shortLabel,
    icon: item.icon ?? 'more',
    glyph: item.navIcon ? <NavIcon name={item.navIcon} variant={isActive(item) ? 'solid' : 'outline'} className="h-4 w-4" /> : undefined,
    count: item.badge ? badgeOf(item) : undefined,
    countTone: item.badge === 'needs'
      ? 'needs'
      : (item.badge === 'loops' && loopsReadyToClose > 0 && loopsNeedsYou === 0 ? 'review' : 'neutral'),
    ariaLabel: badgeOf(item) > 0 ? navLabel(item) : undefined,
    // Memory (obj 900867): reaching for its link starts loading the page and its data.
    onPrefetch: item.href === '/knowledge' ? prefetchContext : undefined,
  })
  const sidebarEntries = useMemo(() => navItems.map(toEntry),
    // toEntry reads the badges and the path (the admin glyphs go solid when current).
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [navItems, loopsBadge, loopsReadyToClose, loopsNeedsYou, needsBadge, needsBlockersCount, currentPath])
  const sectionOf = (e: NavEntry) => navItems.find(i => i.href === e.key)?.section
  const mainEntries = useMemo(() => sidebarEntries.filter(e => !sectionOf(e)),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [sidebarEntries])
  const adminSections = useMemo(() => [{ key: 'admin', label: 'Admin', items: sidebarEntries.filter(e => sectionOf(e) === 'admin') }],
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [sidebarEntries])
  const phoneEntries = useMemo(() => sidebarEntries.filter(e => navItems.find(i => i.href === e.key)?.phone), [sidebarEntries, navItems])
  const onEntryNav = (entry: NavEntry, e: ReactMouseEvent) => onNavClick(entry.href ?? '/')(e as ReactMouseEvent<HTMLElement>)

  // Organizations this caller may switch between. Admins see every org; a
  // member only the ones they belong to.
  const orgChoices = useMemo(() => {
    const memberSlugs = new Set((user?.workspaces ?? []).map(w => w.workspace))
    return (orgRecords ?? [])
      .filter(w => isAdmin || memberSlugs.has(w.slug))
      .map(w => ({ slug: w.slug, label: w.name || w.slug, short: shortOf(w.slug) }))
    // shortOf reads orgRecords, which is already a dependency.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [orgRecords, isAdmin, user?.workspaces])
  // A member of exactly one org has nothing to switch to. Admins always get the
  // switcher — it is also where they create an organization (obj 900197 was
  // the bug where it vanished for an admin with a single org).
  const hideWorkspaceSelector = !isAdmin && orgChoices.length <= 1
  const createOrg = async (name: string, slug: string) => {
    await api.post('/admin/workspaces', { slug, name })
    // The roster is cached process-wide; drop it so the new org appears.
    invalidateWorkspacesCache()
    await refreshOrgs()
  }
  const orgSwitcherProps = {
    organizations: orgChoices,
    selected: selectedWorkspaces as string[],
    onChange: (next: string[]) => onWorkspacesChange(next as Workspace[]),
    canCreate: isAdmin,
    onCreate: createOrg,
    loading: orgsLoading,
  }
  // The workspace line under the person in the sidebar foot.
  const workspaceLine = selectedWorkspaces.length === 1
    ? (orgChoices.find(o => o.slug === selectedWorkspaces[0])?.label ?? selectedWorkspaces[0])
    : selectedWorkspaces.length > 1 ? `${selectedWorkspaces.length} workspaces` : 'All workspaces'

  // The phone avatar menu (desktop has the sidebar's account menu instead).
  const [userMenu, setUserMenu] = useState<'mobile' | null>(null)
  // obj 902359: the desktop sidebar's open / closed state, saved per browser.
  const [sidebarCollapsed, toggleSidebar] = useSidebarCollapsed()
  const [paletteOpen, setPaletteOpen] = useState(false)
  const paletteShortcut = useMemo(() => commandPaletteShortcut(), [])

  // ⌘K / Ctrl+K. A phone has no shortcut; it opens the palette from the
  // avatar menu instead (obj 901869).
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        setPaletteOpen(o => !o)
      }
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [])

  // ⌘K palette lists the full gated nav set: the nav, avatar menu, then a
  // few deep links. Plain names only (obj 900807): no URL paths on screen, and
  // each page once. Old names (Knowledge, Context, Jobs…) still match through keywords.
  const paletteItems = useMemo(() => {
    const items: PaletteEntry[] = navItems.map(n => ({
      label: n.label,
      keywords: PALETTE_KEYWORDS[n.href],
      onSelect: () => { navigate(n.href) },
    }))
    items.push({ label: 'Integrations', keywords: ['connectors', 'github', 'google'], onSelect: () => { navigate('/settings/integrations') } })
    // obj 902333: put the app on the phone Home Screen (and connect it).
    items.push({ label: 'Phone app', keywords: ['home screen', 'iphone', 'install', 'add to home screen'], onSelect: () => { navigate('/settings/phone-app') } })
    if (canSeeSettings) {
      items.push({ label: 'Secrets', keywords: ['keys', 'credentials'], onSelect: () => { navigate('/settings/secrets') } })
    }
    if (isAdmin) {
      items.push(
        { label: 'Setup', keywords: ['onboarding', 'checklist', 'first run', 'getting started'], onSelect: () => { navigate('/setup') } },
        { label: 'Workspace settings', keywords: ['users', 'members'], onSelect: () => { navigate('/settings/workspaces') } },
        { label: 'Agent templates', keywords: ['bot templates', 'starter', 'import'], onSelect: () => { navigate(agentsTabRoute('templates')) } },
        // obj 901869: one tap from the palette on a phone, where the Settings tab row scrolls.
        { label: 'Full Auto', keywords: ['auto merge', 'stop asking'], onSelect: () => { navigate('/settings/full-auto') } },
      )
    }
    return dedupePaletteItems(items)
  }, [navItems, canSeeSettings, isAdmin, navigate])

  // The phone avatar dropdown, on the UI SDK menu behavior (obj 900819):
  // arrows, typeahead, Escape, focus back to the avatar. Rows stay real links,
  // so Cmd/middle-click still opens a new tab. It also carries Automations
  // (admins; not one of the five bottom tabs) and the palette (obj 901869: no
  // keyboard shortcut on a phone). Desktop has all of these in the sidebar.
  // Opened a frame later so the closing menu's focus return does not steal it.
  const renderAccountMenu = (username: string) => {
    const rows = accountRows
    const workflows = navItems.find(i => i.href === JOBS_ROUTE)
    return (
      <MenuContent aria-label="Account" side="bottom" align="end" className="w-60">
        <MenuGroup>
          <MenuGroupLabel className="mb-1 border-b border-line-default px-2.5 pb-2">
            <span className="block text-label text-primary">{displayName(username)}</span>
            <span className="block truncate text-caption text-tertiary">{workspaceLine}</span>
          </MenuGroupLabel>
          {rows.map(item => {
            const active = isActive(item)
            return (
              <MenuItem
                key={item.href}
                value={item.href}
                label={item.label}
                current={active}
                icon={item.navIcon
                  ? <NavIcon name={item.navIcon} variant={active ? 'solid' : 'outline'} className="h-4 w-4" />
                  : <CalmIcon name={item.icon ?? 'more'} className="h-4 w-4" />}
                onSelect={() => navigate(item.href)}
                render={<a href={item.href} onClick={e => { if (e.button === 0 && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey) e.preventDefault() }} />}
              >
                {item.label}
              </MenuItem>
            )
          })}
          {workflows && (
            <MenuItem
              value="workflows"
              label={workflows.label}
              current={isActive(workflows)}
              icon={<CalmIcon name="workflows" className="h-4 w-4" />}
              onSelect={() => navigate(JOBS_ROUTE)}
            >
              {workflows.label}
            </MenuItem>
          )}
        </MenuGroup>
        <MenuItem
          value="jump"
          label="Jump to page or card"
          icon={<NavIcon name="search" className="h-4 w-4" />}
          onSelect={() => { requestAnimationFrame(() => setPaletteOpen(true)) }}
        >
          Jump to page or card
        </MenuItem>
        <MenuSeparator />
        <MenuItem value="logout" label="Log out" onSelect={() => logout()}>
          Log out
        </MenuItem>
      </MenuContent>
    )
  }

  // The phone bar's theme switch (the desktop one is in the sidebar).
  const themeButton = (
    <IconButton
      size="sm"
      label={theme === 'light' ? 'Switch to dark mode' : 'Switch to light mode'}
      onClick={toggleTheme}
      className="text-secondary"
    >
      {theme === 'light' ? <Moon className="h-4 w-4" /> : <Sun className="h-4 w-4" />}
    </IconButton>
  )
  const pageTitle = pageTitleFor(currentPath, brandName)
  // B1 (obj 902846): the desktop top bar used to print the page title a SECOND
  // time over every page's own PageHeader <h1> ("Feed" / "Feed", "Settings" /
  // "Settings", …). The Board and the Agents chat have no heading of their
  // own, so the top bar is still their one title; every other page already
  // shows it below, so the top bar shows nothing there.
  const topBarShowsTitle = currentPath === '/' || currentPath === '/archive' || /^\/w\//.test(currentPath) || /^\/o\//.test(currentPath)
    || currentPath === '/chat' || currentPath.startsWith('/chat/')
  // obj 902575: a foldable's outer screen with a camera strip down one side puts the
  // phone nav in that strip (EdgeRailTabs) instead of the bottom bar. The shell then
  // pads that side by the rail's width so the page never sits under it.
  const edgeRail = useEdgeRail()
  // Only the narrow camera-strip window needs the slimmer workspace switcher; the
  // short landscape one (obj 902678) is ~540px wide beside its rail.
  const stripRail = edgeRail?.reason === 'strip'
  const sideInsets = edgeRail
    ? { ...SHELL_SIDE_INSETS, [edgeRail.side === 'right' ? 'paddingRight' : 'paddingLeft']: `${edgeRail.width}px` }
    : SHELL_SIDE_INSETS

  return (
    // obj 902477 (F13): the sidebar and the phone bar each draw a bell and a
    // usage chip (CSS hides one set). These providers make them share ONE
    // /api/alerts poll and ONE /api/admin/accounts poll instead of two each.
    <AlertsFeedProvider enabled={!!user}>
    <TodayUsageProvider enabled={!!user && isAdmin}>
    {/* obj 902546: hear `decisions_changed` on a page with no socket of its own. */}
    {user && <NeedsYouLiveSocket />}
    {/* overflow-x-clip: platform-wide guarantee that no route can scroll the
        app shell horizontally or push the left sidebar off-screen (obj 902702).
        Unlike overflow-x-hidden, clip never creates a scroll container, so
        layout.scrollLeft stays 0 in both container and page-scroll modes and
        sticky top bars keep sticking to the viewport in page-scroll mode. */}
    <div
      data-scroll-mode={pageScroll ? 'page' : 'container'}
      data-keyboard={keyboard.open ? 'open' : undefined}
      data-phone-nav={edgeRail ? `rail-${edgeRail.side}` : undefined}
      className={pageScroll
        ? 'flex min-h-full w-full max-w-full overflow-x-clip bg-canvas'
        : 'flex h-full w-full max-w-full overflow-x-clip bg-canvas'}
      // obj 901376: with the phone keyboard up, the fixed-height shell is as
      // tall as the VISIBLE viewport, so a page's composer sits on the keyboard.
      // obj 902333: side insets for the notch / rounded corners in landscape
      // (index.html has viewport-fit=cover, so the page runs edge to edge).
      style={shellHeight !== null ? { ...sideInsets, height: shellHeight } : sideInsets}
    >
      {/* ── Desktop sidebar (Figma 32:356; obj 902359) ──
          The one navigation surface: brand + collapse toggle, workspace,
          Search (the ⌘K palette), the nav with the orange Needs you count,
          the admin pages, usage, alerts, theme, and the person. */}
      <AppSidebar
        collapsed={sidebarCollapsed}
        onToggleCollapsed={toggleSidebar}
        className={`hidden sm:flex ${pageScroll ? 'sticky top-0 h-dvh' : ''}`}
        brand={
          <a href="/" aria-label={`${brandName} home`} onClick={onNavClick('/')} className="flex min-w-0 items-center rounded-md">
            {sidebarCollapsed
              ? <BrandLogo theme={theme} size="sm" showName={false} allowWordmark={false} />
              : <BrandLogo theme={theme} size="sm" />}
          </a>
        }
        items={mainEntries}
        sections={adminSections}
        activeKey={activeItem?.href}
        onNavigate={onEntryNav}
        onSearch={() => setPaletteOpen(true)}
        searchHint={paletteShortcut}
        org={user && !hideWorkspaceSelector ? orgSwitcherProps : null}
        username={user?.username ?? null}
        workspaceLine={workspaceLine}
        isAdmin={isAdmin}
        usageActive={isSystemPath}
        onUsageClick={onNavClick(SYSTEM_ROUTE)}
        theme={theme}
        onToggleTheme={toggleTheme}
        onLogout={() => logout()}
      />

      <div className={pageScroll ? 'flex min-w-0 flex-1 flex-col overflow-x-clip' : 'flex min-h-0 min-w-0 flex-1 flex-col overflow-x-clip'}>
      {/* ── Desktop title bar ──
          Only the page title now (obj 902359): the workspace switcher, usage,
          alerts, theme and the account menu moved into the sidebar. Page
          actions (New, Archive, Workflow…) stay in each page's own header.
          B1 (obj 902846): most pages already print their own <h1> below this
          bar, so printing the SAME title here a second time (topBarShowsTitle
          false) would show it twice; only Board and Agents chat, which have
          no heading of their own, still show it here. */}
      <header
        data-testid="desktop-top-bar"
        className={`${pageScroll ? 'sticky top-0 z-30 ' : ''}hidden min-h-[calc(3rem+env(safe-area-inset-top))] shrink-0 items-center gap-3 border-b border-line-default bg-canvas px-4 sm:flex lg:px-6`}
        // obj 902333: an unfolded phone (or a tablet) is wide enough for this bar; keep it below the status bar.
        style={{ paddingTop: `${SAFE_TOP}` }}
      >
        {topBarShowsTitle && <h1 data-testid="top-bar-title" className="min-w-0 flex-1 truncate text-heading text-primary">{pageTitle}</h1>}
      </header>

      {/* ── Phone top bar (minimal) ── */}
      {/* obj 901376: on a short screen the keyboard leaves ~330px (iPhone, Safari
          bars showing). The page being typed in needs all of it, so this bar
          steps aside until the keyboard closes. obj 902781: container-queried so
          beside a 52px cover-screen rail (~291px bar) the Account avatar stays on-screen. */}
      <header className={`${pageScroll ? 'sticky top-0 z-30 ' : ''}${tightForTyping ? 'hidden' : 'block'} phone-top-bar-box shrink-0 border-b border-line-default bg-canvas pb-0.5 sm:hidden`}
        style={{ paddingTop: `calc(0.125rem + ${SAFE_TOP})` }}
      >
        <div className="phone-top-bar flex items-center justify-between gap-2 px-3">
        <a href="/" aria-label={`${brandName} home`} onClick={onNavClick('/')} className="flex shrink-0 items-center rounded-md">
          <BrandLogo theme={theme} size="sm" showName={false} allowWordmark={false} />
        </a>
        {showWorkspace && !hideWorkspaceSelector ? (
          // obj 901866: an admin's bar also carries the usage chip, so the
          // switcher gives up 2rem to keep the row inside 390px.
          // obj 902575 / 902781: beside the camera-strip rail the bar is ~291–298px, so keep it narrow enough for the Account avatar.
          <OrgSwitcher {...orgSwitcherProps} triggerClassName={`min-w-0 text-xs py-1 ${isAdmin ? (stripRail ? 'max-w-[5.25rem]' : 'max-w-[9rem]') : (stripRail ? 'max-w-[8rem]' : 'max-w-[11rem]')}`} />
        ) : (
          <span data-testid="phone-title" className="min-w-0 flex-1 truncate text-heading text-primary">{pageTitle}</span>
        )}

        {user && (
          <div className="phone-top-bar-tools flex shrink-0 items-center">
            <UsageChip enabled={isAdmin} compact className="mr-0.5" active={isSystemPath} onClick={onNavClick(SYSTEM_ROUTE)} />
            <AlertBell />
            {/* 44px tap target on the phone bar (obj 900807); IconButton is 44px below sm. */}
            {themeButton}
            <Menu open={userMenu === 'mobile'} onOpenChange={o => setUserMenu(o ? 'mobile' : null)}>
              <MenuTrigger
                aria-label="Account menu"
                // 44px tap target (obj 900807); the visible circle stays 28px.
                className="group flex h-11 w-11 items-center justify-center rounded-full outline-none focus-visible:ring-2 focus-visible:ring-accent-focus"
              >
                <span className={menuActive || userMenu === 'mobile' ? 'rounded-pill ring-2 ring-[color:var(--line-strong)]' : ''}>
                  <Avatar name={user.username} kind="person" size="sm" />
                </span>
              </MenuTrigger>
              {renderAccountMenu(user.username)}
            </Menu>
          </div>
        )}
        </div>
      </header>

      {/* ── Main content ── */}
      {/* obj 902749: keep bottom safe-area padding on edge-rail and sm:+ layouts too
          (not only phone bottom-tabs) so bottom composers and actions stay clear of
          the home indicator and curved corners on unfolded foldables and landscape
          phones. On desktop env(safe-area-inset-bottom) is 0px.
          obj 902781: when tightForTyping hides the phone top bar while typing on a
          short cover screen, preserve env(safe-area-inset-top) on <main> so the
          compact chat header never slides under the status bar / Dynamic Island. */}
      <main className={`min-w-0 flex-1 ${pageScroll ? 'overflow-x-clip ' : 'min-h-0 overflow-clip '}${tightForTyping ? 'pt-[env(safe-area-inset-top)] sm:pt-0 ' : ''}${keyboard.open ? '' : edgeRail ? 'pb-[env(safe-area-inset-bottom)] ' : 'pb-[calc(3.5rem+env(safe-area-inset-bottom))] '}${keyboard.open ? 'sm:pb-0' : 'sm:pb-[env(safe-area-inset-bottom)]'}`}>{children}</main>
      </div>

      {/* ── Phone bottom tabs (Figma 32:1282): Needs you, Agents, Board, Feed, Memory ── */}
      {/* obj 901376: gone while the phone keyboard is up — it was drawn half
          behind the keyboard and took room from the page; back when it closes. */}
      {edgeRail ? (
        // obj 902575: the same five entries, up the camera strip; it stays while the
        // keyboard is up (it is beside the page, not under the composer).
        // obj 902678: also on a short landscape phone window (a foldable's outer
        // screen on its side), spread over the rail's height.
        <EdgeRailTabs
          label="Primary"
          className="sm:hidden"
          items={phoneEntries}
          side={edgeRail.side}
          width={edgeRail.width}
          inset={edgeRail.reason === 'short-landscape' ? Math.max(0, edgeRail.width - RAIL_MIN_PX) : 0}
          spread={edgeRail.reason === 'short-landscape'}
          activeKey={activeItem?.href}
          onNavigate={onEntryNav}
        />
      ) : (
        <BottomTabs
          label="Primary"
          className={`fixed bottom-0 left-0 right-0 z-40 sm:hidden${keyboard.open ? ' hidden' : ''}`}
          items={phoneEntries}
          style={{ ...SHELL_SIDE_INSETS, paddingBottom: SAFE_BOTTOM }}
          activeKey={activeItem?.href}
          onNavigate={onEntryNav}
        />
      )}

      {/* ⌘K palette. Desktop: the shortcut or Search in the sidebar. Phone: the
          avatar menu's "Jump to page or card" row (obj 901869). */}
      <CommandPalette
        open={paletteOpen}
        onClose={() => setPaletteOpen(false)}
        items={paletteItems}
        onOpenCard={id => navigate(`/o/${id}`)}
      />
    </div>
    </TodayUsageProvider>
    </AlertsFeedProvider>
  )
}
