/**
 * Organizations (workspaces) Settings tab — extracted from the old Config page
 * and split into `WorkspaceCreateModal.tsx`, `WorkspaceDetailCard.tsx`, and
 * `WorkspaceConnections.tsx`. Error feedback uses non-blocking `ui/Toaster`.
 */
import { useState, useEffect, useCallback, type FormEvent } from 'react'
import { Boxes, RotateCcw, Trash2 } from 'lucide-react'
import {
  Card, CardHeader, Button, Badge, EmptyState, Skeleton, useConfirm,
} from '../ui'
import { toast } from '../ui/Toaster'
import { useWorkspaces } from '../../hooks/useWorkspaces'
import { useAgents } from '../../hooks/useAgents'
import { useAuth } from '../../context/AuthContext'
import {
  type AgentContext,
  type WorkspacesConfig,
  type WorkspaceProject,
  type WorkspaceRecord,
  type WorkspaceRepo,
} from '@operationkit/shared'
import { api } from '../../lib/api'
import { WorkspaceCreateModal } from './WorkspaceCreateModal'
import {
  WorkspaceDetailCard,
  type KnowledgeFolderInfo,
  type MergedWorkspace,
  type RepoDraft,
} from './WorkspaceDetailCard'

export function WorkspacesTab() {
  const { user } = useAuth()
  const isAdmin = user?.role === 'admin'
  const { workspaces: canonicalWorkspaces, loading: canonicalLoading, refresh: refreshWorkspaces } = useWorkspaces()
  const { slugs: agentSlugs, loading: agentsLoading, labelOf: agentLabelOf } = useAgents()
  const [config, setConfig] = useState<WorkspacesConfig | null>(null)
  const [adminRecords, setAdminRecords] = useState<Record<string, WorkspaceRecord>>({})
  const [repos, setRepos] = useState<Record<string, WorkspaceRepo[]>>({})
  const [loading, setLoading] = useState(true)
  const [expanded, setExpanded] = useState<string | null>(null)
  const [contextContent, setContextContent] = useState<Record<string, string>>({})
  const [poolSaving, setPoolSaving] = useState<string | null>(null)
  const [poolError, setPoolError] = useState<string | null>(null)
  const [kbFolders, setKbFolders] = useState<Record<string, KnowledgeFolderInfo>>({})
  const [kbResetting, setKbResetting] = useState<string | null>(null)

  // Per-workspace repo form state
  const [repoDraft, setRepoDraft] = useState<Record<string, RepoDraft>>({})
  const [repoBusy, setRepoBusy] = useState<string | null>(null)
  const [repoError, setRepoError] = useState<Record<string, string | null>>({})
  const [wsBusy, setWsBusy] = useState<string | null>(null)
  const [repoPathsFixing, setRepoPathsFixing] = useState<string | null>(null)
  const { confirm, confirmDialog } = useConfirm()

  const loadAdminRecords = useCallback(async () => {
    if (!isAdmin) return
    const records = await api.get<WorkspaceRecord[]>('/admin/workspaces').catch(() => [] as WorkspaceRecord[])
    const byslug: Record<string, WorkspaceRecord> = {}
    for (const r of records || []) byslug[r.slug] = r
    setAdminRecords(byslug)
  }, [isAdmin])

  useEffect(() => {
    const configP = api.get<WorkspacesConfig>('/workspaces-config').catch(() => null)
    Promise.all([configP, loadAdminRecords()])
      .then(([cfg]) => setConfig(cfg))
      .finally(() => setLoading(false))
  }, [loadAdminRecords])

  const loadRepos = useCallback(async (slug: string) => {
    if (!isAdmin) return
    try {
      const list = await api.get<WorkspaceRepo[]>(`/admin/workspaces/${slug}/repos`)
      setRepos(prev => ({ ...prev, [slug]: list }))
    } catch {}
  }, [isAdmin])

  const loadKbFolder = useCallback(async (slug: string) => {
    if (!isAdmin) return
    try {
      const info = await api.get<KnowledgeFolderInfo>(`/admin/workspaces/${slug}/knowledge-folder`)
      if (info && Array.isArray(info.missing_stored_paths)) {
        setKbFolders(prev => ({ ...prev, [slug]: info }))
      }
    } catch {}
  }, [isAdmin])

  // obj 902160 — "Reset to default" clears stored vault_path/doc roots.
  async function resetKbFolder(slug: string) {
    setKbResetting(slug)
    try {
      await api.patch(`/admin/workspaces/${slug}`, { vault_path: null, doc_read_roots: [], doc_write_roots: [] })
      await loadKbFolder(slug)
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Failed to reset knowledge folder')
    } finally {
      setKbResetting(null)
    }
  }

  const loadContext = useCallback(async (wsKey: string, contextPath: string) => {
    if (contextContent[wsKey]) return
    try {
      const data = await api.get<{ content: string }>(`/admin/file?path=${encodeURIComponent(contextPath)}`)
      setContextContent(prev => ({ ...prev, [wsKey]: data.content }))
    } catch {}
  }, [contextContent])

  // obj 902580 — a card that could not start links here with ?workspace=<slug>
  // (#repos): open that workspace so its Repos & projects (and any red path
  // warning) are on screen.
  const [linkedWorkspace] = useState<string | null>(() => {
    try { return new URLSearchParams(window.location.search).get('workspace') } catch { return null }
  })
  useEffect(() => {
    if (!linkedWorkspace || loading || canonicalLoading) return
    setExpanded(linkedWorkspace)
    loadRepos(linkedWorkspace)
    loadKbFolder(linkedWorkspace)
    const t = setTimeout(() => {
      document.getElementById(`repos-${linkedWorkspace}`)?.scrollIntoView?.({ block: 'center' })
    }, 300)
    return () => clearTimeout(t)
  }, [linkedWorkspace, loading, canonicalLoading, loadRepos, loadKbFolder])

  function toggleExpand(key: string, ws: MergedWorkspace) {
    const next = expanded === key ? null : key
    setExpanded(next)
    if (next) {
      if (ws.context) loadContext(key, ws.context)
      if (repos[key] === undefined) loadRepos(key)
      if (kbFolders[key] === undefined) loadKbFolder(key)
    }
  }

  const togglePoolAgent = useCallback(
    async (slug: string, agent: AgentContext) => {
      const current = adminRecords[slug]
      if (!current) return
      const pool = current.default_agent_pool
      const next = pool.includes(agent) ? pool.filter(a => a !== agent) : [...pool, agent]
      setPoolSaving(slug)
      setPoolError(null)
      try {
        const updated = await api.patch<WorkspaceRecord>(`/admin/workspaces/${slug}`, { default_agent_pool: next })
        setAdminRecords(prev => ({ ...prev, [slug]: updated }))
      } catch (e) {
        setPoolError(e instanceof Error ? e.message : 'Pool update failed')
      } finally {
        setPoolSaving(null)
      }
    },
    [adminRecords],
  )

  async function restoreWorkspace(slug: string) {
    setWsBusy(slug)
    try {
      await api.patch(`/admin/workspaces/${slug}`, { archived: false })
      await Promise.all([refreshWorkspaces(), loadAdminRecords()])
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Failed to restore workspace')
    } finally {
      setWsBusy(null)
    }
  }

  async function deleteArchivedWorkspace(slug: string, name: string) {
    if (!(await confirm({
      title: 'Delete archived workspace?',
      message: (
        <>
          <span className="block">
            “{name}” will be removed from the archived list. Nothing is permanently deleted: its cards,
            secrets, repos and members are kept, and no other workspace or Shared secret is touched.
          </span>
          <span className="mt-2 block">
            To recover it later, an admin can call <code className="font-mono text-xs">POST /api/admin/workspaces/{slug}/undelete</code> and it returns to this list.
          </span>
        </>
      ),
      confirmLabel: 'Delete workspace',
      danger: true,
    }))) return
    setWsBusy(slug)
    try {
      await api.post(`/admin/workspaces/${slug}/delete`, { confirm: slug })
      await Promise.all([refreshWorkspaces(), loadAdminRecords()])
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Failed to delete workspace')
    } finally {
      setWsBusy(null)
    }
  }

  async function removeWorkspace(slug: string, name: string) {
    if (!(await confirm({
      title: 'Remove workspace?',
      message: `“${name}” will be archived and hidden from the board.`,
      confirmLabel: 'Remove',
      danger: true,
    }))) return
    setWsBusy(slug)
    try {
      await api.del(`/admin/workspaces/${slug}`)
      await Promise.all([refreshWorkspaces(), loadAdminRecords()])
      if (expanded === slug) setExpanded(null)
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Failed to remove workspace')
    } finally {
      setWsBusy(null)
    }
  }

  async function addRepo(slug: string, e: FormEvent) {
    e.preventDefault()
    const draft = repoDraft[slug] || { name: '', github: '', stack: '' }
    const name = draft.name.trim()
    if (!name) { setRepoError(prev => ({ ...prev, [slug]: 'Repo name is required' })); return }
    setRepoBusy(slug)
    setRepoError(prev => ({ ...prev, [slug]: null }))
    try {
      const stack = draft.stack.split(',').map(s => s.trim()).filter(Boolean)
      const created = await api.post<WorkspaceRepo>(`/admin/workspaces/${slug}/repos`, {
        name,
        github: draft.github.trim() || null,
        stack,
      })
      setRepos(prev => ({ ...prev, [slug]: [...(prev[slug] || []), created] }))
      setRepoDraft(prev => ({ ...prev, [slug]: { name: '', github: '', stack: '' } }))
    } catch (e) {
      setRepoError(prev => ({ ...prev, [slug]: e instanceof Error ? e.message : 'Failed to add repo' }))
    } finally {
      setRepoBusy(null)
    }
  }

  async function toggleDocs(slug: string, repo: WorkspaceRepo) {
    try {
      const updated = await api.patch<WorkspaceRepo>(`/admin/workspaces/${slug}/repos/${repo.id}`, {
        docs_enabled: !repo.docs_enabled,
      })
      setRepos(prev => ({
        ...prev,
        [slug]: (prev[slug] || []).map(r => (r.id === repo.id ? { ...updated, code_health: r.code_health } : r)),
      }))
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Failed to update living docs')
    }
  }

  // obj 901770 — the repo's recurring code-health Job.
  async function setCodeHealth(slug: string, repo: WorkspaceRepo, next: { enabled: boolean; cadence?: 'weekly' | 'daily' }) {
    if (next.enabled && !repo.code_health?.enabled) {
      const limits = repo.code_health?.limits
      if (!(await confirm({
        title: 'Turn on code health?',
        message:
          `${next.cadence === 'daily' ? 'Every day' : 'Every Monday'} an agent looks at ${repo.github ?? repo.name} and opens at most one small pull request ` +
          `that cleans up one piece of tech debt (or reports that nothing needed doing). An independent AI review checks every pull request. ` +
          `A small one (up to ${limits?.maxFiles ?? 8} files and ${limits?.maxLines ?? 200} lines, no database, dependency or CI changes) ` +
          `merges itself only when green auto-merge is on; anything bigger waits in Needs You. Nothing is deployed.`,
        confirmLabel: 'Turn on',
      }))) return
    }
    try {
      const status = await api.put<NonNullable<WorkspaceRepo['code_health']>>(
        `/admin/workspaces/${slug}/repos/${repo.id}/code-health`,
        next,
      )
      setRepos(prev => ({
        ...prev,
        [slug]: (prev[slug] || []).map(r => (r.id === repo.id ? { ...r, code_health: status } : r)),
      }))
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Failed to update code health')
    }
  }

  // obj 902580 — "Edit path". The server checks the folder exists and is a git
  // checkout; its refusal message is shown in the form and nothing is saved.
  async function saveRepoPath(slug: string, repo: WorkspaceRepo, repoPath: string): Promise<string | null> {
    try {
      const updated = await api.patch<WorkspaceRepo>(`/admin/workspaces/${slug}/repos/${repo.id}`, { repo_path: repoPath })
      setRepos(prev => ({
        ...prev,
        [slug]: (prev[slug] || []).map(r => (r.id === repo.id ? { ...r, ...updated, code_health: r.code_health } : r)),
      }))
      toast.success(`Saved the folder for ${repo.name}`)
      return null
    } catch (e) {
      return e instanceof Error ? e.message : 'Failed to save the path'
    }
  }

  // obj 902580 — "Fix paths": leftover /home/operator/... paths → the install home's matching folder when it exists.
  async function fixRepoPaths(slug: string) {
    setRepoPathsFixing(slug)
    try {
      const r = await api.post<{ changed: unknown[]; skipped: Array<{ to: string; reason: string }>; repos: WorkspaceRepo[] }>(
        `/admin/workspaces/${slug}/repos/fix-paths`,
      )
      if (Array.isArray(r.repos)) setRepos(prev => ({ ...prev, [slug]: r.repos }))
      const missing = r.skipped.filter(x => x.reason === 'target_missing')
      if (r.changed.length > 0) toast.success(`Fixed ${r.changed.length} repo path${r.changed.length === 1 ? '' : 's'}`)
      if (missing.length > 0) {
        toast.error(`Not fixed: ${missing.map(x => x.to).join(', ')} does not exist on this server either. Use Edit path.`)
      } else if (r.changed.length === 0) {
        toast.info('No leftover paths to fix')
      }
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Failed to fix paths')
    } finally {
      setRepoPathsFixing(null)
    }
  }

  async function removeRepo(slug: string, repo: WorkspaceRepo) {
    if (!(await confirm({
      title: 'Remove repo?',
      message: `“${repo.name}” will be removed from this workspace.`,
      confirmLabel: 'Remove',
      danger: true,
    }))) return
    try {
      await api.del(`/admin/workspaces/${slug}/repos/${repo.id}`)
      setRepos(prev => ({ ...prev, [slug]: (prev[slug] || []).filter(r => r.id !== repo.id) }))
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Failed to remove repo')
    }
  }

  if (loading || canonicalLoading) {
    return (
      <div className="space-y-3">
        {Array.from({ length: 4 }).map((_, i) => (
          <Card key={i} inset>
            <div className="flex items-center justify-between p-4">
              <div className="space-y-2">
                <Skeleton className="h-4 w-36" />
                <Skeleton className="h-3 w-52" />
              </div>
              <Skeleton className="h-7 w-7 rounded-md" />
            </div>
          </Card>
        ))}
      </div>
    )
  }

  const metaBySlug = config?.workspaces ?? {}
  const archivedWorkspaces = Object.values(adminRecords)
    .filter(r => r.archived)
    .sort((a, b) => a.sort_order - b.sort_order || a.slug.localeCompare(b.slug))
  const archivedSlugs = new Set(archivedWorkspaces.map(r => r.slug))

  const workspaces: Array<[string, MergedWorkspace]> = canonicalWorkspaces.filter(w => !archivedSlugs.has(w.slug)).map(w => {
    const meta = metaBySlug[w.slug]
    return [w.slug, {
      name: meta?.name ?? w.name,
      description: meta?.description ?? '',
      projects: (Array.isArray(meta?.projects) ? meta.projects : [])
        .filter((p): p is WorkspaceProject => !!p && typeof p === 'object' && typeof p.name === 'string')
        .map(p => ({ ...p, stack: Array.isArray(p.stack) ? p.stack : [] })),
      knowledge: meta?.knowledge,
      context: meta?.context ?? null,
    }]
  })

  function draftFor(slug: string): RepoDraft {
    return repoDraft[slug] || { name: '', github: '', stack: '' }
  }
  function setDraft(slug: string, patch: Partial<RepoDraft>) {
    setRepoDraft(prev => ({ ...prev, [slug]: { ...draftFor(slug), ...patch } }))
  }

  return (
    <div className="space-y-4">
      {confirmDialog}
      {isAdmin && (
        <WorkspaceCreateModal
          onCreated={async () => { await Promise.all([refreshWorkspaces(), loadAdminRecords()]) }}
        />
      )}

      {workspaces.length === 0 && (
        <Card>
          <EmptyState
            icon={<Boxes className="h-5 w-5" />}
            title="No workspaces"
            description="A workspace is a boundary — its own board, secrets and users. Create one when a project or team needs to be kept separate from the rest."
          />
        </Card>
      )}

      <div data-testid="active-organizations" className="space-y-4">
        {isAdmin && archivedWorkspaces.length > 0 && workspaces.length > 0 && (
          <div className="px-1 text-xs font-medium uppercase tracking-eyebrow text-fg-3">
            Active workspaces ({workspaces.length})
          </div>
        )}
        {workspaces.map(([key, ws]) => (
          <WorkspaceDetailCard
            key={key}
            slug={key}
            ws={ws}
            isAdmin={isAdmin}
            isOpen={expanded === key}
            wsBusy={wsBusy === key}
            dbRepos={repos[key] || []}
            adminRecord={adminRecords[key]}
            kbFolder={kbFolders[key]}
            kbResetting={kbResetting === key}
            agentSlugs={agentSlugs}
            agentsLoading={agentsLoading}
            agentLabelOf={agentLabelOf}
            poolSaving={poolSaving === key}
            poolError={poolError}
            repoDraft={draftFor(key)}
            repoBusy={repoBusy === key}
            repoError={repoError[key] ?? null}
            contextContent={contextContent[key]}
            onToggleExpand={() => toggleExpand(key, ws)}
            onRemoveWorkspace={() => void removeWorkspace(key, ws.name)}
            onResetKbFolder={() => void resetKbFolder(key)}
            onTogglePoolAgent={a => void togglePoolAgent(key, a)}
            onToggleDocs={repo => void toggleDocs(key, repo)}
            onSetCodeHealth={(repo, next) => void setCodeHealth(key, repo, next)}
            onRemoveRepo={repo => void removeRepo(key, repo)}
            onSaveRepoPath={(repo, p) => saveRepoPath(key, repo, p)}
            onFixRepoPaths={() => void fixRepoPaths(key)}
            repoPathsFixing={repoPathsFixing === key}
            onDraftChange={patch => setDraft(key, patch)}
            onAddRepo={e => void addRepo(key, e)}
            onReloadRepos={() => void loadRepos(key)}
          />
        ))}
      </div>

      {isAdmin && archivedWorkspaces.length > 0 && (
        <Card inset data-testid="archived-organizations">
          <CardHeader title={`Archived workspaces (${archivedWorkspaces.length})`} eyebrow="Hidden from the board" />
          <div className="divide-y divide-line">
            {archivedWorkspaces.map(r => (
              <div key={r.slug} className="flex items-center gap-2 px-4 py-3">
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <h3 className="font-display text-base font-semibold text-fg-2">{r.name || r.slug}</h3>
                    <span className="font-mono text-xs text-fg-3">{r.slug}</span>
                    <Badge tone="neutral">archived</Badge>
                  </div>
                </div>
                <Button
                  size="sm"
                  variant="secondary"
                  leftIcon={<RotateCcw className="h-3.5 w-3.5" />}
                  disabled={wsBusy === r.slug}
                  onClick={() => restoreWorkspace(r.slug)}
                >
                  {wsBusy === r.slug ? 'Restoring…' : 'Restore'}
                </Button>
                <Button
                  size="sm"
                  variant="danger"
                  leftIcon={<Trash2 className="h-3.5 w-3.5" />}
                  disabled={wsBusy === r.slug}
                  data-testid={`delete-archived-${r.slug}`}
                  onClick={() => deleteArchivedWorkspace(r.slug, r.name || r.slug)}
                >
                  Delete
                </Button>
              </div>
            ))}
          </div>
        </Card>
      )}
    </div>
  )
}
