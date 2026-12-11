/**
 * Settings → Secrets → Workspace bot secret access (obj 902736). Global admin only.
 *
 * Self-service admin control to grant "all current + future secrets in this
 * workspace" to every bot in a workspace at once, or to one bot at a time.
 * Strictly workspace-scoped: never touches another workspace or Shared secrets,
 * and never fetches, stores or displays a secret value — names and counts only.
 */
import { useCallback, useEffect, useState } from 'react'
import { api } from '../../lib/api'
import { Alert, Badge, Button, SettingsSection } from '../ui'
import { Select } from '../ui/Select'

export interface WorkspaceBotSecretRow {
  slug: string
  name: string
  all_secrets: { enabled: boolean; mode: 'read' | 'write'; is_default?: boolean }
  full_access_here: boolean
  usable_count: number
  total_count: number
}

export interface WorkspaceSecretAccessOverview {
  workspace: string
  secret_count: number
  needs_host: Array<{ name: string; suggestions: Array<{ host: string; source: string; from?: string }> }>
  bots: WorkspaceBotSecretRow[]
}

interface GrantAllResponse {
  result: {
    workspace: string
    mode: 'read' | 'write'
    granted: string[]
    already_enabled: string[]
    skipped_full_access: string[]
    hosts_confirmed: string[]
    secret_count: number
  }
  workspace_secret_access: WorkspaceSecretAccessOverview
}

interface Props {
  organizations: Array<{ slug: string; name: string }>
  selectedWorkspace?: string
}

export function WorkspaceBotSecretsSection({ organizations, selectedWorkspace }: Props) {
  const [ws, setWs] = useState<string>(selectedWorkspace || organizations[0]?.slug || '')
  const [mode, setMode] = useState<'write' | 'read'>('write')
  const [overview, setOverview] = useState<WorkspaceSecretAccessOverview | null>(null)
  const [loading, setLoading] = useState(false)
  const [busyKey, setBusyKey] = useState<string | null>(null)
  const [error, setError] = useState('')
  const [note, setNote] = useState('')

  useEffect(() => {
    if (selectedWorkspace && organizations.some(o => o.slug === selectedWorkspace)) {
      setWs(selectedWorkspace)
    } else if (!ws && organizations[0]?.slug) {
      setWs(organizations[0].slug)
    }
  }, [organizations, selectedWorkspace, ws])

  const load = useCallback(async (targetWs: string) => {
    if (!targetWs) { setOverview(null); return }
    setLoading(true)
    setError('')
    try {
      const r = await api.get<{ workspace_secret_access?: WorkspaceSecretAccessOverview } | null>(
        `/agent-chat/workspaces/${encodeURIComponent(targetWs)}/secret-access`,
      )
      setOverview(r?.workspace_secret_access ?? null)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load workspace bot secret access.')
      setOverview(null)
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => { void load(ws) }, [load, ws])

  if (organizations.length === 0) return null

  const grant = async (slugs?: string[]) => {
    if (!ws) return
    const key = slugs ? `bot:${slugs[0]}` : 'all'
    setBusyKey(key)
    setError('')
    setNote('')
    try {
      const r = await api.post<GrantAllResponse>(
        `/agent-chat/workspaces/${encodeURIComponent(ws)}/secret-access/grant-all`,
        slugs ? { mode, slugs } : { mode },
      )
      if (r.workspace_secret_access) setOverview(r.workspace_secret_access)
      const res = r.result
      const modeLabel = res.mode === 'write' ? 'read and write' : 'read only'
      const parts = [
        res.granted.length ? `granted (${modeLabel}) to ${res.granted.length} bot${res.granted.length === 1 ? '' : 's'}` : '',
        res.already_enabled.length ? `${res.already_enabled.length} already enabled` : '',
        res.skipped_full_access.length ? `${res.skipped_full_access.length} skipped (Full access blocks secrets)` : '',
      ].filter(Boolean)
      setNote(parts.length ? `${ws}: ${parts.join(', ')}.` : `${ws}: no eligible bots to update.`)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not grant secret access.')
    } finally {
      setBusyKey(null)
    }
  }

  const eligibleCount = overview ? overview.bots.filter(b => !b.full_access_here).length : 0
  const enabledCount = overview ? overview.bots.filter(b => !b.full_access_here && b.all_secrets.enabled).length : 0

  return (
    <SettingsSection
      id="workspace-bot-secrets"
      level={3}
      title="Bot secret access by workspace"
      description="Bots default to all secrets stored in their own workspace (current and future). Use this panel to grant all workspace secrets to one bot or every bot in a workspace in one click. Cross-workspace isolation always stays on."
      className="mb-4 rounded-lg border border-line p-4"
    >
      <div data-testid="workspace-bot-secrets">
        {error && <Alert tone="alarm" title={error} className="mb-3" data-testid="workspace-bot-secrets-error" />}
        {note && <Alert tone="info" title={note} className="mb-3" data-testid="workspace-bot-secrets-note" />}

        <div className="mb-3 flex flex-wrap items-center gap-2">
          <Select value={ws} onChange={v => { setNote(''); setWs(v) }} aria-label="Workspace for bot secret access">
            {organizations.map(o => (
              <option key={o.slug} value={o.slug}>{o.name}</option>
            ))}
          </Select>
          <Select
            value={mode}
            onChange={v => setMode(v === 'read' ? 'read' : 'write')}
            aria-label="Workspace secret access mode"
          >
            <option value="write">Read and write (all methods)</option>
            <option value="read">Read only (GET, HEAD)</option>
          </Select>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            loading={busyKey === 'all'}
            disabled={!ws || loading || eligibleCount === 0}
            onClick={() => void grant()}
            data-testid="grant-all-workspace-bots"
          >
            Grant all secrets to every bot
          </Button>
          {overview && !loading && (
            <span className="ml-auto text-xs text-fg-2" data-testid="workspace-bot-secrets-summary">
              {overview.secret_count} workspace {overview.secret_count === 1 ? 'secret' : 'secrets'} · {enabledCount}/{eligibleCount} bots enabled
            </span>
          )}
        </div>

        {loading && !overview && <p className="text-xs text-fg-3">Loading bots…</p>}

        {overview && overview.bots.length === 0 && (
          <p className="text-xs text-fg-3">No bots have access to {overview.workspace} yet.</p>
        )}

        {overview && overview.bots.length > 0 && (
          <ul className="divide-y divide-line rounded-md border border-line bg-surface-0" data-testid="workspace-bot-secrets-list">
            {overview.bots.map(b => {
              const label = b.full_access_here
                ? 'Full access (secrets blocked)'
                : b.all_secrets.enabled
                  ? b.all_secrets.is_default
                    ? `All secrets (${b.all_secrets.mode}, default)`
                    : `All secrets (${b.all_secrets.mode})`
                  : 'Restricted'
              const alreadyExact = !b.full_access_here && b.all_secrets.enabled && !b.all_secrets.is_default && b.all_secrets.mode === mode
              return (
                <li key={b.slug} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2" data-testid={`workspace-bot-row-${b.slug}`}>
                  <div className="min-w-0">
                    <span className="text-sm font-medium text-fg-0">{b.name}</span>{' '}
                    <span className="font-mono text-xs text-fg-3">{b.slug}</span>
                    <div className="mt-0.5 flex flex-wrap items-center gap-2 text-xs text-fg-2">
                      <Badge tone={b.full_access_here ? 'amber' : b.all_secrets.enabled ? 'neutral' : 'amber'}>{label}</Badge>
                      {!b.full_access_here && (
                        <span>{b.usable_count} of {b.total_count} usable now</span>
                      )}
                    </div>
                  </div>
                  {!b.full_access_here && !alreadyExact && (
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      loading={busyKey === `bot:${b.slug}`}
                      onClick={() => void grant([b.slug])}
                      data-testid={`grant-all-bot-${b.slug}`}
                    >
                      Grant all secrets
                    </Button>
                  )}
                </li>
              )
            })}
          </ul>
        )}

        {overview && overview.needs_host.length > 0 && (
          <p className="mt-2 text-xs text-fg-2" data-testid="workspace-bot-secrets-needs-host">
            {overview.needs_host.length} custom {overview.needs_host.length === 1 ? 'key needs' : 'keys need'} a destination host confirmed once (on a bot&rsquo;s Secret access panel or in Bot access):{' '}
            <span className="font-mono">{overview.needs_host.slice(0, 6).map(h => h.name).join(', ')}</span>
            {overview.needs_host.length > 6 ? ` (+${overview.needs_host.length - 6} more)` : ''}.
          </p>
        )}
      </div>
    </SettingsSection>
  )
}
