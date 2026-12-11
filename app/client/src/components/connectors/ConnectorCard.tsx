/**
 * One connector in Settings → Connectors. Renders entirely from the server's
 * ConnectorSummary, so a new connector needs no client code.
 *
 * Credentials: a pasted token lives in this component's state only until the
 * server accepts it, then it is cleared. Nothing the server returns contains
 * one, and nothing here renders one.
 */
import { useState } from 'react'
import type { ConnectorAccess, ConnectorStatus, ConnectorSummary } from '@operationkit/shared'
import { ChevronDown } from 'lucide-react'
import { Alert, Badge, Button, Card, Field, Input } from '../ui'
import { AccessEditor } from './AccessEditor'
import { fmtDate } from '../account-settings/helpers'
import { GuidedOAuthWizard } from './GuidedOAuthWizard'
import { SharedOAuthAppPanel, type SharedAppInput } from './SharedOAuthAppPanel'

function StateBadge({ status, available }: { status: ConnectorStatus; available: boolean }) {
  if (status.state === 'connected') return <Badge tone="verify">Connected</Badge>
  if (status.state === 'error') return <Badge tone="alarm">Needs attention</Badge>
  if (!available) return <Badge tone="neutral">Not set up</Badge>
  return <Badge tone="neutral">Not connected</Badge>
}

function accessSummary(a: ConnectorAccess): string {
  const agents = a.agents === null ? 'all agents' : a.agents.length === 0 ? 'no agents' : `${a.agents.length} agent${a.agents.length === 1 ? '' : 's'}`
  const ws = a.workspaces === null ? 'every workspace' : a.workspaces.length === 0 ? 'no workspaces' : `${a.workspaces.length} workspace${a.workspaces.length === 1 ? '' : 's'}`
  const delegated = a.allow_delegated ? '' : '; not on work assigned by others'
  return `Used by ${agents} in ${ws}${delegated}`
}

/**
 * Bots the saved rule does not reach (obj 902823), so "all agents" is never
 * shown without the bots it leaves out. Null when the rule means what it says.
 */
export function accessExceptionText(c: Pick<ConnectorSummary, 'name' | 'access_exceptions'>): string | null {
  const ex = c.access_exceptions ?? []
  const names = (reason: string) => ex.filter(e => e.reason === reason).map(e => e.name).join(', ')
  const offList = names('bot_scope')
  const unnamed = names('no_grant')
  const parts: string[] = []
  if (offList) parts.push(`Not ${offList}: ${c.name} is not on the agent's own connector list, so this rule cannot give it.`)
  if (unnamed) parts.push(`Not ${unnamed} until picked by name: "All agents" does not cover ${c.name} for them.`)
  return parts.length ? parts.join(' ') : null
}

export interface ConnectorActions {
  /** Resolves true when the server accepted it (or sent the browser off to sign in). */
  connect: (id: string, fields?: Record<string, string>) => Promise<boolean>
  check: (id: string) => Promise<void>
  disconnect: (c: ConnectorSummary) => Promise<void>
  saveAccess: (id: string, access: ConnectorAccess) => Promise<void>
  /** Optional, opt-in shared third-party OAuth app (Sprint 7.7). Admin only; resolves true on success. */
  saveSharedApp?: (id: string, input: SharedAppInput) => Promise<boolean>
  removeSharedApp?: (id: string) => Promise<boolean>
}

export function ConnectorCard({
  connector: c,
  actions,
  agents,
  workspaces,
  isAdmin = false,
}: {
  connector: ConnectorSummary
  actions: ConnectorActions
  agents: { value: string; label: string }[]
  workspaces: { value: string; label: string }[]
  isAdmin?: boolean
}) {
  const [fields, setFields] = useState<Record<string, string>>({})
  const [busy, setBusy] = useState<'connect' | 'check' | 'disconnect' | null>(null)
  const [showAccess, setShowAccess] = useState(false)
  const [showWizard, setShowWizard] = useState(false)
  const connected = c.status.state !== 'not_connected'
  const hasGuidedWizard = c.auth_path === 'oauth_guided' && c.oauth_setup !== null

  async function run(kind: 'connect' | 'check' | 'disconnect', fn: () => Promise<unknown>) {
    setBusy(kind)
    try {
      const ok = await fn()
      if (kind === 'connect' && ok) setFields({}) // never keep an accepted credential around
    } finally {
      setBusy(null)
    }
  }

  const tokenFields = c.connect.kind === 'token' ? c.connect.fields : []
  const canSubmitToken = tokenFields.every(f => (fields[f.key] ?? '').trim().length > 0)

  return (
    <Card inset className="overflow-hidden">
      <section aria-labelledby={`connector-${c.id}`}>
        <div className="flex flex-wrap items-start justify-between gap-3 p-4 sm:p-5">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <h3 id={`connector-${c.id}`} className="font-display text-lg font-semibold tracking-tight text-fg-0">
                {c.name}
              </h3>
              <StateBadge status={c.status} available={c.available} />
            </div>
            <p className="mt-1 max-w-prose text-sm leading-relaxed text-fg-2">{c.description}</p>
            {c.products.length > 0 && (
              <ul className="mt-3 flex flex-wrap gap-1.5" aria-label={`What ${c.name} covers`}>
                {c.products.map(p => (
                  <li key={p.id} title={p.description}>
                    <Badge>{p.name}</Badge>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>

        <div className="border-t border-line-soft p-4 sm:p-5">
          {connected ? (
            <div className="space-y-4">
              {c.status.error && <Alert tone="alarm" title={c.status.error} />}
              {/* obj 902591: connected, but the grant lacks something agents need
                  (e.g. Google Forms). One button re-runs the connector's sign-in. */}
              {c.status.reconnect && !c.status.error && (
                <Alert tone="amber" title={c.status.reconnect.label} data-testid={`connector-${c.id}-reconnect`}>
                  {c.status.reconnect.reason}
                </Alert>
              )}
              <dl className="grid grid-cols-1 gap-x-6 gap-y-3 sm:grid-cols-2">
                <div>
                  <dt className="text-xs uppercase tracking-eyebrow text-fg-3">Connected as</dt>
                  <dd className="break-all text-sm text-fg-0">{c.status.account ?? '—'}</dd>
                </div>
                {c.status.details.map(d => (
                  <div key={d.label}>
                    <dt className="text-xs uppercase tracking-eyebrow text-fg-3">{d.label}</dt>
                    <dd className="break-all text-sm text-fg-1">{d.value}</dd>
                  </div>
                ))}
                <div>
                  <dt className="text-xs uppercase tracking-eyebrow text-fg-3">Connected</dt>
                  <dd className="text-sm text-fg-1">{fmtDate(c.status.connected_at)}</dd>
                </div>
                <div>
                  <dt className="text-xs uppercase tracking-eyebrow text-fg-3">Last checked</dt>
                  <dd className="text-sm text-fg-1">{fmtDate(c.status.checked_at)}</dd>
                </div>
              </dl>
              <div className="flex flex-wrap gap-2">
                {c.status.reconnect && c.connect.kind === 'oauth' && c.available && (
                  <Button
                    variant="primary"
                    loading={busy === 'connect'}
                    disabled={busy !== null}
                    onClick={() => run('connect', () => actions.connect(c.id))}
                  >
                    {c.status.reconnect.label}
                  </Button>
                )}
                {c.can_check && (
                  <Button
                    loading={busy === 'check'}
                    disabled={busy !== null}
                    onClick={() => run('check', () => actions.check(c.id))}
                  >
                    Check connection
                  </Button>
                )}
                <Button
                  variant="danger"
                  loading={busy === 'disconnect'}
                  disabled={busy !== null}
                  onClick={() => run('disconnect', () => actions.disconnect(c))}
                >
                  Disconnect
                </Button>
              </div>
            </div>
          ) : !c.available ? (
            <div className="space-y-2">
              <p className="text-sm text-fg-2">{c.unavailable_reason}</p>
              {hasGuidedWizard && (
                <Button variant="secondary" onClick={() => setShowWizard(true)}>
                  Setup guide
                </Button>
              )}
            </div>
          ) : c.connect.kind === 'oauth' ? (
            <div className="flex flex-wrap gap-2">
              <Button
                variant="primary"
                loading={busy === 'connect'}
                onClick={() => run('connect', () => actions.connect(c.id))}
              >
                {c.connect.button_label}
              </Button>
              {hasGuidedWizard && (
                <Button variant="secondary" onClick={() => setShowWizard(true)}>
                  Setup guide
                </Button>
              )}
            </div>
          ) : (
            <form
              className="space-y-3"
              onSubmit={e => {
                e.preventDefault()
                if (canSubmitToken) void run('connect', () => actions.connect(c.id, fields))
              }}
            >
              {tokenFields.map(f => (
                <Field key={f.key} id={`${c.id}-${f.key}`} label={f.label} hint={f.help || undefined} className="max-w-xl">
                  <Input
                    type={f.secret ? 'password' : 'text'}
                    autoComplete="off"
                    spellCheck={false}
                    value={fields[f.key] ?? ''}
                    onChange={e => setFields(prev => ({ ...prev, [f.key]: e.target.value }))}
                    placeholder={f.placeholder}
                    className="font-mono"
                  />
                </Field>
              ))}
              <Button type="submit" variant="primary" loading={busy === 'connect'} disabled={!canSubmitToken}>
                Connect {c.name}
              </Button>
            </form>
          )}
        </div>

        {c.shared_app && (
          <SharedOAuthAppPanel
            connector={c}
            isAdmin={isAdmin}
            onSave={actions.saveSharedApp ? input => actions.saveSharedApp!(c.id, input) : undefined}
            onRemove={actions.removeSharedApp ? () => actions.removeSharedApp!(c.id) : undefined}
          />
        )}

        <div className="border-t border-line-soft">
          <button
            type="button"
            aria-expanded={showAccess}
            aria-controls={`connector-access-${c.id}`}
            onClick={() => setShowAccess(s => !s)}
            className="flex min-h-[44px] w-full items-center justify-between gap-3 px-4 py-2 text-left transition-colors duration-fast ease-out hover:bg-surface-3 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent/50 sm:px-5"
          >
            <span>
              <span className="block text-sm font-medium text-fg-0">Who can use it</span>
              <span className="block text-xs text-fg-3">{accessSummary(c.access)}</span>
              {accessExceptionText(c) && (
                <span className="mt-0.5 block text-xs text-warning" data-testid={`connector-access-exceptions-${c.id}`}>
                  {accessExceptionText(c)}
                </span>
              )}
            </span>
            <ChevronDown aria-hidden="true" className={`h-4 w-4 shrink-0 text-fg-3 transition-transform duration-fast ease-out ${showAccess ? 'rotate-180' : ''}`} />
          </button>
          {showAccess && (
            <div id={`connector-access-${c.id}`} className="px-4 pb-5 pt-1 sm:px-5">
              <p className="mb-3 text-xs leading-relaxed text-fg-3">
                Agents never see the credential itself. A session only gets it when it starts, and only for the agents and workspaces picked here.
              </p>
              <AccessEditor
                access={c.access}
                agents={agents}
                workspaces={workspaces}
                onSave={next => actions.saveAccess(c.id, next)}
              />
            </div>
          )}
        </div>
      </section>
      {hasGuidedWizard && <GuidedOAuthWizard connector={c} open={showWizard} onClose={() => setShowWizard(false)} />}
    </Card>
  )
}
