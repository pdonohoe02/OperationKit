/**
 * The MCP OAuth consent screen (obj 900912) — /oauth/authorize.
 *
 * A hosted agent (Claude.ai, ChatGPT, …) sends the person's browser here with
 * a standard OAuth authorization request in the query string. If they are not
 * signed in, App renders the login card first and then this page at the same
 * URL. The person picks which workspaces and which permissions the app gets;
 * the server refuses anything wider than what the app asked for or what this
 * person may do, and then sends the browser back to the app with a code.
 *
 * The page never sees a token — only the redirect URL the server built.
 *
 * MCP OAuth is OFF by default: while it is off the server answers 404
 * `mcp_oauth_disabled` and this page says so (and how an admin turns it on)
 * instead of offering anything.
 */
import { useEffect, useMemo, useState } from 'react'
import { AGENT_SCOPE_DESCRIPTIONS, MCP_OAUTH_DISABLED_ERROR, type OAuthScope, type McpOAuthConsentRequest } from '@operationkit/shared'
import { api, ApiError } from '../../lib/api'
import { AuthCard } from '../login/AuthCard'
import { Badge } from '../ui/Badge'
import { Button } from '../ui/Button'
import { Checkbox } from '../ui/Field'
import { Skeleton } from '../ui/Skeleton'
import { cn } from '../ui/cn'

/** Plain-language names for the permissions (the descriptions say what each one allows). */
export const SCOPE_TITLES: Record<OAuthScope, string> = {
  'board:read': 'Read cards',
  'board:write': 'Create and edit cards',
  'board:start': 'Start work on cards',
  'board:cancel': 'Cancel cards',
  'board:done': 'Mark cards done',
  'board:delete': 'Delete cards',
  'vault:read': 'Read Context',
  'vault:write': 'Write to Context',
  'board:secrets_request': 'Relay secret requests',
}

/** Your signature: never pre-ticked, flagged in the list. */
const HUMAN_SIGNATURE: OAuthScope[] = ['board:done', 'board:delete']

type State =
  | { kind: 'loading' }
  | { kind: 'ready'; request: McpOAuthConsentRequest }
  /** The request cannot be answered safely (unknown app or return address): no redirect. */
  | { kind: 'fatal'; message: string }
  /** The app is known but the request is malformed: offer (never force) the way back. */
  | { kind: 'error'; message: string; back: string }
  /** MCP OAuth is switched off on this install (the default). */
  | { kind: 'off' }

function errorMessage(err: unknown, fallback: string): string {
  if (err instanceof ApiError) {
    const b = err.body as { error_description?: string; error?: string } | undefined
    return b?.error_description || b?.error || err.message
  }
  return err instanceof Error ? err.message : fallback
}

function isOffError(err: unknown): boolean {
  return err instanceof ApiError && err.status === 404 && (err.body as { error?: string } | undefined)?.error === MCP_OAUTH_DISABLED_ERROR
}

function redirectOf(err: unknown): string | null {
  if (!(err instanceof ApiError)) return null
  const r = (err.body as { redirect?: unknown } | undefined)?.redirect
  return typeof r === 'string' ? r : null
}

/** Leave the app for the client's redirect URI (the default `navigate`). */
export function leaveTo(url: string): void {
  window.location.assign(url)
}

export function OAuthConsentPage({
  search = window.location.search,
  navigate = leaveTo,
}: { search?: string; navigate?: (url: string) => void }) {
  const params = useMemo(() => new URLSearchParams(search), [search])
  const [state, setState] = useState<State>({ kind: 'loading' })
  const [scopes, setScopes] = useState<OAuthScope[]>([])
  const [workspaces, setWorkspaces] = useState<string[]>([])
  const [busy, setBusy] = useState<'approve' | 'deny' | null>(null)
  const [error, setError] = useState('')

  useEffect(() => {
    let alive = true
    api.get<McpOAuthConsentRequest>(`/oauth/authorize?${params.toString()}`)
      .then(request => {
        if (!alive) return
        setState({ kind: 'ready', request })
        setScopes(request.default_scopes)
        setWorkspaces(request.workspaces.length === 1 ? [request.workspaces[0].slug] : [])
      })
      .catch(err => {
        if (!alive) return
        if (isOffError(err)) {
          setState({ kind: 'off' })
          return
        }
        // A recoverable error (bad PKCE, wrong resource …) can go back to the
        // app — but only when the person clicks: registration is open, so an
        // automatic hop would make this page an open redirect.
        const back = redirectOf(err)
        const message = errorMessage(err, 'This connection request is not valid.')
        setState(back ? { kind: 'error', message, back } : { kind: 'fatal', message })
      })
    return () => { alive = false }
  }, [params, navigate])

  async function decide(approve: boolean) {
    setBusy(approve ? 'approve' : 'deny')
    setError('')
    try {
      const res = await api.post<{ redirect: string }>('/oauth/authorize', {
        ...Object.fromEntries(params),
        approve,
        ...(approve ? { scopes, workspaces } : {}),
      })
      navigate(res.redirect)
    } catch (err) {
      setError(errorMessage(err, 'Could not save your answer'))
      setBusy(null)
    }
  }

  if (state.kind === 'loading') {
    return (
      <AuthCard title="Connect an app">
        <Skeleton className="h-4 w-3/4" />
        <Skeleton className="h-24 w-full" />
      </AuthCard>
    )
  }

  if (state.kind === 'off') {
    return (
      <AuthCard title="Sign-in for hosted AI apps is turned off">
        <p className="text-sm text-fg-2" data-testid="oauth-off">
          This board does not accept connections from hosted AI apps yet, so nothing was shared.
          An admin can turn it on in Settings → API &amp; MCP → Connected apps, then you can connect again from the app.
        </p>
        <Button variant="secondary" onClick={() => { window.location.href = '/' }}>Go to the board</Button>
      </AuthCard>
    )
  }

  if (state.kind === 'fatal') {
    return (
      <AuthCard title="This connection request can’t be used" error={state.message}>
        <p className="text-sm text-fg-2">
          Nothing was shared. Go back to the app and start connecting again.
        </p>
        <Button variant="secondary" onClick={() => { window.location.href = '/' }}>Go to the board</Button>
      </AuthCard>
    )
  }

  if (state.kind === 'error') {
    return (
      <AuthCard title="This connection request can’t be used" error={state.message}>
        <p className="text-sm text-fg-2">Nothing was shared. The app can show you what went wrong.</p>
        <div className="flex flex-wrap gap-2">
          <Button variant="secondary" onClick={() => navigate(state.back)}>Return to the app</Button>
          <Button variant="ghost" onClick={() => { window.location.href = '/' }}>Go to the board</Button>
        </div>
      </AuthCard>
    )
  }

  const r = state.request
  const toggle = <T,>(list: T[], v: T) => (list.includes(v) ? list.filter(x => x !== v) : [...list, v])
  const canApprove = scopes.length > 0 && workspaces.length > 0 && busy === null

  return (
    <AuthCard
      className="max-w-md"
      title={<>Allow <span data-testid="oauth-client-name">{r.client.client_name}</span> to use your board?</>}
      subtitle={
        <>
          {/* Any app can register under any name, so the address it returns to
              is the part a person can actually check — say it up front. */}
          Signed in as {r.user.username}. The app is at{' '}
          <span className="font-medium text-fg-0" data-testid="oauth-redirect-host">{r.client.redirect_host}</span>.
          It will act as you, limited to what you tick below.
        </>
      }
      error={error || undefined}
      footer={
        <p className="max-w-sm text-xs text-fg-3">
          Only allow apps you set up yourself. You can disconnect it any time in
          Settings → API &amp; MCP → Connected apps.
        </p>
      }
    >
      <fieldset>
        <legend className="text-sm font-medium text-fg-0">Workspaces</legend>
        <p className="mt-0.5 text-xs text-fg-2">It can only see and change cards in the ones you pick.</p>
        <div className="mt-2 flex flex-wrap gap-2" role="group" aria-label="Workspaces">
          {r.workspaces.length === 0 && <span className="text-xs text-fg-2">You are not in any workspace yet.</span>}
          {r.workspaces.map(w => {
            const on = workspaces.includes(w.slug)
            return (
              <button
                key={w.slug}
                type="button"
                aria-pressed={on}
                onClick={() => setWorkspaces(prev => toggle(prev, w.slug))}
                className={cn(
                  'min-h-[44px] rounded-full border px-3 text-xs transition-colors duration-base focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/50 sm:min-h-[32px]',
                  on ? 'border-accent bg-surface-2 font-medium text-accent-hover' : 'border-line text-fg-1 hover:border-line-strong hover:bg-surface-3',
                )}
              >
                {w.name}
              </button>
            )
          })}
        </div>
      </fieldset>

      <fieldset>
        <legend className="text-sm font-medium text-fg-0">What it can do</legend>
        <div className="mt-1 space-y-1">
          {r.requested_scopes.map(s => {
            const on = scopes.includes(s)
            return (
              <Checkbox
                key={s}
                checked={on}
                onChange={() => setScopes(prev => toggle(prev, s))}
                className={cn(
                  'flex min-h-[44px] rounded-md border px-2.5 py-2 transition-colors duration-base',
                  on ? 'border-line-strong bg-surface-2' : 'border-transparent hover:bg-surface-3',
                )}
                label={
                  <span className="flex items-center gap-1.5 text-sm text-fg-0">
                    {SCOPE_TITLES[s]}
                    {HUMAN_SIGNATURE.includes(s) && <Badge tone="amber">your signature</Badge>}
                  </span>
                }
                description={AGENT_SCOPE_DESCRIPTIONS[s]}
              />
            )
          })}
        </div>
      </fieldset>

      <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
        <Button variant="ghost" loading={busy === 'deny'} disabled={busy !== null} onClick={() => void decide(false)}>
          Don’t allow
        </Button>
        <Button variant="primary" loading={busy === 'approve'} disabled={!canApprove} onClick={() => void decide(true)}>
          Allow
        </Button>
      </div>
    </AuthCard>
  )
}
