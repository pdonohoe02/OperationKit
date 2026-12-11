import type { CSSProperties, MouseEvent, ReactNode } from 'react'
import { PanelLeftClose, PanelLeftOpen } from 'lucide-react'
import { cn } from './cn'
import { CalmIcon, type CalmIconName } from './icons'
import { FOCUS_RING } from './Button'
import { Tooltip } from './Tooltip'

/* ─────────────────────────────────────────────────────────
   Calm navigation (obj 902310): NavItem (Figma 31:197), Sidebar (32:356),
   TopBar (32:1239) and BottomTabs (32:1282). Presentation only: the app
   shell card wires them to routes, gates and live counts.

   Operator's rule (comment 10): sidebar text is the lighter grey
   (text-secondary), never black; plain grey lines (line-default), no tan
   border. The selected item lifts to text-primary on bg-hover; a count on
   "Needs you" is ORANGE (sig-needs).
   ───────────────────────────────────────────────────────── */

export interface NavEntry {
  key: string
  label: string
  icon: CalmIconName
  href?: string
  /** A count bubble; `needs` paints it orange, `review` quiet violet, `neutral` quiet grey. */
  count?: number
  countTone?: 'needs' | 'review' | 'neutral'
  /** Shorter label for the phone bottom tabs. */
  shortLabel?: string
  /** Accessible name when it says more than the label (e.g. "Needs you, 3 waiting"). */
  ariaLabel?: string
  /** Called on hover / focus / touch-down: warm the page before the click. */
  onPrefetch?: () => void
  /** A glyph drawn instead of the Calm icon (rows that have no Calm slot, e.g. System). */
  glyph?: ReactNode
}

function Count({ n, tone = 'neutral', floating = false }: { n: number; tone?: 'needs' | 'review' | 'neutral'; floating?: boolean }) {
  if (n <= 0) return null
  return (
    <span
      data-tone={tone}
      data-testid="nav-count"
      className={cn(
        'inline-grid h-[18px] min-w-[18px] place-items-center rounded-pill px-1 text-caption font-medium tabular',
        tone === 'needs'
          ? 'bg-sig-needs text-on-inverse'
          : tone === 'review'
            ? 'bg-sig-review-tint text-sig-review-text'
            : 'bg-inset text-secondary',
        floating && 'absolute -right-2 -top-1 ring-2 ring-[color:var(--bg-canvas)]',
      )}
    >
      {n > 99 ? '99+' : n}
    </span>
  )
}

/** One sidebar row: icon, label, optional count. A link when `href` is set. */
export function NavItem({
  label,
  icon,
  glyph,
  href,
  count,
  countTone,
  selected,
  disabled,
  onSelect,
  className,
  ariaLabel,
  onPrefetch,
  rail = false,
}: Omit<NavEntry, 'key' | 'shortLabel'> & {
  selected?: boolean
  disabled?: boolean
  onSelect?: (e: MouseEvent) => void
  className?: string
  /**
   * Icon only (the collapsed sidebar, obj 902359): the label stays for screen
   * readers, a tooltip names the row on hover and focus, and the count floats
   * on the icon so it is still seen.
   */
  rail?: boolean
}) {
  const cls = cn(
    'group relative flex h-8 w-full items-center gap-2.5 rounded-md px-2 text-label transition-colors duration-fast ease-out',
    rail && 'justify-center',
    selected ? 'bg-hover text-primary' : 'text-secondary hover:bg-hover hover:text-primary active:bg-inset',
    disabled && 'pointer-events-none text-disabled',
    FOCUS_RING,
    className,
  )
  const body = (
    <>
      <span className="relative inline-flex shrink-0">
        {glyph ?? <CalmIcon name={icon} className="shrink-0" />}
        {rail && typeof count === 'number' && (
          <span aria-hidden="true"><Count n={count} tone={countTone} floating /></span>
        )}
      </span>
      <span className={cn('min-w-0 flex-1 truncate text-left', rail && 'sr-only')}>{label}</span>
      {!rail && typeof count === 'number' && (
        <span aria-hidden="true" className="inline-flex">
          <Count n={count} tone={countTone} />
        </span>
      )}
    </>
  )
  const prefetch = onPrefetch ? { onPointerEnter: onPrefetch, onFocus: onPrefetch, onTouchStart: onPrefetch } : undefined
  const a11y = { 'aria-label': ariaLabel }
  const row = href && !disabled ? (
    <a href={href} aria-current={selected ? 'page' : undefined} onClick={onSelect} className={cls} {...a11y} {...prefetch}>
      {body}
    </a>
  ) : (
    <button type="button" aria-current={selected ? 'page' : undefined} disabled={disabled} onClick={onSelect} className={cls} {...a11y} {...prefetch}>
      {body}
    </button>
  )
  return rail ? <Tooltip content={ariaLabel ?? label} side="right" type="description" delay={300}>{row}</Tooltip> : row
}

/** The collapse / expand control at the top of the sidebar (obj 902359). */
export function SidebarToggle({ collapsed, onToggle, className }: { collapsed: boolean; onToggle: () => void; className?: string }) {
  const label = collapsed ? 'Expand sidebar' : 'Collapse sidebar'
  const Icon = collapsed ? PanelLeftOpen : PanelLeftClose
  return (
    <Tooltip content={label} side="right" type="description" delay={300}>
      <button
        type="button"
        onClick={onToggle}
        aria-label={label}
        aria-expanded={!collapsed}
        data-testid="sidebar-toggle"
        className={cn(
          'inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-tertiary transition-colors duration-fast hover:bg-hover hover:text-primary',
          FOCUS_RING,
          className,
        )}
      >
        <Icon aria-hidden="true" className="h-4 w-4" />
      </button>
    </Tooltip>
  )
}

/** A labelled group of extra sidebar rows (e.g. the admin pages). */
export interface SidebarSection {
  key: string
  /** Heading shown when expanded; screen readers get it either way. */
  label: string
  items: NavEntry[]
}

/** The desktop sidebar: brand, search, nav, and who/where at the foot. */
export function Sidebar({
  brand,
  items,
  activeKey,
  onNavigate,
  onSearch,
  searchHint,
  footer,
  className,
  label = 'Main',
  collapsed = false,
  onToggleCollapsed,
  top,
  sections,
  tools,
}: {
  brand: ReactNode
  items: NavEntry[]
  activeKey?: string
  /** Called on a nav click (the shell does client-side routing). */
  onNavigate?: (entry: NavEntry, e: MouseEvent) => void
  onSearch?: () => void
  /** Keyboard hint beside Search, e.g. "Ctrl K". */
  searchHint?: string
  /** The person + workspace row at the bottom. */
  footer?: ReactNode
  className?: string
  /** Accessible name of the nav landmark. */
  label?: string
  /** Icon-only rail (obj 902359). The shell owns the state and persists it. */
  collapsed?: boolean
  /** Shows the collapse / expand toggle beside the brand. */
  onToggleCollapsed?: () => void
  /** Under the brand, above Search (the workspace switcher). */
  top?: ReactNode
  /** Extra labelled groups under the main items (the admin pages). */
  sections?: SidebarSection[]
  /** Quiet controls just above the footer (usage, alerts, theme). */
  tools?: ReactNode
}) {
  const entry = (it: NavEntry) => (
    <li key={it.key}>
      <NavItem
        label={it.label}
        icon={it.icon}
        glyph={it.glyph}
        href={it.href}
        count={it.count}
        countTone={it.countTone}
        ariaLabel={it.ariaLabel}
        onPrefetch={it.onPrefetch}
        rail={collapsed}
        selected={it.key === activeKey}
        onSelect={onNavigate ? (e) => onNavigate(it, e) : undefined}
      />
    </li>
  )
  const search = onSearch && (
    <button
      type="button"
      onClick={onSearch}
      aria-label={collapsed ? 'Search' : undefined}
      className={cn(
        'mt-2 flex h-8 w-full items-center gap-2.5 rounded-md px-2 text-label text-secondary transition-colors duration-fast hover:bg-hover hover:text-primary',
        collapsed && 'justify-center',
        FOCUS_RING,
      )}
    >
      <CalmIcon name="search" className="shrink-0" />
      {!collapsed && <span className="flex-1 text-left">Search</span>}
      {searchHint && !collapsed && <kbd data-testid="palette-shortcut" className="font-mono text-mono text-tertiary">{searchHint}</kbd>}
    </button>
  )
  return (
    <nav
      aria-label={label}
      data-collapsed={collapsed ? 'true' : 'false'}
      style={{
        paddingTop: 'env(safe-area-inset-top, 0px)',
        paddingBottom: 'env(safe-area-inset-bottom, 0px)',
      }}
      className={cn(
        'ok-sidebar flex h-full shrink-0 flex-col border-r border-line-default bg-sidebar transition-[width] duration-fast ease-out motion-reduce:transition-none',
        collapsed ? 'w-14' : 'w-60',
        className,
      )}
    >
      {/* Inner frame keeps the short-landscape scrollport inside the top/bottom safe areas
          while <nav> paints the sidebar background edge-to-edge behind the status bar / home indicator (obj 902749). */}
      <div className="ok-sidebar-inner flex min-h-0 flex-1 flex-col px-2 py-3">
        <div className={cn('flex items-center', collapsed ? 'flex-col gap-1' : 'h-9 justify-between gap-2 px-2')}>
          <div className={cn('flex min-w-0 items-center', collapsed && 'h-9')}>{brand}</div>
          {onToggleCollapsed && <SidebarToggle collapsed={collapsed} onToggle={onToggleCollapsed} />}
        </div>
        {top && <div className="mt-2">{top}</div>}
        {search && (collapsed
          ? <Tooltip content={`Search${searchHint ? ` (${searchHint})` : ''}`} side="right" type="description" delay={300}>{search}</Tooltip>
          : search)}
        {/* The rows scroll on a short window so the tools and the person stay on screen. */}
        <div className="ok-sidebar-scroll -mx-2 mt-3 min-h-0 flex-1 overflow-y-auto px-2">
          <ul className="flex flex-col gap-0.5">{items.map(entry)}</ul>
          {sections?.filter(sec => sec.items.length > 0).map(sec => (
            <div key={sec.key} role="group" aria-label={sec.label} className="mt-4">
              {collapsed
                ? <div aria-hidden="true" className="mx-2 mb-2 border-t border-line-default" />
                : <div aria-hidden="true" className="mb-1 px-2 text-caption text-tertiary">{sec.label}</div>}
              <ul className="flex flex-col gap-0.5">{sec.items.map(entry)}</ul>
            </div>
          ))}
        </div>
        {tools && <div className="mt-2 border-t border-line-default pt-2">{tools}</div>}
        {footer && <div className={cn('border-t border-line-default pt-3', tools ? 'mt-2' : 'mt-auto')}>{footer}</div>}
      </div>
    </nav>
  )
}

/** The person + workspace row used at the foot of the Sidebar. */
export function SidebarFooter({ avatar, name, workspace, onClick }: { avatar: ReactNode; name: string; workspace?: string; onClick?: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn('flex w-full items-center gap-2.5 rounded-md px-2 py-1.5 text-left transition-colors duration-fast hover:bg-hover', FOCUS_RING)}
    >
      {avatar}
      <span className="min-w-0 flex-1">
        <span className="block truncate text-label text-secondary">{name}</span>
        {workspace && <span className="block truncate text-caption text-tertiary">{workspace}</span>}
      </span>
    </button>
  )
}

/** The page top bar: title on the left, page actions and the person on the right. */
export function TopBar({
  title,
  leading,
  actions,
  trailing,
  className,
}: {
  title: ReactNode
  /** A back button or menu toggle before the title (phone). */
  leading?: ReactNode
  actions?: ReactNode
  /** Usually the person's Avatar. */
  trailing?: ReactNode
  className?: string
}) {
  return (
    <header
      className={cn('flex h-14 shrink-0 items-center gap-3 border-b border-line-default bg-canvas px-4 sm:px-6', className)}
    >
      {leading}
      <h1 className="min-w-0 flex-1 truncate text-heading text-primary">{title}</h1>
      {actions && <div className="flex shrink-0 items-center gap-2">{actions}</div>}
      {trailing && <div className="shrink-0">{trailing}</div>}
    </header>
  )
}

/** The phone tab bar: icon over label, up to five tabs. */
/** The phone nav as a slim vertical rail in a foldable's camera strip (obj 902575,
    lib/edgeRail.ts): the same entries as BottomTabs, icon-only with their counts,
    each with its full label as the accessible name and the tooltip. Sits at the
    bottom of the strip, under the clock and battery that share it, within reach
    of the thumb. */
export function EdgeRailTabs({
  items,
  activeKey,
  onNavigate,
  side,
  width,
  inset = 0,
  spread = false,
  className,
  style,
  label = 'Main',
}: {
  items: NavEntry[]
  activeKey?: string
  onNavigate?: (entry: NavEntry, e: MouseEvent) => void
  side: 'left' | 'right'
  /** Rail width in CSS px (the strip, at least 52px; for short-landscape, inset + 52px). */
  width: number
  /** Outer bezel safe-area inset in CSS px (short-landscape notch / curved corners, obj 902749). */
  inset?: number
  /** obj 902678: spread the entries over the rail's whole height (a short landscape
      window with no clock or battery above them) instead of parking them at the bottom. */
  spread?: boolean
  className?: string
  style?: CSSProperties
  label?: string
}) {
  const safeSidePad = spread
    ? {
        [side === 'left' ? 'paddingLeft' : 'paddingRight']:
          inset > 0
            ? `max(env(safe-area-inset-${side}, 0px), ${inset}px)`
            : `env(safe-area-inset-${side}, 0px)`,
      }
    : {}
  return (
    <nav
      aria-label={label}
      data-testid="edge-rail"
      data-side={side}
      style={{
        width,
        [side]: 0,
        paddingTop: spread ? 'calc(0.5rem + env(safe-area-inset-top, 0px))' : 'env(safe-area-inset-top, 0px)',
        paddingBottom: 'calc(0.5rem + env(safe-area-inset-bottom, 0px))',
        ...safeSidePad,
        ...style,
      }}
      data-spread={spread ? 'true' : undefined}
      className={cn(
        'fixed bottom-0 top-0 z-40 flex flex-col items-center bg-canvas',
        spread ? 'justify-center' : 'justify-end',
        side === 'right' ? 'border-l border-line-default' : 'border-r border-line-default',
        className,
      )}
    >
      <div className={cn('flex flex-col items-center', spread ? 'min-h-0 w-full flex-1 justify-evenly' : 'gap-1')}>
      {items.map((it) => {
        const selected = it.key === activeKey
        const name = it.ariaLabel ?? it.label
        const cls = cn(
          'relative flex h-12 w-11 items-center justify-center rounded-md transition-colors duration-fast',
          selected ? 'bg-hover text-primary' : 'text-secondary hover:bg-hover hover:text-primary',
          FOCUS_RING,
        )
        const body = (
          <span className="relative">
            <CalmIcon name={it.icon} size="lg" />
            {typeof it.count === 'number' && <span aria-hidden="true"><Count n={it.count} tone={it.countTone} floating /></span>}
          </span>
        )
        const prefetch = it.onPrefetch ? { onPointerEnter: it.onPrefetch, onFocus: it.onPrefetch, onTouchStart: it.onPrefetch } : undefined
        return it.href ? (
          <a key={it.key} href={it.href} title={it.label} aria-current={selected ? 'page' : undefined} aria-label={name} onClick={onNavigate ? (e) => onNavigate(it, e) : undefined} className={cls} {...prefetch}>
            {body}
          </a>
        ) : (
          <button key={it.key} type="button" title={it.label} aria-current={selected ? 'page' : undefined} aria-label={name} onClick={onNavigate ? (e) => onNavigate(it, e) : undefined} className={cls} {...prefetch}>
            {body}
          </button>
        )
      })}
      </div>
    </nav>
  )
}

export function BottomTabs({
  items,
  activeKey,
  onNavigate,
  className,
  style,
  label = 'Main',
}: {
  items: NavEntry[]
  activeKey?: string
  onNavigate?: (entry: NavEntry, e: MouseEvent) => void
  className?: string
  /** Inline style (the shell passes the safe-area insets). */
  style?: CSSProperties
  /** Accessible name of the nav landmark. */
  label?: string
}) {
  return (
    <nav
      aria-label={label}
      style={style}
      className={cn('w-full border-t border-line-default bg-canvas pb-[env(safe-area-inset-bottom)]', className)}
    >
      <div className="flex h-14 items-stretch">
      {items.map((it) => {
        const selected = it.key === activeKey
        const cls = cn(
          'flex min-w-0 flex-1 flex-col items-center justify-center gap-1 text-caption transition-colors duration-fast',
          selected ? 'font-medium text-primary' : 'text-secondary hover:text-primary',
          FOCUS_RING,
        )
        const body = (
          <>
            <span className="relative">
              <CalmIcon name={it.icon} size="lg" />
              {typeof it.count === 'number' && <span aria-hidden="true"><Count n={it.count} tone={it.countTone} floating /></span>}
            </span>
            <span className="max-w-full truncate">{it.shortLabel ?? it.label}</span>
          </>
        )
        const prefetch = it.onPrefetch ? { onPointerEnter: it.onPrefetch, onFocus: it.onPrefetch, onTouchStart: it.onPrefetch } : undefined
        return it.href ? (
          <a key={it.key} href={it.href} aria-current={selected ? 'page' : undefined} aria-label={it.ariaLabel} onClick={onNavigate ? (e) => onNavigate(it, e) : undefined} className={cls} {...prefetch}>
            {body}
          </a>
        ) : (
          <button key={it.key} type="button" aria-current={selected ? 'page' : undefined} aria-label={it.ariaLabel} onClick={onNavigate ? (e) => onNavigate(it, e) : undefined} className={cls} {...prefetch}>
            {body}
          </button>
        )
      })}
      </div>
    </nav>
  )
}
