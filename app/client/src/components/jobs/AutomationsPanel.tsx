import { useMemo, useState, type ReactNode } from 'react'
import { ChevronDown, ChevronRight, Folder, FolderInput, FolderPlus, Map as MapIcon, MoreHorizontal, Pencil, Trash2 } from 'lucide-react'
import type { AutomationFolder, AutomationItem, AutomationSourceState } from '../../../../shared/automations'
import { AUTOMATION_KIND_LABEL, AUTOMATION_STATUS_LABEL, isActiveAutomation, sortAutomations } from '../../../../shared/automations'
import { describeCronLocal, humanize } from '../../lib/format'
import { Alert, Badge, Button, EmptyState, IconButton, Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger, Skeleton, cn } from '../ui'
import { toast } from '../ui/Toaster'
import { LocalTime } from './LocalTime'

/**
 * Workflows tab (obj 902559): EVERY real automation on this server, not just
 * workflow definitions — scheduled and script tasks, workflows, the server's own
 * cron jobs and timers, and the background services inside the app — grouped
 * in folders. Active ones first; paused / off rows are muted and say why.
 *
 * Read-only about the automations themselves: nothing here pauses, resumes or
 * edits one. Folders are organization only.
 */

const STATUS_TONE = { active: 'verify', paused: 'neutral', disabled: 'neutral', 'auto-paused': 'alarm' } as const
const SOURCE_LABEL: Record<AutomationSourceState['source'], string> = {
  routines: 'Scheduled tasks',
  workflows: 'Workflows',
  'host-schedules': 'Server schedules',
  'background-services': 'Background services',
}

/** The schedule in the viewer's zone ("Every day at 9:00 AM (your time) / 14:00 UTC"), or the source's own words. */
export function automationScheduleText(a: AutomationItem, timeZone?: string): string {
  return a.schedule.cron
    ? describeCronLocal(a.schedule.cron, { clockTz: a.schedule.cron_tz, nextFireAt: a.schedule.next_fire_at, timeZone })
    : a.schedule.text
}

export interface AutomationsPanelProps {
  items: AutomationItem[]
  folders: AutomationFolder[]
  sources: AutomationSourceState[]
  loading: boolean
  error?: string | null
  labelOf: (ws: string) => string
  onOpen: (a: AutomationItem) => void
  onCreateFolder: (name: string) => Promise<{ ok: boolean; error?: string }>
  onRenameFolder: (id: number, name: string) => Promise<{ ok: boolean; error?: string }>
  onDeleteFolder: (id: number) => Promise<{ ok: boolean; error?: string }>
  onMove: (automationId: string, folderId: number | null) => Promise<{ ok: boolean; error?: string }>
  /** Tests only; the page uses the browser's zone. */
  timeZone?: string
}

export function AutomationsPanel(p: AutomationsPanelProps) {
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set())
  const [creating, setCreating] = useState(false)
  const toggle = (key: string) => setCollapsed(prev => {
    const next = new Set(prev)
    if (next.has(key)) next.delete(key); else next.add(key)
    return next
  })

  const groups = useMemo(() => {
    const byFolder = new Map<number, AutomationItem[]>()
    const unfiled: AutomationItem[] = []
    const known = new Set(p.folders.map(f => f.id))
    for (const a of p.items) {
      if (a.folder_id != null && known.has(a.folder_id)) {
        const arr = byFolder.get(a.folder_id) ?? []
        arr.push(a)
        byFolder.set(a.folder_id, arr)
      } else unfiled.push(a)
    }
    return { byFolder, unfiled: sortAutomations(unfiled) }
  }, [p.items, p.folders])

  const unavailable = p.sources.filter(s => !s.available)
  const hostSource = p.sources.find(s => s.source === 'host-schedules')

  if (p.loading && p.items.length === 0) {
    return <div className="space-y-2" data-testid="automations-loading"><Skeleton className="h-10" /><Skeleton className="h-10" /><Skeleton className="h-10" /></div>
  }

  return (
    <section className="space-y-3" data-testid="automations-panel">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <p className="max-w-3xl text-sm leading-snug text-fg-2">
          Everything that runs on its own on this server: scheduled tasks, workflows, the server&apos;s own cron jobs and timers,
          and the background services inside the app. Active ones are listed first; paused or switched-off ones are greyed out and say why.
          Pick one to see its map. Folders only group them; they never start or pause anything.
        </p>
        <Button variant="secondary" size="sm" leftIcon={<FolderPlus className="h-3.5 w-3.5" />} onClick={() => setCreating(true)} data-testid="new-folder-button">
          New folder
        </Button>
      </div>

      {p.error && <Alert tone="alarm" title="Could not load the automations">{p.error}</Alert>}
      {unavailable.map(s => (
        <Alert key={s.source} tone="amber" title={`${SOURCE_LABEL[s.source]}: not available`} data-testid={`source-unavailable-${s.source}`}>
          {s.note ?? 'Not available on this install.'}
        </Alert>
      ))}
      {hostSource?.available && hostSource.note && /may have stopped/.test(hostSource.note) && (
        <Alert tone="amber" title="Server schedules may be out of date">{hostSource.note}</Alert>
      )}

      {creating && (
        <NameEditor
          placeholder="Folder name"
          submitLabel="Create folder"
          onCancel={() => setCreating(false)}
          onSubmit={async name => {
            const r = await p.onCreateFolder(name)
            if (r.ok) setCreating(false)
            else toast.error('Could not create the folder', { description: r.error })
            return r.ok
          }}
        />
      )}

      {p.folders.map(f => {
        const rows = sortAutomations(groups.byFolder.get(f.id) ?? [])
        const key = `f${f.id}`
        return (
          <FolderGroup
            key={f.id}
            folder={f}
            count={rows.length}
            activeCount={rows.filter(isActiveAutomation).length}
            open={!collapsed.has(key)}
            onToggle={() => toggle(key)}
            onRename={name => p.onRenameFolder(f.id, name)}
            onDelete={async () => {
              const r = await p.onDeleteFolder(f.id)
              if (!r.ok) toast.error(`Could not delete "${f.name}"`, { description: r.error })
            }}
          >
            {rows.length === 0
              ? <p className="px-3 py-2 text-xs text-fg-3">Empty. Use the More menu on any automation to move it here.</p>
              : rows.map(a => <AutomationRow key={a.id} a={a} {...p} />)}
          </FolderGroup>
        )
      })}

      <FolderGroup
        folder={null}
        count={groups.unfiled.length}
        activeCount={groups.unfiled.filter(isActiveAutomation).length}
        open={!collapsed.has('unfiled')}
        onToggle={() => toggle('unfiled')}
      >
        {groups.unfiled.length === 0
          ? (p.items.length === 0
              ? <EmptyState compact title="No automations here" description="Nothing runs on its own in this workspace." />
              : <p className="px-3 py-2 text-xs text-fg-3">Everything is in a folder.</p>)
          : groups.unfiled.map(a => <AutomationRow key={a.id} a={a} {...p} />)}
      </FolderGroup>
    </section>
  )
}

function FolderGroup({
  folder, count, activeCount, open, onToggle, onRename, onDelete, children,
}: {
  folder: AutomationFolder | null
  count: number
  activeCount: number
  open: boolean
  onToggle: () => void
  onRename?: (name: string) => Promise<{ ok: boolean; error?: string }>
  onDelete?: () => Promise<void>
  children: ReactNode
}) {
  const [renaming, setRenaming] = useState(false)
  const name = folder ? folder.name : 'Not in a folder'
  const testId = folder ? `folder-${folder.id}` : 'folder-unfiled'
  return (
    <div className="overflow-hidden rounded-lg border border-line bg-surface-1" data-testid={testId}>
      <div className="flex items-center gap-2 border-b border-line bg-surface-2 px-2 py-1.5">
        {renaming && folder && onRename ? (
          <NameEditor
            initial={folder.name}
            submitLabel="Save"
            onCancel={() => setRenaming(false)}
            onSubmit={async n => {
              const r = await onRename(n)
              if (r.ok) setRenaming(false)
              else toast.error('Could not rename the folder', { description: r.error })
              return r.ok
            }}
          />
        ) : (
          <button
            type="button"
            className="flex min-h-[32px] min-w-0 flex-1 items-center gap-2 text-left text-sm font-semibold text-fg-0"
            aria-expanded={open}
            onClick={onToggle}
            data-testid={`${testId}-toggle`}
          >
            {open ? <ChevronDown className="h-4 w-4 shrink-0 text-fg-3" /> : <ChevronRight className="h-4 w-4 shrink-0 text-fg-3" />}
            <Folder className={cn('h-4 w-4 shrink-0', folder ? 'text-accent' : 'text-fg-3')} aria-hidden="true" />
            <span className="truncate">{name}</span>
            <span className="shrink-0 text-xs font-normal text-fg-3" data-testid={`${testId}-count`}>
              {count} · {activeCount} active
            </span>
          </button>
        )}
        {folder && !renaming && (
          <div className="flex shrink-0 items-center gap-1">
            <IconButton label={`Rename ${folder.name}`} onClick={() => setRenaming(true)} data-testid={`${testId}-rename`}>
              <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
            </IconButton>
            <IconButton
              label={count > 0 ? `${folder.name} is not empty` : `Delete ${folder.name}`}
              onClick={() => { void onDelete?.() }}
              data-testid={`${testId}-delete`}
              title={count > 0 ? 'Move everything out first, then delete the folder' : 'Delete this empty folder'}
            >
              <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
            </IconButton>
          </div>
        )}
      </div>
      {open && <ul className="divide-y divide-line" data-testid={`${testId}-rows`}>{children}</ul>}
    </div>
  )
}

function NameEditor({ initial = '', placeholder, submitLabel, onSubmit, onCancel }: {
  initial?: string
  placeholder?: string
  submitLabel: string
  onSubmit: (name: string) => Promise<boolean>
  onCancel: () => void
}) {
  const [v, setV] = useState(initial)
  const [busy, setBusy] = useState(false)
  const go = async () => {
    if (!v.trim()) return
    setBusy(true)
    await onSubmit(v.trim())
    setBusy(false)
  }
  return (
    <form className="flex min-w-0 flex-1 items-center gap-2" onSubmit={e => { e.preventDefault(); void go() }} data-testid="folder-name-editor">
      <input
        autoFocus
        aria-label="Folder name"
        className="min-w-0 flex-1 rounded-md border border-line bg-surface-1 px-2 py-1 text-sm text-fg-0 focus:border-accent focus:outline-none"
        placeholder={placeholder}
        value={v}
        maxLength={80}
        onChange={e => setV(e.target.value)}
        onKeyDown={e => { if (e.key === 'Escape') onCancel() }}
      />
      <Button type="submit" variant="primary" size="sm" disabled={!v.trim() || busy}>{submitLabel}</Button>
      <Button type="button" variant="ghost" size="sm" onClick={onCancel}>Cancel</Button>
    </form>
  )
}

function AutomationRow({ a, folders, labelOf, onOpen, onMove, timeZone }: { a: AutomationItem } & AutomationsPanelProps) {
  const active = isActiveAutomation(a)
  const move = async (folderId: number | null) => {
    const r = await onMove(a.id, folderId)
    if (!r.ok) toast.error(`Could not move ${a.name}`, { description: r.error })
  }
  return (
    <li
      className={cn('flex flex-col gap-1.5 px-3 py-2 sm:flex-row sm:items-center sm:gap-3', !active && 'bg-surface-0/40 opacity-60')}
      data-testid={`automation-row-${a.id}`}
      data-status={a.status}
    >
      <button type="button" className="flex min-w-0 flex-1 items-start gap-2 text-left" onClick={() => onOpen(a)}>
        <span
          className={cn('mt-1.5 inline-flex h-2 w-2 shrink-0 rounded-full', active ? 'bg-status-working' : a.status === 'auto-paused' ? 'bg-danger' : 'bg-fg-3')}
          aria-hidden="true"
        />
        <span className="min-w-0 flex-1">
          <span className="flex flex-wrap items-center gap-1.5">
            <span className={cn('truncate text-sm font-medium', active ? 'text-fg-0' : 'text-fg-2')} title={a.name}>{a.name}</span>
            <Badge tone={STATUS_TONE[a.status]}><span data-testid="automation-status">{AUTOMATION_STATUS_LABEL[a.status]}</span></Badge>
            <Badge tone="neutral">{AUTOMATION_KIND_LABEL[a.kind]}</Badge>
            <Badge tone="neutral">{a.workspace ? labelOf(a.workspace) : 'Server'}</Badge>
            {a.in_flight > 0 && <Badge tone="info">{a.in_flight} in flight</Badge>}
          </span>
          <span className="mt-0.5 block truncate text-xs text-fg-2" title={a.status_reason ?? a.description}>
            {automationScheduleText(a, timeZone)}
            {a.status_reason && !active ? ` · ${a.status_reason}` : ''}
          </span>
        </span>
      </button>
      <div className="flex shrink-0 items-center gap-3 pl-4 text-xs text-fg-3 sm:pl-0">
        <span className="whitespace-nowrap">
          Next: {a.next_run_at ? <LocalTime at={a.next_run_at} timeZone={timeZone} className="text-fg-1" /> : '—'}
        </span>
        <span className="whitespace-nowrap">
          Last: {a.last_run ? <><LocalTime at={a.last_run.at} timeZone={timeZone} className="text-fg-1" /> · {humanize(a.last_run.outcome)}</> : '—'}
        </span>
        <IconButton label={`Map of ${a.name}`} onClick={() => onOpen(a)}>
          <MapIcon className="h-3.5 w-3.5" aria-hidden="true" />
        </IconButton>
        <Menu>
          <MenuTrigger
            aria-label={`More for ${a.name}`}
            data-testid={`automation-menu-${a.id}`}
            className="inline-flex h-7 w-7 items-center justify-center rounded-md text-fg-2 outline-none hover:bg-surface-3 focus-visible:ring-2 focus-visible:ring-accent/60"
          >
            <MoreHorizontal className="h-4 w-4" aria-hidden="true" />
          </MenuTrigger>
          <MenuContent aria-label={`Move ${a.name}`} side="bottom" align="end">
            {folders.map(f => (
              <MenuItem key={f.id} value={`folder-${f.id}`} label={`Move to ${f.name}`} icon={<FolderInput className="h-4 w-4" />} current={a.folder_id === f.id} onSelect={() => { void move(f.id) }}>
                Move to {f.name}
              </MenuItem>
            ))}
            {folders.length > 0 && <MenuSeparator />}
            <MenuItem value="unfiled" label="Take out of its folder" disabled={a.folder_id == null} onSelect={() => { void move(null) }}>
              {folders.length === 0 ? 'No folders yet: use New folder' : 'Take out of its folder'}
            </MenuItem>
          </MenuContent>
        </Menu>
      </div>
    </li>
  )
}
