/**
 * Settings → Secrets (obj-2353 / W2 admin surface, cross-org rewrite).
 *
 * The Doppler-replacement admin surface over the native scoped secrets store.
 * The default view for a global admin is now **All scopes**: `GET /secrets` with
 * NO query params returns every summary the caller may see, across every
 * organization and every user, so an admin manages the whole Command Center from
 * one table instead of hunting one bucket at a time. A scope filter still narrows
 * to a single bucket (`GET /secrets?scopeType=&workspace=&userId=`).
 *
 * Because the all-scopes table has NO single page-level scope, every row-level
 * action (Edit / Delete / History / Rollback / Move) derives its scope from the
 * ROW (`s.scopeType`, `s.workspace`, `s.userId`) — never from the filter. Passing
 * the page scope would address the wrong row entirely once the filter is "all".
 *
 * Pickers come from `GET /secrets/principals` (organizations + users the caller
 * may target) — never a raw numeric user-id box again. The same pickers live in
 * the create/edit modal, so a secret can be created at ANY scope from anywhere,
 * and an existing secret can be RE-SCOPED via `POST /secrets/move` without ever
 * re-entering its value (leave the value blank to change only the scope).
 *
 * obj 900749 (clean + clearly secure): one security strip states the three
 * promises (write-only, encrypted + scoped, bots use by name) instead of hint
 * text scattered around; a name search; a compact toolbar; and a Bot access
 * column (global admins) that shows and edits which hosts a bot may send each
 * NAME to through the broker. Bot access edits the broker policy only — never a
 * secret row, value or scope.
 *
 * SECURITY: the raw value is NEVER fetched back — the table shows `••••••` for
 * every key, and setting a new value requires typing it (the server only ever
 * returns metadata summaries). Access is enforced server-side too; this UI just
 * scopes what it offers.
 */
import { RotationFlagsPanel } from './secrets/RotationFlagsPanel'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { useAuth } from '../context/AuthContext'
import { api, ApiError } from '../lib/api'
import { Alert, Button, DataTable, Input, useConfirm } from './ui'
import type {
  SecretScopeType,
  SecretSummary,
  SecretPrincipals,
} from '@operationkit/shared'
import {
  ALL_SCOPES, SCOPE_HINTS, SCOPE_LABELS, SCOPE_ORDER,
  scopeDescription, scopeOf, scopeQuery,
  type Scope, type ScopeFilter,
} from './secrets/scope'
import { SecretRowActions, secretColumns } from './secrets/SecretRow'
import { SecurityStrip } from './secrets/SecurityStrip'
import { BotAccessModal } from './secrets/BotAccessModal'
import { AgentEnvAccessSection } from './secrets/AgentEnvAccessSection'
import { WorkspaceBotSecretsSection } from './secrets/WorkspaceBotSecretsSection'
import { BrokerOffNotice } from './secrets/BrokerOffNotice'
import { setSessionBroker } from './secrets/envPolicy'
import { botAccessStatus, loadBotAccess, type BotAccessState } from './secrets/botAccess'
import { KeyRound, Plus, Search, SearchX } from 'lucide-react'
import { SecretModal } from './secrets/SecretModal'
import { VersionHistoryModal } from './secrets/VersionHistoryModal'
import { AuditLogPanel } from './secrets/AuditLogPanel'
import { Select } from './ui/Select'

export function SecretsPage({ embedded = false }: { embedded?: boolean }) {
  const { user } = useAuth()
  const isGlobalAdmin = user?.role === 'admin'

  // Principals drive every picker (and the slug→name / id→username resolution
  // the scope badges need). Members get only what they may target.
  const [principals, setPrincipals] = useState<SecretPrincipals | null>(null)
  // Memoized so the `?? []` fallback doesn't churn identity every render (the
  // lookup callbacks below feed a useMemo).
  const orgs = useMemo(() => principals?.organizations ?? [], [principals])
  const users = useMemo(() => principals?.users ?? [], [principals])

  // Scope filter. Admins land on the cross-organization all-scopes view.
  const [scopeFilter, setScopeFilter] = useState<ScopeFilter>(isGlobalAdmin ? ALL_SCOPES : 'workspace')
  const [workspace, setWorkspace] = useState<string>('')
  const [userId, setUserId] = useState<string>(String(user?.id ?? ''))

  const [secrets, setSecrets] = useState<SecretSummary[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [modalTarget, setModalTarget] = useState<SecretSummary | null>(null)
  const [modalOpen, setModalOpen] = useState(false)
  const [historyTarget, setHistoryTarget] = useState<SecretSummary | null>(null)
  const [query, setQuery] = useState('')
  // Bot access (obj 900749): global admins only — the policy is install-wide.
  const [botAccess, setBotAccess] = useState<BotAccessState | null>(null)
  const [botTarget, setBotTarget] = useState<SecretSummary | null>(null)
  const { confirm, confirmDialog } = useConfirm()

  // Available scope types depend on role: members cannot address Command Center.
  const scopeOptions = useMemo<SecretScopeType[]>(() => {
    const all: SecretScopeType[] = ['global', 'workspace', 'user', 'workspace_user']
    return principals?.canUseGlobal ? all : all.filter(s => s !== 'global')
  }, [principals?.canUseGlobal])

  const isAllScopes = scopeFilter === ALL_SCOPES
  const needsWorkspace = scopeFilter === 'workspace' || scopeFilter === 'workspace_user'
  const needsUser = scopeFilter === 'user' || scopeFilter === 'workspace_user'

  // ── Lookups for the scope badges ──
  const orgName = useCallback(
    (slug: string | null) => (slug ? orgs.find(o => o.slug === slug)?.name || slug : '—'),
    [orgs],
  )
  const userName = useCallback(
    (id: number | null) => (id == null ? '—' : users.find(u => u.id === id)?.username || `#${id}`),
    [users],
  )

  // Load the pickers once. A principals failure is non-fatal for the table, but
  // it degrades the pickers, so surface it.
  useEffect(() => {
    let cancelled = false
    api.get<SecretPrincipals>('/secrets/principals')
      .then(data => { if (!cancelled) setPrincipals(data) })
      .catch(err => { if (!cancelled) setError(err instanceof Error ? err.message : 'Could not load scope pickers') })
    return () => { cancelled = true }
  }, [])

  const reloadBotAccess = useCallback(async () => {
    if (!isGlobalAdmin) return
    try {
      setBotAccess(await loadBotAccess())
    } catch {
      setBotAccess(null) // column shows "—"; the table itself still works
    }
  }, [isGlobalAdmin])
  useEffect(() => { void reloadBotAccess() }, [reloadBotAccess])

  // obj 902603: the secrets broker switch (session_secret_access). Errors go
  // back to the caller (the notice / section shows them).
  const setBroker = useCallback(async (enabled: boolean) => {
    const r = await setSessionBroker(enabled)
    const on = typeof r?.enabled === 'boolean' ? r.enabled : enabled
    setBotAccess(prev => (prev ? { ...prev, brokerEnabled: on } : prev))
  }, [])
  const brokerOff = isGlobalAdmin && botAccess?.brokerEnabled === false

  // Default the organization picker to the caller's first organization once
  // principals arrive (members typically have exactly one).
  useEffect(() => {
    setWorkspace(prev => prev || orgs[0]?.slug || '')
  }, [orgs])

  const reload = useCallback(async () => {
    setLoading(true)
    setError('')
    try {
      // The all-scopes path is the bare endpoint — NO params. The server returns
      // everything an admin may see, or the member's accessible subset.
      const path = isAllScopes
        ? '/secrets'
        : `/secrets?${scopeQuery({
            scopeType: scopeFilter as SecretScopeType,
            workspace: needsWorkspace ? workspace : null,
            userId: needsUser && userId ? Number(userId) : null,
          })}`
      const data = await api.get<SecretSummary[]>(path)
      setSecrets(data)
    } catch (err) {
      setError(err instanceof ApiError ? err.message : err instanceof Error ? err.message : 'Load failed')
      setSecrets([])
    } finally {
      setLoading(false)
    }
  }, [isAllScopes, scopeFilter, workspace, userId, needsWorkspace, needsUser])

  useEffect(() => {
    // Don't fetch an incomplete scope (e.g. Organization selected but none chosen).
    if (!isAllScopes && needsWorkspace && !workspace) { setSecrets([]); setLoading(false); return }
    if (!isAllScopes && needsUser && !userId) { setSecrets([]); setLoading(false); return }
    void reload()
  }, [reload, isAllScopes, needsWorkspace, needsUser, workspace, userId])

  // Sorted for reading: broadest scope first, then organization, user, key. The
  // all-scopes view additionally breaks on scope type with a group header.
  const rows = useMemo(() => {
    return [...secrets].sort((a, b) =>
      SCOPE_ORDER[a.scopeType] - SCOPE_ORDER[b.scopeType] ||
      orgName(a.workspace).localeCompare(orgName(b.workspace)) ||
      userName(a.userId).localeCompare(userName(b.userId)) ||
      a.key.localeCompare(b.key),
    )
  }, [secrets, orgName, userName])

  // Name / description search over what is loaded (client-side; values are never here to match).
  const visibleRows = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return rows
    return rows.filter(s => s.key.toLowerCase().includes(q) || (s.description ?? '').toLowerCase().includes(q))
  }, [rows, query])

  const orgCount = useMemo(
    () => new Set(secrets.filter(s => s.workspace).map(s => s.workspace)).size,
    [secrets],
  )

  /** The scope a freshly-opened "New" modal should prefill. */
  const defaultNewScope = useMemo<Scope>(() => {
    if (!isAllScopes) {
      return {
        scopeType: scopeFilter as SecretScopeType,
        workspace: needsWorkspace ? workspace || null : null,
        userId: needsUser && userId ? Number(userId) : null,
      }
    }
    // No page scope in the all view: admins default to Command Center, members
    // to their first organization.
    if (principals?.canUseGlobal) return { scopeType: 'global', workspace: null, userId: null }
    return { scopeType: 'workspace', workspace: orgs[0]?.slug || null, userId: null }
  }, [isAllScopes, scopeFilter, workspace, userId, needsWorkspace, needsUser, principals?.canUseGlobal, orgs])

  function openCreate() {
    setModalTarget(null)
    setModalOpen(true)
  }
  function openEdit(s: SecretSummary) {
    setModalTarget(s)
    setModalOpen(true)
  }

  async function handleDelete(s: SecretSummary) {
    if (!(await confirm({
      title: 'Delete secret?',
      message: `'${s.key}' will be permanently removed from ${scopeDescription(s, orgName, userName)}.`,
      confirmLabel: 'Delete',
      danger: true,
    }))) return
    try {
      // Row scope, NOT the page filter — in the all-scopes view there is no page scope.
      const q = scopeQuery(scopeOf(s))
      await api.del<void>(`/secrets?${q}&key=${encodeURIComponent(s.key)}`)
      await reload()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Delete failed')
    }
  }

  // Columns read the lookups and bot-access state; rebuilt only when those change.
  const columns = useMemo(() => secretColumns({
    orgName,
    userName,
    botAccess: s => botAccessStatus(s.key, botAccess),
    onBotAccess: s => (botAccess && !botAccess.blockedKeys.has(s.key) ? () => setBotTarget(s) : undefined),
  }), [orgName, userName, botAccess])

  if (principals && !principals.canUseGlobal && orgs.length === 0) {
    return (
      <div className="flex h-full items-center justify-center text-fg-3 text-base">
        No workspace membership — nothing to manage here. Manage your personal secrets under Settings → Secrets → Mine.
      </div>
    )
  }

  return (
    <div className={embedded ? '' : 'h-full overflow-y-auto p-6'}>
      <div className={embedded ? '' : 'max-w-5xl mx-auto'}>
        <div className={embedded ? 'mb-3 flex items-center justify-between gap-4' : 'mb-4 flex items-center justify-between gap-4'}>
          <div>
            {!embedded && <h1 className="text-xl font-semibold text-fg-0">Secrets</h1>}
            <p className={embedded ? 'text-base text-fg-2' : 'mt-1 text-base text-fg-2'}>
              Keys and tokens your bots and integrations use.
            </p>
          </div>
          <Button
            variant="primary"
            onClick={openCreate}
            leftIcon={<Plus className="h-4 w-4" aria-hidden />}
            className="shrink-0"
          >
            New secret
          </Button>
        </div>

        <SecurityStrip />

        {/* obj 902603 — Bot access does nothing for cards while the secrets broker is off. */}
        {brokerOff && <BrokerOffNotice onTurnOn={() => setBroker(true)} className="mb-4" />}

        {/* obj 718944 — secrets pasted into a card chat, to rotate later (admin, names only). */}
        <RotationFlagsPanel />

        {/* obj 902603 — the enforce-mode env allow list + broker switch (admin, names only). */}
        {isGlobalAdmin && (
          <AgentEnvAccessSection brokerEnabled={botAccess?.brokerEnabled ?? null} onSetBroker={setBroker} />
        )}

        {/* obj 902736 — self-service workspace-wide / per-bot "grant all workspace secrets" (admin, names only). */}
        {isGlobalAdmin && orgs.length > 0 && (
          <WorkspaceBotSecretsSection
            organizations={orgs}
            selectedWorkspace={!isAllScopes && needsWorkspace && workspace ? workspace : undefined}
          />
        )}

        {/* Toolbar: search + scope filter on one line. "All scopes" is the cross-organization admin view. */}
        <div className="mb-3 flex flex-wrap items-center gap-2">
          <div className="min-w-[12rem] flex-1 sm:max-w-xs">
            <Input
              type="search"
              value={query}
              onChange={e => setQuery(e.target.value)}
              placeholder="Search by name"
              aria-label="Search secrets"
              data-testid="secret-search"
              leading={<Search className="h-3.5 w-3.5" />}
            />
          </div>
          <span className="inline-flex" title={isAllScopes ? 'Every secret you may see. Each row acts on its own scope.' : SCOPE_HINTS[scopeFilter as SecretScopeType]}>
            <Select
              value={scopeFilter}
              onChange={v => setScopeFilter(v as ScopeFilter)}
              aria-label="Scope"
            >
              <option value={ALL_SCOPES}>All scopes</option>
              {scopeOptions.map(s => (
                <option key={s} value={s}>{SCOPE_LABELS[s]}</option>
              ))}
            </Select>
          </span>
          {!isAllScopes && needsWorkspace && (
            <Select
              value={workspace}
              onChange={v => setWorkspace(v)}
              aria-label="Workspace"
            >
              <option value="">Workspace…</option>
              {orgs.map(o => (
                <option key={o.slug} value={o.slug}>{o.name}</option>
              ))}
            </Select>
          )}
          {!isAllScopes && needsUser && (
            <span className="inline-flex" title={SCOPE_HINTS.user}>
              <Select
                value={userId}
                onChange={v => setUserId(v)}
                aria-label="User"
              >
                <option value="">User…</option>
                {users.map(u => (
                  <option key={u.id} value={String(u.id)}>{u.username}</option>
                ))}
              </Select>
            </span>
          )}
          {!loading && (
            <p className="ml-auto text-xs text-fg-3" data-testid="secret-count">
              {query.trim() ? `${visibleRows.length} of ` : ''}
              {secrets.length} {secrets.length === 1 ? 'secret' : 'secrets'}
              {isAllScopes && ` across ${orgCount} ${orgCount === 1 ? 'workspace' : 'workspaces'}`}
            </p>
          )}
        </div>
        {!isAllScopes && (
          <p className="-mt-1 mb-3 text-xs text-fg-3">{SCOPE_HINTS[scopeFilter as SecretScopeType]}</p>
        )}

        {error && <Alert tone="alarm" title={error} className="mb-4" />}

        {/* The all-scopes view is grouped by scope type so it reads as
            "everything Command-Center-wide, then per workspace…". Every row
            action acts on the ROW's scope, never the filter. */}
        <DataTable
          aria-label="Secrets"
          columns={columns}
          rows={visibleRows}
          rowKey={s => s.id}
          loading={loading}
          loadingRows={3}
          groupBy={isAllScopes ? s => s.scopeType : undefined}
          groupHeader={k => SCOPE_LABELS[k as SecretScopeType] ?? k}
          mobileTitle={s => <span className="font-mono text-sm">{s.key}</span>}
          rowActionsAlways
          rowActions={s => (
            <SecretRowActions
              secret={s}
              onBotAccess={botAccess && !botAccess.blockedKeys.has(s.key) ? () => setBotTarget(s) : undefined}
              onHistory={() => setHistoryTarget(s)}
              onEdit={() => openEdit(s)}
              onDelete={() => void handleDelete(s)}
            />
          )}
          empty={
            query.trim() && rows.length > 0
              ? {
                  icon: <SearchX className="h-5 w-5" aria-hidden="true" />,
                  title: 'No matches',
                  description: `No secret matches "${query.trim()}".`,
                }
              : {
                  icon: <KeyRound className="h-5 w-5" aria-hidden="true" />,
                  title: isAllScopes ? 'No secrets yet' : 'No secrets at this scope',
                  description: 'Store API keys and tokens once; bots and integrations use them by name.',
                  action: <Button variant="secondary" size="sm" onClick={openCreate}>Add secret</Button>,
                }
          }
        />

        {/* obj 900498 — append-only audit log of every create/rotate/delete/use/reveal attempt. Admin only. */}
        {isGlobalAdmin && <AuditLogPanel refreshToken={secrets} />}
      </div>

      {modalOpen && (
        <SecretModal
          principals={principals}
          initialScope={modalTarget ? scopeOf(modalTarget) : defaultNewScope}
          editing={modalTarget}
          onClose={() => setModalOpen(false)}
          onSaved={async () => { setModalOpen(false); await reload() }}
          // Partial fan-out: refresh the rows that DID land, keep the modal open.
          onRefresh={reload}
        />
      )}
      {historyTarget && (
        // Row scope again — the history/rollback of a row belongs to that row.
        <VersionHistoryModal
          scope={scopeOf(historyTarget)}
          secretKey={historyTarget.key}
          onClose={() => setHistoryTarget(null)}
          onRolledBack={async () => { setHistoryTarget(null); await reload() }}
        />
      )}
      {botTarget && (
        <BotAccessModal
          secret={botTarget}
          entry={botAccess?.policy[botTarget.key] ?? null}
          organizations={orgs}
          brokerEnabled={botAccess?.brokerEnabled ?? null}
          onTurnOnBroker={() => setBroker(true)}
          onClose={() => setBotTarget(null)}
          onSaved={async () => { setBotTarget(null); await reloadBotAccess() }}
        />
      )}
      {confirmDialog}
    </div>
  )
}
