/**
 * Expandable workspace detail card: knowledge folder, QMD metadata, agent pool,
 * repos & projects, connections, and context preview.
 */
import { useState, type FormEvent } from 'react'
import { ChevronRight, FolderOpen, Pencil, Plus, RotateCcw, Trash2, TriangleAlert, Wrench } from 'lucide-react'
import type {
  AgentContext,
  WorkspaceConfig,
  WorkspaceProject,
  WorkspaceRecord,
  WorkspaceRepo,
} from '@operationkit/shared'
import { Alert, Badge, Button, Card, Field, Input, RowActions, SettingsSection, Skeleton, cn } from '../ui'
import { WorkspaceConnections } from './WorkspaceConnections'

// Per-slug shape: canonical name from the DB, project/knowledge/context overlaid
// from the legacy JSON config when present.
export interface MergedWorkspace {
  name: string
  description: string
  projects: WorkspaceProject[]
  knowledge: WorkspaceConfig['knowledge'] | undefined
  context: string | null
}

// obj 902160 — what GET /api/admin/workspaces/:slug/knowledge-folder returns.
export interface KnowledgeFolderInfo {
  vault_path: string | null
  doc_read_roots: string[]
  doc_write_roots: string[]
  effective_path: string | null
  effective_path_exists: boolean
  effective_path_markdown_count: number | null
  default_path: string
  default_path_exists: boolean
  default_path_markdown_count: number | null
  using_default: boolean
  dual_folders_exist: boolean
  missing_stored_paths: string[]
}

export interface RepoDraft {
  name: string
  github: string
  stack: string
}

export interface WorkspaceDetailCardProps {
  slug: string
  ws: MergedWorkspace
  isAdmin: boolean
  isOpen: boolean
  wsBusy: boolean
  dbRepos: WorkspaceRepo[]
  adminRecord: WorkspaceRecord | undefined
  kbFolder: KnowledgeFolderInfo | undefined
  kbResetting: boolean
  agentSlugs: AgentContext[]
  agentsLoading: boolean
  agentLabelOf: (slug: AgentContext) => string
  poolSaving: boolean
  poolError: string | null
  repoDraft: RepoDraft
  repoBusy: boolean
  repoError: string | null
  contextContent: string | undefined
  onToggleExpand: () => void
  onRemoveWorkspace: () => void
  onResetKbFolder: () => void
  onTogglePoolAgent: (agent: AgentContext) => void
  onToggleDocs: (repo: WorkspaceRepo) => void
  onSetCodeHealth: (repo: WorkspaceRepo, next: { enabled: boolean; cadence?: 'weekly' | 'daily' }) => void
  onRemoveRepo: (repo: WorkspaceRepo) => void
  /** obj 902580 — save a new checkout path; resolves to an error message, or null when saved. */
  onSaveRepoPath: (repo: WorkspaceRepo, repoPath: string) => Promise<string | null>
  /** obj 902580 — rewrite leftover /home/operator/... paths (server checks the target exists). */
  onFixRepoPaths: () => void
  repoPathsFixing: boolean
  onDraftChange: (patch: Partial<RepoDraft>) => void
  onAddRepo: (e: FormEvent) => void
  onReloadRepos: () => void
}

export function WorkspaceDetailCard({
  slug,
  ws,
  isAdmin,
  isOpen,
  wsBusy,
  dbRepos,
  adminRecord,
  kbFolder,
  kbResetting,
  agentSlugs,
  agentsLoading,
  agentLabelOf,
  poolSaving,
  poolError,
  repoDraft,
  repoBusy,
  repoError,
  contextContent,
  onToggleExpand,
  onRemoveWorkspace,
  onResetKbFolder,
  onTogglePoolAgent,
  onToggleDocs,
  onSetCodeHealth,
  onRemoveRepo,
  onSaveRepoPath,
  onFixRepoPaths,
  repoPathsFixing,
  onDraftChange,
  onAddRepo,
  onReloadRepos,
}: WorkspaceDetailCardProps) {
  // obj 902580 — the repo row whose "Edit path" form is open.
  const [editingRepoId, setEditingRepoId] = useState<number | null>(null)
  const [pathDraft, setPathDraft] = useState('')
  const [pathError, setPathError] = useState<string | null>(null)
  const [pathSaving, setPathSaving] = useState(false)
  function openEditPath(repo: WorkspaceRepo) {
    setEditingRepoId(repo.id)
    setPathDraft(repo.repo_path ?? '')
    setPathError(null)
  }
  async function savePath(e: FormEvent, repo: WorkspaceRepo) {
    e.preventDefault()
    setPathSaving(true)
    setPathError(null)
    try {
      const err = await onSaveRepoPath(repo, pathDraft)
      if (err) setPathError(err)
      else setEditingRepoId(null)
    } finally {
      setPathSaving(false)
    }
  }
  return (
    <Card inset>
      {/* Header row */}
      <div className="flex items-center gap-2 px-4 py-3">
        <button type="button" onClick={onToggleExpand} aria-expanded={isOpen} className="flex min-h-8 min-w-0 flex-1 items-center gap-3 rounded-md text-left outline-none focus-visible:ring-2 focus-visible:ring-accent/50">
          <ChevronRight className={cn('h-4 w-4 shrink-0 text-fg-3 transition-transform', isOpen && 'rotate-90')} />
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="font-display text-base font-semibold text-fg-0">{ws.name}</h3>
              <span className="font-mono text-xs text-fg-3">{slug}</span>
              <Badge tone="neutral">{ws.projects.length + dbRepos.length} {ws.projects.length + dbRepos.length === 1 ? 'repo' : 'repos'}</Badge>
            </div>
            {ws.description && <p className="mt-0.5 truncate text-xs text-fg-3">{ws.description}</p>}
          </div>
        </button>
        {isAdmin && (
          <RowActions
            label={`Actions for ${ws.name}`}
            actions={[{
              label: 'Remove workspace',
              icon: <Trash2 className="h-3.5 w-3.5" />,
              danger: true,
              disabled: wsBusy,
              onSelect: onRemoveWorkspace,
            }]}
          />
        )}
      </div>

      {isOpen && (
        <div className="space-y-4 border-t border-line p-4">
          {/* Knowledge folder (admin) — obj 902160 */}
          {isAdmin && (
            <SettingsSection title="Knowledge folder" level={3}>
              {!kbFolder && <Skeleton className="h-10 w-full" />}
              {kbFolder && (() => {
                const storedPaths = [...new Set([
                  ...(kbFolder.vault_path ? [kbFolder.vault_path] : []),
                  ...kbFolder.doc_read_roots,
                  ...kbFolder.doc_write_roots,
                ])]
                const resetButton = (
                  <Button
                    size="sm"
                    variant="secondary"
                    leftIcon={<RotateCcw className="h-3.5 w-3.5" />}
                    disabled={kbResetting}
                    onClick={onResetKbFolder}
                  >
                    {kbResetting ? 'Resetting…' : 'Reset to default'}
                  </Button>
                )
                return (
                  <div className="space-y-2">
                    <div className="flex flex-wrap items-center gap-2 rounded-md border border-line bg-surface-1 px-3 py-2">
                      <FolderOpen className="h-4 w-4 shrink-0 text-fg-3" />
                      <span className="truncate font-mono text-xs text-fg-1">{kbFolder.effective_path ?? '(none)'}</span>
                      {kbFolder.using_default && <Badge tone="neutral">default</Badge>}
                      {!kbFolder.effective_path_exists && (
                        <Badge tone="alarm">missing on this server</Badge>
                      )}
                    </div>
                    {storedPaths.length > 0 && (
                      <div className="rounded-md border border-line bg-surface-1 px-3 py-2 text-xs text-fg-2">
                        <div className="font-medium text-fg-1">Stored path{storedPaths.length > 1 ? 's' : ''}</div>
                        <ul className="mt-1 list-inside list-disc space-y-0.5 font-mono">
                          {storedPaths.map(p => <li key={p}>{p}</li>)}
                        </ul>
                      </div>
                    )}
                    {kbFolder.missing_stored_paths.length > 0 && (
                      <Alert
                        tone="alarm"
                        title={
                          <span className="inline-flex items-center gap-1.5">
                            <TriangleAlert className="h-3.5 w-3.5" />
                            A stored folder for this workspace does not exist on this server
                          </span>
                        }
                      >
                        <div className="space-y-2 text-xs">
                          <ul className="list-inside list-disc space-y-0.5 font-mono">
                            {kbFolder.missing_stored_paths.map(p => <li key={p}>{p}</li>)}
                          </ul>
                          <p>
                            Card sessions and members fall back to the default folder above when it exists.
                            Reset clears the stored path(s) so this workspace always uses the default.
                          </p>
                          {resetButton}
                        </div>
                      </Alert>
                    )}
                    {kbFolder.dual_folders_exist && (
                      <Alert
                        tone="alarm"
                        title={
                          <span className="inline-flex items-center gap-1.5">
                            <TriangleAlert className="h-3.5 w-3.5" />
                            Two knowledge folders exist for this workspace
                          </span>
                        }
                      >
                        <div className="space-y-2 text-xs">
                          <p>
                            The stored folder and the default folder both exist on this server and are
                            different — notes may be split between them. Resetting does not move or
                            delete any files; move the ones you want to keep into the default folder
                            first.
                          </p>
                          <ul className="list-inside list-disc space-y-0.5 font-mono">
                            <li>
                              {kbFolder.effective_path} — {kbFolder.effective_path_markdown_count ?? '?'} markdown file(s) (in use now)
                            </li>
                            <li>
                              {kbFolder.default_path} — {kbFolder.default_path_markdown_count ?? '?'} markdown file(s) (default)
                            </li>
                          </ul>
                          {resetButton}
                        </div>
                      </Alert>
                    )}
                    {!kbFolder.using_default && kbFolder.missing_stored_paths.length === 0 && !kbFolder.dual_folders_exist && (
                      <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-line bg-surface-1 px-3 py-2 text-xs text-fg-2">
                        <span>This workspace uses a custom folder instead of the default one above.</span>
                        {resetButton}
                      </div>
                    )}
                  </div>
                )
              })()}
            </SettingsSection>
          )}

          {/* Knowledge */}
          {ws.knowledge && (
            <SettingsSection title="Knowledge" level={3}>
              <div className="flex flex-wrap gap-2">
                <Badge tone="neutral" mono>qmd: {ws.knowledge.qmd_collection}</Badge>
                {ws.knowledge.qmd_filter && <Badge tone="neutral" mono>{ws.knowledge.qmd_filter}</Badge>}
              </div>
            </SettingsSection>
          )}

          {/* Agent pool (admin) */}
          {isAdmin && adminRecord && (
            <SettingsSection
              title="Agent pool"
              level={3}
              actions={poolSaving ? <span className="text-xs text-fg-3">saving…</span> : undefined}
            >
              <div className="flex flex-wrap gap-1.5">
                {agentsLoading && <Skeleton className="h-7 w-56" />}
                {agentSlugs.map(a => {
                  const on = adminRecord.default_agent_pool.includes(a)
                  return (
                    <button
                      key={a}
                      type="button"
                      aria-pressed={on}
                      onClick={() => onTogglePoolAgent(a)}
                      disabled={poolSaving}
                      className={cn(
                        'rounded-md border px-2 py-1 text-xs font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-accent/50 disabled:opacity-50',
                        on
                          ? 'border-[color:var(--accent-line)] bg-surface-2 text-accent'
                          : 'border-line bg-surface-1 text-fg-3 hover:text-fg-1',
                      )}
                    >
                      {agentLabelOf(a)}
                    </button>
                  )
                })}
              </div>
              <p className="mt-1.5 text-xs text-fg-3">
                {adminRecord.default_agent_pool.length === 0
                  ? 'Empty pool — every bot is allowed (the default).'
                  : 'Only bots above can be assigned to cards in this workspace.'}
              </p>
              {poolError && !poolSaving && <Alert tone="alarm" title={poolError} className="mt-2" />}
            </SettingsSection>
          )}

          {/* Repos */}
          <SettingsSection title="Repos & projects" level={3}>
            <div className="space-y-2" id={`repos-${slug}`}>
              {dbRepos.map(repo => (
                <div key={`db-${repo.id}`} className="space-y-2 rounded-md border border-line bg-surface-1 px-3 py-2.5">
                <div className="flex items-center justify-between gap-3">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-sm font-medium text-fg-0">{repo.name}</span>
                      {repo.github && (
                        <a href={`https://github.com/${repo.github}`} target="_blank" rel="noopener noreferrer"
                           className="font-mono text-xs text-status-working hover:underline">{repo.github}</a>
                      )}
                      {(repo.stack ?? []).map(s => <Badge key={s} tone="neutral">{s}</Badge>)}
                      {repo.docs_enabled && <Badge tone="verify">living docs</Badge>}
                      {repo.code_health?.enabled && (
                        <Badge tone={repo.code_health.paused ? 'neutral' : 'verify'}>
                          {`code health · ${repo.code_health.cadence}${repo.code_health.paused ? ' · paused' : ''}`}
                        </Badge>
                      )}
                    </div>
                    {repo.description && <p className="mt-0.5 text-xs text-fg-3">{repo.description}</p>}
                    {repo.repo_path && (
                      <p className="mt-0.5 font-mono text-xs text-fg-3">{repo.repo_path} · {repo.docs_path || 'docs/product'}</p>
                    )}
                    {repo.path_exists === false && (
                      <Badge tone="alarm">missing on this server</Badge>
                    )}
                  </div>
                  {isAdmin && (
                    <RowActions
                      label={`Actions for ${repo.name}`}
                      actions={[
                        { label: repo.docs_enabled ? 'Pause docs' : 'Live docs', onSelect: () => onToggleDocs(repo) },
                        ...(repo.code_health?.enabled
                          ? [
                              repo.code_health.cadence === 'weekly'
                                ? { label: 'Code health daily', onSelect: () => onSetCodeHealth(repo, { enabled: true, cadence: 'daily' }) }
                                : { label: 'Code health weekly', onSelect: () => onSetCodeHealth(repo, { enabled: true, cadence: 'weekly' }) },
                              { label: 'Stop code health', onSelect: () => onSetCodeHealth(repo, { enabled: false }) },
                            ]
                          : [{
                              label: 'Code health weekly',
                              disabled: !!repo.code_health?.unavailable,
                              onSelect: () => onSetCodeHealth(repo, { enabled: true, cadence: 'weekly' }),
                            }]),
                        { label: 'Edit path', icon: <Pencil className="h-3.5 w-3.5" />, onSelect: () => openEditPath(repo) },
                        { label: 'Remove repo', icon: <Trash2 className="h-3.5 w-3.5" />, danger: true, onSelect: () => onRemoveRepo(repo) },
                      ]}
                    />
                  )}
                </div>
                {/* obj 902580 — the stored checkout folder is missing on this server. */}
                {repo.path_exists === false && (
                  <Alert
                    tone="alarm"
                    data-testid={`repo-path-missing-${repo.id}`}
                    title={
                      <span className="inline-flex items-center gap-1.5">
                        <TriangleAlert className="h-3.5 w-3.5" />
                        The stored folder for this repo does not exist on this server
                      </span>
                    }
                  >
                    <div className="space-y-2 text-xs">
                      <ul className="list-inside list-disc space-y-0.5 font-mono">
                        <li>{repo.repo_path}</li>
                      </ul>
                      <p>
                        Cards on project “{repo.name}” cannot start until this points at a real checkout.
                        Edit path saves only a folder that exists on this server and has a .git inside.
                      </p>
                      {isAdmin && (
                        <div className="flex flex-wrap gap-2">
                          <Button size="sm" variant="secondary" leftIcon={<Pencil className="h-3.5 w-3.5" />} onClick={() => openEditPath(repo)}>
                            Edit path
                          </Button>
                          {(repo.repo_path ?? '').startsWith('/home/operator/') && (
                            <Button size="sm" variant="secondary" leftIcon={<Wrench className="h-3.5 w-3.5" />} disabled={repoPathsFixing} onClick={onFixRepoPaths}>
                              {repoPathsFixing ? 'Fixing…' : 'Fix paths'}
                            </Button>
                          )}
                        </div>
                      )}
                    </div>
                  </Alert>
                )}
                {isAdmin && editingRepoId === repo.id && (
                  <form onSubmit={e => void savePath(e, repo)} className="space-y-2 rounded-md border border-line bg-surface-0 p-3">
                    <Field label="Folder of the checkout on this server" id={`repo-path-${repo.id}`} hint="Absolute path to a git checkout on this server (a folder with .git inside)">
                      <Input className="font-mono" value={pathDraft} autoFocus
                             onChange={e => setPathDraft(e.target.value)} />
                    </Field>
                    {pathError && <Alert tone="alarm" title={pathError} />}
                    <div className="flex justify-end gap-2">
                      <Button type="button" size="sm" variant="ghost" onClick={() => setEditingRepoId(null)}>Cancel</Button>
                      <Button type="submit" size="sm" variant="primary" disabled={pathSaving}>
                        {pathSaving ? 'Saving…' : 'Save path'}
                      </Button>
                    </div>
                  </form>
                )}
                </div>
              ))}
              {ws.projects.map(proj => (
                <div key={`cfg-${proj.name}`} className="flex items-center justify-between gap-3 rounded-md border border-line-soft bg-surface-1 px-3 py-2.5">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-sm font-medium text-fg-1">{proj.name}</span>
                      {proj.github && (
                        <a href={`https://github.com/${proj.github}`} target="_blank" rel="noopener noreferrer"
                           className="font-mono text-xs text-status-working hover:underline">{proj.github}</a>
                      )}
                      {proj.stack.map(s => <Badge key={s} tone="neutral">{s}</Badge>)}
                    </div>
                    {proj.description && <p className="mt-0.5 text-xs text-fg-3">{proj.description}</p>}
                  </div>
                  <Badge tone="neutral">config</Badge>
                </div>
              ))}
              {dbRepos.length === 0 && ws.projects.length === 0 && (
                <p className="text-xs text-fg-3">No repos yet.</p>
              )}
            </div>

            {isAdmin && (
              <form onSubmit={onAddRepo} className="mt-3 grid grid-cols-1 gap-3 rounded-md border border-line bg-surface-1 p-3 sm:grid-cols-[1fr_1fr_1fr_auto] sm:items-end">
                <Field label="Repo name" id={`repo-name-${slug}`}>
                  <Input placeholder="my-app" value={repoDraft.name}
                         onChange={e => onDraftChange({ name: e.target.value })} />
                </Field>
                <Field label="GitHub repo" id={`repo-github-${slug}`} optional>
                  <Input className="font-mono" placeholder="owner/repo" value={repoDraft.github}
                         onChange={e => onDraftChange({ github: e.target.value })} />
                </Field>
                <Field label="Stack, comma-separated" id={`repo-stack-${slug}`} optional>
                  <Input placeholder="react, supabase" value={repoDraft.stack}
                         onChange={e => onDraftChange({ stack: e.target.value })} />
                </Field>
                <Button type="submit" variant="secondary" disabled={repoBusy}
                        leftIcon={<Plus className="h-4 w-4" />} className="shrink-0">
                  {repoBusy ? 'Adding…' : 'Add repo'}
                </Button>
              </form>
            )}
            {repoError && <Alert tone="alarm" title={repoError} className="mt-2" />}
          </SettingsSection>

          {isAdmin && (
            <WorkspaceConnections slug={slug} onRepoAdded={onReloadRepos} />
          )}

          {contextContent && (
            <SettingsSection title="Context file" level={3}>
              <pre className="max-h-64 overflow-auto rounded-md border border-line bg-surface-1 p-3 font-mono text-xs leading-relaxed text-fg-2 whitespace-pre-wrap">
                {contextContent}
              </pre>
            </SettingsSection>
          )}
        </div>
      )}
    </Card>
  )
}
