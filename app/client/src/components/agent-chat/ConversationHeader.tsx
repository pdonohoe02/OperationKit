import { useState } from 'react'
import { ChevronLeft, MoreHorizontal, PanelLeftClose, PanelLeftOpen } from 'lucide-react'
import { Button, IconButton, cn } from '../ui'
import { Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger } from '../ui/Menu'
import { AgentAvatar } from './ChatItems'
import { FullAccessBadge, fullAccessSentence } from './FullAccessBadge'
import { needsYouChipLabel, type ThreadSelection } from './bot-chat-panels'
import { friendlyModelName, type PanelRequest } from './chat-helpers'
import { PROVIDER_LABELS, type ChatAgentInfo, type ChatThread } from './types'

/* obj 902575: the header follows the width of the CHAT PANE, not the window (CSS
   container queries in index.css, `.bot-header-box`). The pane is the whole phone,
   a foldable's ~300px outer screen beside its nav rail, or ~470px beside the agent
   list on an unfolded foldable or a landscape tablet.
     below CHIPS_INLINE_PX  the chips ("1 needs you", "2 loops · 5 runs") get a row of their own;
     below NARROW_HEADER_PX Back is the chevron alone and Full access is its shield,
                            so the name keeps the room (never cut to one letter). */
export const NARROW_HEADER_PX = 480
export const CHIPS_INLINE_PX = 640
/** The name block never gets narrower than this (about ten letters at 16px). */
const NAME_MIN = 'min-w-[6.5rem]'

export interface ConversationHeaderProps {
  agent: ChatAgentInfo
  compact: boolean
  sheetOpen: boolean
  listCollapsed: boolean
  onToggleList?: () => void
  onBack: () => void
  needsYou: number
  readyForReview: number
  needsOpen: boolean
  onToggleNeeds: () => void
  workOpen: boolean
  workLabel: string
  loopsOn?: boolean | null
  onPanel: (next: PanelRequest, opts?: { replace?: boolean }) => void
  hasToolCatalog: boolean
  spokenSupported: boolean
  spokenOn: boolean
  onToggleSpoken: () => void
  infoOpen: boolean
  onToggleInfo: () => void
  threads: ChatThread[]
  onOpenSide: (t: ThreadSelection) => void
  canClear: boolean
  onClear: () => void
  /** obj 902772: filter the bot chat feed to unread reply threads only. */
  unreadThreadCount?: number
  unreadOnly?: boolean
  onToggleUnreadOnly?: () => void
}

export function ConversationHeader({
  agent,
  compact,
  sheetOpen,
  listCollapsed,
  onToggleList,
  onBack,
  needsYou,
  readyForReview,
  needsOpen,
  onToggleNeeds,
  workOpen,
  workLabel,
  loopsOn,
  onPanel,
  hasToolCatalog,
  spokenSupported,
  spokenOn,
  onToggleSpoken,
  infoOpen,
  onToggleInfo,
  threads,
  onOpenSide,
  canClear,
  onClear,
  unreadThreadCount = 0,
  unreadOnly = false,
  onToggleUnreadOnly,
}: ConversationHeaderProps) {
  const [moreOpen, setMoreOpen] = useState(false)
  const [nameOpen, setNameOpen] = useState(false)
  const answeredBy = `${PROVIDER_LABELS[agent.answered_by.id]}${agent.answered_by.model ? ` · ${friendlyModelName(agent.answered_by.model)}` : ''}`

  return (
    <div className="bot-header-box shrink-0">
    <header
      data-compact={compact ? 'true' : undefined}
      data-testid="bot-header"
      className={cn(
        'bot-header flex items-center gap-x-2 gap-y-1 border-b border-line-default bg-canvas px-2 sm:px-4',
        compact ? 'py-0.5' : 'py-2',
        sheetOpen && 'invisible',
      )}
    >
      {/* obj 902375: when the chat has the page (no list beside it), Back returns to the
          bot list. obj 902575: in a narrow pane it is the chevron alone, so the name keeps the room. */}
      <Button
        size="sm"
        variant="ghost"
        aria-label="Back to all agents"
        data-testid="bots-back"
        onClick={onBack}
        className="-ml-1 shrink-0 px-2 split:hidden"
        leftIcon={<ChevronLeft aria-hidden="true" className="h-4 w-4" />}
      >
        <span data-testid="bots-back-label" className={cn(compact ? 'sr-only' : 'bot-header-back-label')}>Back</span>
      </Button>
      {onToggleList && (
        <IconButton label={listCollapsed ? 'Show agent list' : 'Hide agent list'} aria-expanded={!listCollapsed} onClick={onToggleList} className="hidden split:inline-flex" data-testid="bots-list-toggle">
          {listCollapsed ? <PanelLeftOpen aria-hidden="true" className="h-4 w-4" /> : <PanelLeftClose aria-hidden="true" className="h-4 w-4" />}
        </IconButton>
      )}
      <AgentAvatar agent={agent} size={compact ? 'sm' : undefined} />
      {/* obj 902575: the name has priority. Its block never shrinks below NAME_MIN (about
          ten letters), a longer name ends in an ellipsis, never one letter, and a tap on it
          (or the title on hover) shows the whole name. */}
      <div data-testid="bot-header-name" className={cn('flex-1', NAME_MIN)}>
        <div className="flex min-w-0 items-center gap-2">
          <h2 className={cn('min-w-0 text-primary', compact ? 'text-body-strong' : 'text-heading')}>
            <button
              type="button"
              data-testid="bot-header-title"
              title={agent.name}
              aria-expanded={nameOpen}
              onClick={() => setNameOpen(o => !o)}
              className={cn('block max-w-full rounded-sm text-left outline-none focus-visible:ring-2 focus-visible:ring-accent-focus', nameOpen ? 'whitespace-normal break-words' : 'truncate')}
            >
              {agent.name}
            </button>
          </h2>
          {/* obj 900972: Full access, with the workspace and the expiry when one is set.
              obj 902575: in a narrow pane only its shield icon (the full sentence is its label). */}
          {!compact && <FullAccessBadge access={agent.full_access} variant="full" className="bot-header-access-full" />}
          {!compact && !!agent.full_access?.workspaces.length && (
            <span role="img" aria-label={fullAccessSentence(agent.full_access)} data-testid="bot-header-access-icon" className="bot-header-access-icon shrink-0">
              <FullAccessBadge access={agent.full_access} variant="icon" />
            </span>
          )}
        </div>
        <p className={cn('hidden truncate text-caption text-secondary', !compact && 'sm:block')}>
          Answers with <span className="text-fg-1" title={agent.answered_by.model ?? undefined}>{answeredBy}</span>
          {agent.version && <span> · v{agent.version}</span>}
        </p>
      </div>
      {/* The chips: beside the name in a wide pane; in a narrow one (phone, folded,
          beside the agent list) a line of their own under it. */}
      <div
        data-testid="bot-header-chips"
        className={cn('bot-header-chips flex items-center gap-1.5', compact && 'hidden')}
      >
        {needsYou > 0 && (
          <button
            type="button"
            data-testid="bot-needs-you-chip"
            onClick={onToggleNeeds}
            aria-expanded={needsOpen}
            aria-controls="bot-needs-you-panel"
            aria-label={`${needsYouChipLabel(needsYou)}: ${needsOpen ? 'hide' : 'show'} what ${agent.name} needs from you`}
            title={readyForReview > 0 ? `${readyForReview} more ready for your review` : undefined}
            className="inline-flex min-h-[40px] shrink-0 items-center whitespace-nowrap rounded-pill bg-sig-needs-tint px-3 text-caption font-medium tabular-nums text-sig-needs-text hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-focus sm:min-h-[28px] sm:px-2.5 [@media(pointer:coarse)]:min-h-[44px]"
          >
            {needsYouChipLabel(needsYou)}
          </button>
        )}
        {onToggleUnreadOnly && (
          <button
            type="button"
            data-testid="unread-threads-toggle"
            aria-pressed={unreadOnly}
            aria-label={
              unreadOnly
                ? 'Showing unread threads only. Show full conversation'
                : `Show unread threads only${unreadThreadCount > 0 ? ` (${unreadThreadCount} unread)` : ''}`
            }
            onClick={onToggleUnreadOnly}
            className={cn(
              'inline-flex min-h-[40px] shrink-0 items-center gap-1.5 whitespace-nowrap rounded-pill border px-3 text-caption font-medium tabular-nums transition-colors duration-fast focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-focus sm:min-h-[28px] sm:px-2.5 [@media(pointer:coarse)]:min-h-[44px]',
              unreadOnly
                ? 'border-accent bg-accent text-accent-fg'
                : unreadThreadCount > 0
                  ? 'border-accent/40 bg-accent/10 text-accent-hover hover:bg-accent/15'
                  : 'border-line-default text-secondary hover:bg-hover hover:text-primary',
            )}
          >
            {unreadThreadCount > 0 && !unreadOnly && <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-accent" />}
            <span>Unread threads</span>
            {unreadThreadCount > 0 && <span data-testid="unread-threads-count">{unreadThreadCount}</span>}
          </button>
        )}
        <button
          type="button"
          data-testid="bot-work-chip"
          aria-expanded={workOpen}
          aria-controls="bot-work-panel"
          aria-label={`${workLabel}: ${workOpen ? 'close' : 'open'} ${agent.name}'s work`}
          onClick={() => (workOpen ? onPanel(null) : onPanel({ view: loopsOn === true ? 'loops' : 'work' }))}
          className={cn(
            'inline-flex min-h-[40px] shrink-0 items-center whitespace-nowrap rounded-pill border px-3 text-caption font-medium tabular-nums transition-colors duration-fast focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-focus sm:min-h-[28px] sm:px-2.5 [@media(pointer:coarse)]:min-h-[44px]',
            workOpen ? 'border-line-strong bg-hover text-primary' : 'border-line-default text-secondary hover:bg-hover hover:text-primary',
          )}
        >
          {workLabel}
        </button>
      </div>
      <div className={cn('flex shrink-0 items-center', compact && 'hidden')} data-testid="bot-header-actions">
        <Menu open={moreOpen} onOpenChange={setMoreOpen}>
          <MenuTrigger
            aria-label={`More for ${agent.name}`}
            data-testid="bot-header-more"
            className="grid h-10 w-10 place-items-center rounded-md text-secondary outline-none hover:bg-hover hover:text-primary focus-visible:ring-2 focus-visible:ring-accent-focus"
          >
            <MoreHorizontal aria-hidden="true" className="h-5 w-5" />
          </MenuTrigger>
          <MenuContent aria-label={`More for ${agent.name}`} side="bottom" align="end" className="w-64">
            {hasToolCatalog && (
              <MenuItem value="setup" label="Settings" onSelect={() => onPanel({ view: 'setup' })}>
                Settings
              </MenuItem>
            )}
            {spokenSupported && (
              <MenuItem value="speak" label="Read replies aloud" onSelect={onToggleSpoken}>
                {spokenOn ? 'Mute: stop reading replies aloud' : 'Read replies aloud'}
              </MenuItem>
            )}
            <MenuItem value="info" label="How to use" onSelect={onToggleInfo}>
              {infoOpen ? `Hide how to use ${agent.name}` : `How to use ${agent.name}`}
            </MenuItem>
            {threads.length > 0 && <MenuSeparator />}
            {threads.map(t => (
              <MenuItem key={t.id} value={`thread-${t.id}`} label={`Side thread ${t.title}`} onSelect={() => onOpenSide(t.id)}>
                <span className="min-w-0 flex-1 truncate">{t.title}</span>
                {t.message_count > 0 && <span className="pl-3 text-caption tabular-nums text-tertiary">{t.message_count}</span>}
              </MenuItem>
            ))}
            <MenuSeparator />
            <MenuItem value="clear" label="Clear conversation" danger disabled={!canClear} onSelect={onClear}>
              Clear conversation
            </MenuItem>
          </MenuContent>
        </Menu>
      </div>
    </header>
    </div>
  )
}
