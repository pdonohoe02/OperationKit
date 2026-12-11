import { useCallback, useEffect, useMemo, useState } from 'react'
import { commandPaletteShortcut } from '../lib/platform'
import { AlertTriangle, Archive, Inbox, ListChecks, Plus, RotateCw, Search, Workflow } from 'lucide-react'
import { EmptyState } from '../components/ui/EmptyState'
import { Skeleton } from '../components/ui/Skeleton'
import { BoardSkeleton } from './BoardSkeleton'
import {
  type Objective,
  type ObjectiveStatus,
  type Workspace,
} from '@operationkit/shared'
import { useObjectives } from '../hooks/useObjectives'
import { subscribeServerMessages } from '../hooks/useWebSocket'
import { NEEDS_YOU_CHANGED_EVENT } from '../components/decisions/DecisionQA'
import { useSlashSearch } from '../hooks/useSlashSearch'
import { useIsBoardMobile } from '../hooks/useMediaQuery'
import { useAuth } from '../context/AuthContext'
import { useNavigate } from '../context/nav'
import { groupObjectives } from '../lib/groupObjectives'
import { scopeObjectives } from '../lib/scopeObjectives'
import { boardLaneOf, orderBoardLanes, LANE_META, type BoardLane } from '../lib/boardColumns'
import {
  UNASSIGNED_TOKEN,
  matchesAssigneeFilter,
  assigneeRoster,
  botRoster,
  defaultAssigneeSelection,
  loadAssigneeSelection,
  saveAssigneeSelection,
} from '../lib/assigneeFilter'
import {
  ALL_PROJECTS,
  matchesProjectFilter,
  loadProjectSelection,
  saveProjectSelection,
  type ProjectSelection,
} from '../lib/projectFilter'
import { useProjects, ALL_ORGS } from '../hooks/useProjects'
import { useWorkspaces } from '../hooks/useWorkspaces'
import { ProjectFilterBar } from '../components/ProjectFilterBar'
import { OwnerFilterSelect } from '../components/OwnerFilterSelect'
import { api } from '../lib/api'
import { SessionViewer } from '../components/SessionViewer'
import { ObjectiveModal } from '../components/ObjectiveModal'
import { ObjectiveSearchPanel } from '../components/lazy-overlays'
import { NewWorkflowDialog } from '../components/jobs/NewWorkflowDialog'
import { Button, StatusChip, Tabs } from '../components/ui'
import { PreviewCard } from './PreviewCard'
import { NeedsYouTriageBar } from '../components/NeedsYouTriageBar'
import { pruneSelection, toggleSelection } from '../lib/triage'
import { ColumnScroller } from './ColumnScroller'
import { BoardCardDrawer } from './BoardCardDrawer'

interface PreviewBoardProps {
  /** Selected org slugs. Empty = All organizations. */
  workspaces: Workspace[]
}

/** Empty-lane copy (polish F8): a calm line about what lands here, instead
 *  of a blank strip under the lane header. */
const LANE_EMPTY: Record<BoardLane, { title: string; description: string }> = {
  planning: { title: 'Nothing waiting to start', description: 'Press New and describe the outcome you want. Cards wait here until a session starts.' },
  working: { title: 'Nothing running', description: 'Cards a bot is working on show up here.' },
  needs: { title: 'Nothing needs you', description: 'Cards a bot is stuck on, or that ask you to decide, land here.' },
  ready: { title: 'Nothing to review', description: 'Finished work waits here for you to look at it.' },
  done: { title: 'Nothing done yet', description: 'Finished cards collect here.' },
}

/** Lane count chip: a quiet number; the two lanes that wait on a person carry their colour. */
function LaneCount({ lane, count }: { lane: BoardLane; count: number }) {
  if ((lane === 'needs' || lane === 'ready') && count > 0) {
    return (
      <StatusChip tone={LANE_META[lane].tone} dot={false} size="sm" className="tabular-nums">
        <span data-testid={`column-count-${lane}`}>{count}</span>
      </StatusChip>
    )
  }
  return (
    <span data-testid={`column-count-${lane}`} className="inline-flex h-[18px] min-w-[18px] items-center justify-center rounded-pill bg-inset px-1.5 text-caption tabular-nums text-secondary">
      {count}
    </span>
  )
}

/** The dot before a lane name: the lane's signal colour. */
const LANE_DOT: Record<BoardLane, string> = {
  planning: 'bg-[color:var(--text-tertiary)]',
  working: 'bg-accent-solid',
  needs: 'bg-sig-needs',
  ready: 'bg-sig-review',
  done: 'bg-sig-ok',
}

export function PreviewBoard({ workspaces }: PreviewBoardProps) {
  const {
    objectives, loading, error, loadError, reload, changeStatus, connectionState,
    createObjective, updateObjective, deleteObjective,
    doneObjectives, doneLoading, doneLoaded, doneHasMore, loadMoreDone,
  } = useObjectives(workspaces)
  const isMobile = useIsBoardMobile()
  const { user } = useAuth()
  const navigate = useNavigate()
  const [sessionObjective, setSessionObjective] = useState<Objective | null>(null)
  // obj 902312: a card click opens the Calm card drawer; "Open full card" in it
  // opens the full viewer (sessionObjective) exactly as a click used to.
  const [drawerObjective, setDrawerObjective] = useState<Objective | null>(null)
  const [modalOpen, setModalOpen] = useState(false)
  const [editingObjective, setEditingObjective] = useState<Objective | null>(null)
  const [searchOpen, setSearchOpen] = useSlashSearch()
  // For a non-admin member of exactly one org, effectiveOrg is that org even
  // when selectedWorkspaces is still [] (the brief window between auth
  // resolving and the App.tsx clamp effect firing).  Admins are kept on their
  // selected value.
  const effectiveOrg: Workspace | null = (() => {
    if (workspaces.length === 1) return workspaces[0]
    if (workspaces.length === 0 && user?.role !== 'admin') {
      const userWs = user?.workspaces
      if (userWs?.length === 1) return userWs[0].workspace as Workspace
    }
    return null
  })()
  const modalWorkspace: Workspace = effectiveOrg ?? 'all'
  const wsKey = workspaces.slice().sort().join(',')

  const [assigneeSel, setAssigneeSel] = useState<string[]>(
    () => loadAssigneeSelection(wsKey || 'all') ?? defaultAssigneeSelection(user?.username)
  )
  useEffect(() => {
    setAssigneeSel(loadAssigneeSelection(wsKey || 'all') ?? defaultAssigneeSelection(user?.username))
  }, [wsKey, user?.username])

  const selectedAssignees = useMemo(() => new Set(assigneeSel), [assigneeSel])

  // obj 900947: /?owner=<token> (a bot's Work tab → "Open on board") narrows the
  // owner filter to exactly that owner, saved like a click would save it, then
  // drops the param so a reload keeps the person's own choice.
  // Read from the location directly so the board never needs a Router around it.
  const ownerParam = typeof window === 'undefined' ? null : new URLSearchParams(window.location.search).get('owner')
  useEffect(() => {
    if (!ownerParam) return
    saveAssigneeSelection(wsKey || 'all', [ownerParam])
    setAssigneeSel([ownerParam])
    const url = new URL(window.location.href)
    url.searchParams.delete('owner')
    window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`)
  }, [ownerParam, wsKey])

  // ── Project (organization subfolder) filter — obj 708826 ─────────────────
  // A project belongs to exactly ONE organization, so the picker only appears
  // in a single-org view. The selection is stored under the workspace key,
  // which is also what makes it reset on an org switch: the new org reads its
  // own (usually empty) slot and falls back to All projects.
  const projectWorkspace = effectiveOrg
  // obj 900197: the project row used to vanish whenever the board spanned more
  // than one org (`projectWorkspace` null), which is the default
  // All-Organizations view — so most of the time there was no project filter at
  // all. Now the scope follows the board: one org → that org, a multi-select →
  // those orgs, All → every org the caller can access.
  const projectScope = projectWorkspace ?? (workspaces.length > 0 ? workspaces : ALL_ORGS)
  const {
    projects, refresh: refreshProjects, createProject, renameProject, deleteProject,
  } = useProjects(projectScope)
  const [projectSel, setProjectSel] = useState<ProjectSelection>(
    () => loadProjectSelection(wsKey || 'all') ?? ALL_PROJECTS
  )
  useEffect(() => {
    setProjectSel(loadProjectSelection(wsKey || 'all') ?? ALL_PROJECTS)
  }, [wsKey])
  const selectProject = useCallback((next: ProjectSelection) => {
    setProjectSel(next)
    saveProjectSelection(wsKey || 'all', next)
  }, [wsKey])
  // Saving an objective can move it into or out of a project, which changes the
  // per-chip objective counts — re-read them rather than leaving a stale number
  // on the chip the user just filled.
  const createObjectiveInProject = useCallback(async (data: Parameters<typeof createObjective>[0]) => {
    const created = await createObjective(data)
    void refreshProjects()
    return created
  }, [createObjective, refreshProjects])
  const updateObjectiveInProject = useCallback(async (id: number, data: Parameters<typeof updateObjective>[1]) => {
    const updated = await updateObjective(id, data)
    void refreshProjects()
    return updated
  }, [updateObjective, refreshProjects])
  // A stored id can outlive its project (deleted here or in another tab) — fall
  // back to All rather than showing an empty board with no visible cause.
  useEffect(() => {
    if (typeof projectSel !== 'number') return
    if (projects.length === 0) return
    if (!projects.some(p => p.id === projectSel)) selectProject(ALL_PROJECTS)
  }, [projects, projectSel, selectProject])

  // ── Organizations (obj 900197; the switcher moved to the top bar in obj 900666)───────────────────────────────
  // Admins see every active org; a member sees only the ones they belong to.
  const { workspaces: orgRecords, shortOf: orgShortOf, labelOf: orgLabelOf } =
    useWorkspaces()
  // "New workflow" (obj 900642, card B6): a goal → a builder card on this board.
  const [workflowOpen, setWorkflowOpen] = useState(false)
  const isAdmin = user?.role === 'admin'
  const orgOptions = useMemo(() => {
    const memberSlugs = new Set((user?.workspaces ?? []).map(w => w.workspace))
    return orgRecords
      .filter(w => isAdmin || memberSlugs.has(w.slug))
      .map(w => ({ slug: w.slug, label: w.name || w.slug }))
  }, [orgRecords, isAdmin, user?.workspaces])

  const toggleAssignee = useCallback((token: string) => {
    setAssigneeSel(prev => {
      const next = prev.includes(token) ? prev.filter(t => t !== token) : [...prev, token]
      saveAssigneeSelection(wsKey || 'all', next)
      return next
    })
  }, [wsKey])

  useEffect(() => {
    // A failed main load (obj 901197) skips the done page: the board shows one
    // "could not load" state, and Retry loads both again.
    if (!loading && !loadError && !doneLoaded && !doneLoading) loadMoreDone()
  }, [loading, loadError, doneLoaded, doneLoading, loadMoreDone])

  // L-27 A5: keep Board's orange Needs you lane in sync when open decisions change.
  useEffect(() => {
    const onDecision = () => { void reload() }
    window.addEventListener(NEEDS_YOU_CHANGED_EVENT, onDecision)
    const off = subscribeServerMessages(msg => {
      if ((msg as { type?: string }).type === 'decisions_changed') void reload()
    })
    return () => {
      window.removeEventListener(NEEDS_YOU_CHANGED_EVENT, onDecision)
      off()
    }
  }, [reload])

  const { childrenByParent, topLevel } = useMemo(() => {
    const live = groupObjectives(scopeObjectives(objectives, workspaces))
    const done = groupObjectives(scopeObjectives(doneObjectives, workspaces))
    const byParent = new Map(live.childrenByParent)
    for (const [id, kids] of done.childrenByParent) {
      const existing = byParent.get(id) || []
      byParent.set(id, [...existing, ...kids.filter(k => !existing.some(e => e.id === k.id))])
    }
    return {
      childrenByParent: byParent,
      topLevel: live.topLevel.filter(o => o.routine_id == null),
    }
  }, [objectives, doneObjectives, workspaces])

  const assigneeOptions = useMemo(() => {
    const roster = assigneeRoster([...topLevel, ...doneObjectives])
    if (user?.username && !roster.includes(user.username)) {
      roster.push(user.username)
      roster.sort((a, b) => a.localeCompare(b))
    }
    return roster
  }, [topLevel, doneObjectives, user?.username])

  // obj 900869: bots are owners too — the filter lists every bot on a card.
  const botOptions = useMemo(
    () => botRoster([...topLevel, ...doneObjectives]),
    [topLevel, doneObjectives],
  )

  const allOwnerTokens = useMemo(
    () => [UNASSIGNED_TOKEN, ...assigneeOptions, ...botOptions.map(b => b.token)],
    [assigneeOptions, botOptions],
  )
  const everyoneSelected = allOwnerTokens.length > 0 && allOwnerTokens.every(t => selectedAssignees.has(t))

  const selectEveryone = useCallback(() => {
    const next = everyoneSelected
      ? defaultAssigneeSelection(user?.username)
      : allOwnerTokens
    saveAssigneeSelection(wsKey || 'all', next)
    setAssigneeSel(next)
  }, [allOwnerTokens, everyoneSelected, user?.username, wsKey])

  const filteredTopLevel = useMemo(
    () => topLevel.filter(o =>
      matchesAssigneeFilter(o, selectedAssignees) && matchesProjectFilter(o, projectSel)
    ),
    [topLevel, selectedAssignees, projectSel],
  )

  const grouped = useMemo(() => {
    const map: Record<BoardLane, Objective[]> = {
      planning: [], working: [], needs: [], ready: [], done: [],
    }
    for (const obj of filteredTopLevel) {
      const lane = boardLaneOf(obj, childrenByParent.get(obj.id))
      if (lane) map[lane].push(obj)
    }
    const seen = new Set(map.done.map(o => o.id))
    for (const o of doneObjectives) {
      if (o.routine_id != null) continue
      if (!matchesAssigneeFilter(o, selectedAssignees)) continue
      // The lazily-fetched Done backlog bypasses `filteredTopLevel`, so the
      // project gate is re-applied here too.
      if (!matchesProjectFilter(o, projectSel)) continue
      if (!seen.has(o.id)) {
        map.done.push(o)
        seen.add(o.id)
      }
    }
    return map
  }, [filteredTopLevel, childrenByParent, doneObjectives, selectedAssignees, projectSel])

  // obj 902312 (Figma 36:2923): always the same five lanes, Planning · Working ·
  // Needs you · Ready for review · Done. A phone shows one lane at a time
  // under a tab row (Figma 38:395) in that same order; it opens on the lane
  // that waits on the person (Needs you, else Ready for review, else Working).
  const columns = orderBoardLanes(isMobile)
  const [mobileLane, setMobileLane] = useState<BoardLane | null>(null)
  const shownMobileLane: BoardLane = mobileLane
    ?? (grouped.needs.length > 0 ? 'needs' : grouped.ready.length > 0 ? 'ready' : 'working')

  // The cards that wait on a person: Needs you + Ready for review. Together
  // they are exactly the old Needs You column (review cards with nobody on them).
  const personCards = useMemo(() => [...grouped.needs, ...grouped.ready], [grouped.needs, grouped.ready])

  // ── Needs You bulk triage (obj 900869) ───────────────────────────────────
  // Selection lives only in this view. It is always pruned to the cards the
  // Needs You column shows right now, so a card that leaves the column while
  // selected (a bot picks it up, someone else approves it) cannot be acted on.
  const [triageMode, setTriageMode] = useState(false)
  const [triageSel, setTriageSel] = useState<Set<number>>(() => new Set())
  const [triageAnchor, setTriageAnchor] = useState<number | null>(null)
  const needsYouIds = useMemo(() => personCards.map(o => o.id), [personCards])
  const triageSelected = useMemo(() => {
    const live = pruneSelection(triageSel, needsYouIds)
    return personCards.filter(o => live.has(o.id))
  }, [triageSel, needsYouIds, personCards])
  const toggleTriage = useCallback((id: number, shift: boolean) => {
    setTriageSel(prev => toggleSelection(pruneSelection(prev, needsYouIds), id, { range: shift, anchor: triageAnchor, order: needsYouIds }))
    setTriageAnchor(id)
  }, [needsYouIds, triageAnchor])
  const exitTriage = useCallback(() => {
    setTriageMode(false)
    setTriageSel(new Set())
    setTriageAnchor(null)
  }, [])
  useEffect(() => {
    if (triageMode && needsYouIds.length === 0) exitTriage()
  }, [triageMode, needsYouIds.length, exitTriage])

  const handleOpen = useCallback((o: Objective) => {
    setDrawerObjective(o)
  }, [])

  const handleNewObjective = useCallback(() => {
    setEditingObjective(null)
    setModalOpen(true)
  }, [])

  const handleEditObjective = useCallback((o: Objective) => {
    setEditingObjective(o)
    setModalOpen(true)
  }, [])

  const handleModalClose = useCallback(() => {
    setModalOpen(false)
    setEditingObjective(null)
  }, [])

  const handleChangeStatus = useCallback(async (id: number, status: ObjectiveStatus) => {
    await changeStatus(id, status)
  }, [changeStatus])

  const openInNewTab = useCallback((id: number) => {
    window.open(`/o/${id}`, '_blank', 'noopener')
  }, [])

  const openObjectiveById = useCallback(async (id: number) => {
    try {
      const full = await api.get<Objective>(`/objectives/${id}`)
      setDrawerObjective(full)
    } catch {
      /* search result may 404 if RBAC hides it */
    }
  }, [])

  // The card open in the drawer, read from the live lists so a status move
  // (or a push from another tab) shows in the drawer straight away.
  const liveDrawerObjective = useMemo(() => {
    if (!drawerObjective) return null
    const id = drawerObjective.id
    const fromLists = objectives.find(o => o.id === id) ?? doneObjectives.find(o => o.id === id)
    return fromLists ? { ...drawerObjective, ...fromLists } : drawerObjective
  }, [drawerObjective, objectives, doneObjectives])

  const renderLane = (lane: BoardLane, mobile: boolean) => {
    const cards = grouped[lane]
    const waitsOnPerson = lane === 'needs' || lane === 'ready'
    return (
      <section
        key={lane}
        data-status={lane}
        aria-label={LANE_META[lane].label}
        className={mobile
          ? 'cc-ws-col min-h-0 w-full flex-1 overflow-hidden'
          // Five lanes share the width (all five fit at 1440); below ~256px each the
          // strip scrolls sideways with the ColumnScroller arrows.
          : 'cc-ws-col max-h-full w-[256px] max-w-[360px] flex-1 shrink-0 overflow-hidden'}
      >
        {/* Header text sits on the same left edge as the card text below:
            the list's px-2 + the card's 1px border + its px-3 (polish F4). */}
        <div className="flex items-center px-2 pb-2 pt-3">
          <div className="flex flex-1 items-center gap-2 border-x border-transparent px-3">
            <span aria-hidden="true" className={`h-2 w-2 shrink-0 rounded-pill ${LANE_DOT[lane]}`} />
            <h2 className="text-label text-primary">{LANE_META[lane].label}</h2>
            <LaneCount lane={lane} count={cards.length} />
            {waitsOnPerson && cards.length > 0 && !triageMode && (
              <Button
                size="xs"
                variant="ghost"
                onClick={() => setTriageMode(true)}
                data-testid="triage-toggle"
                title="Select cards that wait on you to mark done, reassign or dismiss them in a batch"
                leftIcon={<ListChecks className="h-3.5 w-3.5" aria-hidden="true" />}
                className="-my-1 ml-auto text-secondary"
              >
                Select
              </Button>
            )}
          </div>
        </div>
        {/* obj 901131: the list scrolls down only. overflow-y:auto alone makes
            overflow-x auto too, so one over-wide card used to scroll the
            whole lane sideways and the tiles drifted left. */}
        <div data-testid={`column-list-${lane}`} className="min-h-0 min-w-0 flex-1 space-y-2 overflow-y-auto overflow-x-hidden px-2 pb-3">
          {cards.length === 0 && (lane !== 'done' || (doneLoaded && !doneLoading && !doneHasMore)) && (
            <EmptyState
              compact
              icon={<Inbox className="h-5 w-5" aria-hidden="true" />}
              title={LANE_EMPTY[lane].title}
              description={LANE_EMPTY[lane].description}
              className="px-2"
            />
          )}
          {cards.map(obj => (
            <PreviewCard
              key={obj.id}
              objective={obj}
              lane={lane}
              children={childrenByParent.get(obj.id)}
              onOpen={handleOpen}
              onChangeStatus={handleChangeStatus}
              selectable={triageMode && waitsOnPerson}
              selected={triageMode && waitsOnPerson && triageSel.has(obj.id)}
              onToggleSelect={toggleTriage}
              active={drawerObjective?.id === obj.id}
            />
          ))}
          {lane === 'done' && (
            <>
              {doneLoading && (
                <div className="space-y-2" role="status" aria-busy="true" aria-label="Loading done cards">
                  <Skeleton className="h-14 w-full rounded-md" />
                  <Skeleton className="h-14 w-full rounded-md" />
                </div>
              )}
              {!doneLoading && (doneHasMore || !doneLoaded) && (
                <Button
                  size="sm"
                  onClick={() => loadMoreDone()}
                  className="w-full border-dashed bg-transparent text-caption text-secondary"
                >
                  {doneLoaded ? 'Load more done' : 'Load done'}
                </Button>
              )}
              <Button
                size="sm"
                variant="ghost"
                onClick={() => navigate('/archive')}
                className="w-full text-caption text-secondary"
              >
                View full archive
              </Button>
            </>
          )}
        </div>
      </section>
    )
  }

  if (loading) {
    return <BoardSkeleton />
  }

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      {/* ── One-line board header (obj 900666) ─────────────────────────────
          Project ▾ and Owner ▾ on the left, Search / Archive / New on the
          right — everything on one line, then the board. The organization is
          no longer chosen here: the top-bar switcher next to "Jump to" sets it
          for the whole app. */}
      {/* obj 900807: ONE row at every width. At 390px it used to wrap to two
          rows (filters, then actions), so the top bar + this header took ~140px
          before the first card. The filters now scroll sideways in their own
          strip (its right edge fades, so it reads as scrollable); the actions
          stay pinned on the right.
          obj 902678: that strip now holds up to `lg`, and the two counts wait for
          `md`: at 669px (an unfolded foldable held upright) the row was wider
          than the page and New was cut off at the right edge. */}
      {/* obj 902749: container-queried header (.board-header-box in index.css) so
          labels, counts and filter-strip overflow respond to the BOARD PANE width
          rather than the window width (sidebar open or safe-area insets active on
          unfolded foldables and landscape phones never clip "+ New"). */}
      <div className="board-header-box shrink-0">
      <div
        data-testid="board-header"
        className="flex flex-nowrap items-center gap-2 border-b border-line px-3 py-2 sm:px-4"
      >
        <div
          data-testid="board-filters"
          className="board-header-filters -my-1 flex min-w-0 flex-1 items-center gap-2 overflow-x-auto py-1 pr-4 [mask-image:linear-gradient(to_right,#000_calc(100%-24px),transparent)] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        >
        <ProjectFilterBar
          projects={projects}
          selection={projectSel}
          onSelect={selectProject}
          workspace={projectWorkspace}
          orgOptions={orgOptions}
          orgLabelOf={orgShortOf}
          onCreate={(name, ws) => createProject(name, ws ? { workspace: ws } : undefined)}
          onRename={renameProject}
          onDelete={deleteProject}
        />
        <OwnerFilterSelect
          options={assigneeOptions}
          bots={botOptions}
          selected={selectedAssignees}
          everyoneSelected={everyoneSelected}
          currentUser={user?.username}
          onToggle={toggleAssignee}
          onEveryone={selectEveryone}
        />
        </div>

        <div className="ml-auto flex shrink-0 items-center gap-2">
          {/* obj 900669 / 902312 — each count is its lane's own length (same
              array, same filters), so the header can never disagree with the
              lanes. Needs you is orange, Ready for review is violet. Cards with
              an agent still running on them sit in Working (boardColumnOf). */}
          {grouped.needs.length > 0 && (
            <span
              data-testid="board-needs-you-count"
              className="board-header-count items-center gap-1 whitespace-nowrap text-caption text-secondary"
            >
              <span className="font-mono font-semibold text-sig-needs-text">{grouped.needs.length}</span>
              need you
            </span>
          )}
          {grouped.ready.length > 0 && (
            <span
              data-testid="board-ready-count"
              className="board-header-count items-center gap-1 whitespace-nowrap text-caption text-secondary"
            >
              <span className="font-mono font-semibold text-sig-review-text">{grouped.ready.length}</span>
              to review
            </span>
          )}
          <span
            className="board-header-conn items-center gap-1.5 whitespace-nowrap text-xs text-fg-3"
            title={connectionState === 'connected' ? 'Live updates on' : 'Live updates paused'}
          >
            <span
              aria-hidden="true"
              className={`h-1.5 w-1.5 rounded-full ${
                connectionState === 'connected' ? 'bg-[color:var(--ok-verify)]'
                  : connectionState === 'reconnecting' ? 'bg-[color:var(--ok-amber)]'
                  : 'bg-[color:var(--ok-alarm)]'
              }`}
            />
            {connectionState === 'connected' ? '' : connectionState === 'reconnecting' ? 'Reconnecting… · ' : 'Disconnected · '}
            {loadError
              ? 'Cards not loaded'
              : filteredTopLevel.length === topLevel.length
              ? `${topLevel.length} cards`
              : `${filteredTopLevel.length} of ${topLevel.length} cards`}
          </span>
          {/* The ONE card search. It is not the top bar's "Jump to" (⌘K),
              which goes to pages; this one finds cards — so it says so. */}
          {/* Header actions are all Button sm (32px), so New (primary, no
              visible border) is the same height as its neighbours (polish F4). */}
          <Button
            size="sm"
            onClick={() => setSearchOpen(true)}
            aria-label="Search cards"
            title={`Search cards — every stage, including done. Press /. (To go to a page, use Search ${commandPaletteShortcut()} in the sidebar.)`}
            leftIcon={<Search className="h-4 w-4" />}
          >
            <span className="board-header-label">Search cards</span>
            <kbd className="board-header-label font-mono text-xs text-fg-3">/</kbd>
          </Button>
          <Button
            size="sm"
            onClick={() => navigate('/archive')}
            aria-label="Archive"
            title="Full done / retired library"
            leftIcon={<Archive className="h-4 w-4" />}
          >
            <span className="board-header-label">Archive</span>
          </Button>
          {orgRecords.length > 0 && (
            <Button
              size="sm"
              onClick={() => setWorkflowOpen(true)}
              title="New workflow: describe a goal and a builder agent drafts and self-tests it"
              aria-label="New workflow"
              data-testid="board-new-workflow"
              leftIcon={<Workflow className="h-4 w-4" />}
            >
              <span className="board-header-label">Workflow</span>
            </Button>
          )}
          <Button
            size="sm"
            variant="primary"
            onClick={handleNewObjective}
            leftIcon={<Plus className="h-4 w-4" />}
          >
            New
          </Button>
        </div>
      </div>
      </div>
      {error && !loadError && (
        <div className="border-b border-line px-4 py-1.5 text-xs text-[color:var(--ok-alarm)]">{error}</div>
      )}
      {loadError ? (
        // obj 901197: the main card list failed. Never fall through to the
        // columns: their "Queue is empty" / "Nothing running" copy would read
        // as "all my cards are gone" during an outage.
        <div className="flex min-h-0 flex-1 items-start justify-center overflow-y-auto p-3 sm:p-6">
          <div
            role="alert"
            data-testid="board-load-error"
            className="mt-6 w-full max-w-md rounded-lg border border-line bg-surface-2 px-5 py-6 text-center"
          >
            <EmptyState
              compact
              icon={<AlertTriangle className="h-5 w-5 text-[color:var(--ok-alarm)]" aria-hidden="true" />}
              title="The board could not load"
              description={`${loadError.replace(/^Could not load the board\.\s*/, "")} Your cards are not shown because they could not be fetched; nothing has been removed.`}
              action={
                <Button
                  size="sm"
                  variant="primary"
                  onClick={reload}
                  data-testid="board-load-retry"
                  leftIcon={<RotateCw className="h-4 w-4" aria-hidden="true" />}
                >
                  Retry
                </Button>
              }
              className="py-2"
            />
          </div>
        </div>
      ) : (<>

      {triageMode && (
        <NeedsYouTriageBar
          selected={triageSelected}
          columnCount={personCards.length}
          onSelectAll={() => setTriageSel(new Set(needsYouIds))}
          onClear={() => setTriageSel(new Set())}
          onExit={exitTriage}
          onFinished={r => {
            // Drop the cards that changed; keep skipped/failed ones selected so
            // they can be looked at or retried.
            const changed = new Set(r.items.filter(i => i.result === 'ok').map(i => i.objective_id))
            setTriageSel(prev => new Set([...prev].filter(id => !changed.has(id))))
          }}
        />
      )}
      {isMobile ? (
        // Phone (Figma 38:395): one lane at a time under a tab row.
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          <Tabs
            label="Board lanes"
            items={columns.map(l => ({ key: l, label: LANE_META[l].short, count: grouped[l].length }))}
            value={shownMobileLane}
            onChange={k => setMobileLane(k as BoardLane)}
            className="px-3"
            rootClassName="flex min-h-0 flex-1 flex-col"
            panelClassName="flex min-h-0 flex-1 flex-col p-3"
          >
            {renderLane(shownMobileLane, true)}
          </Tabs>
        </div>
      ) : (
        <ColumnScroller className="relative flex min-h-0 min-w-0 flex-1 gap-3 overflow-x-auto overscroll-x-contain p-3 sm:p-4">
          {columns.map(lane => renderLane(lane, false))}
        </ColumnScroller>
      )}
      </>)}

      {/* Mounted only while open, like ObjectiveModal below: the board does not
          render the dialog's Modal until someone asks for a workflow. */}
      {workflowOpen && (
        <NewWorkflowDialog
          open
          onClose={() => setWorkflowOpen(false)}
          workspaces={orgOptions.map(o => o.slug)}
          defaultWorkspace={projectWorkspace}
          labelOf={orgLabelOf}
        />
      )}

      <ObjectiveSearchPanel
        open={searchOpen}
        workspace={modalWorkspace}
        onClose={() => setSearchOpen(false)}
        onSelect={openObjectiveById}
      />

      {modalOpen && (
        <ObjectiveModal
          objective={editingObjective}
          workspace={modalWorkspace}
          defaultProjectId={typeof projectSel === 'number' ? projectSel : null}
          onClose={handleModalClose}
          onCreate={createObjectiveInProject}
          onUpdate={updateObjectiveInProject}
          onDelete={deleteObjective}
          onReopen={(id) => {
            const target = editingObjective?.status === 'cancelled' ? 'queue' : 'working'
            void handleChangeStatus(id, target)
            handleModalClose()
          }}
        />
      )}

      {liveDrawerObjective && !sessionObjective && (
        <BoardCardDrawer
          key={liveDrawerObjective.id}
          objective={liveDrawerObjective}
          subCards={childrenByParent.get(liveDrawerObjective.id)}
          onClose={() => setDrawerObjective(null)}
          onChangeStatus={handleChangeStatus}
          onOpenFull={o => setSessionObjective(o)}
          onEdit={o => {
            setDrawerObjective(null)
            handleEditObjective(o)
          }}
          onOpenCard={c => setDrawerObjective(c)}
          workspaceLabel={orgLabelOf}
        />
      )}

      {sessionObjective && (
        <SessionViewer
          objective={sessionObjective}
          chrome="dialog"
          onClose={() => setSessionObjective(null)}
          onChangeStatus={handleChangeStatus}
          onOpenInNewTab={() => openInNewTab(sessionObjective.id)}
          onEdit={() => {
            handleEditObjective(sessionObjective)
            setSessionObjective(null)
          }}
        />
      )}
    </div>
  )
}
