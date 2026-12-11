/**
 * Settings → Full Auto (obj 901865). One switch per bot per workspace, off by
 * default, plus "Turn on for all bots in this workspace" — a bulk action that
 * switches on every bot that may work in that ONE workspace. It is not a
 * master switch: any bot can still be turned off on its own afterwards, and
 * other workspaces are never touched.
 *
 * While it is on for a bot in a workspace, everyday asks stop there: the bot
 * with an active merge grant merges its own card once the AI review passed and
 * CI is green (no "Merge without asking me each time" tick needed), and a card
 * the bot works that asks for a key the vault already holds is told to use it.
 * Hard stops (money, credentials, DNS/Access, PR 645, production-issue fixes,
 * deploys) always still ask.
 *
 * Only an admin signed in in the browser can switch it (the server checks;
 * `can_manage` is false otherwise and the controls are disabled).
 */
import { useCallback, useEffect, useState } from 'react'
import { api } from '../../lib/api'
import { Alert, Badge, Button, Card, Skeleton } from '../ui'
import { Switch } from '../ui/Switch'
import { errText, formatDateTime } from '../../lib/format'
import { DeliveryLoopSection } from './DeliveryLoopSection'

export interface FullAutoMergeGrant {
  id: number
  bot_name: string
  agent_slug: string | null
  granted_by: string | null
  expires_at: string
  standing_merge: boolean
}

export interface FullAutoBot {
  slug: string
  name: string
  enabled: boolean
  in_workspace: boolean
  updated_at: string | null
  updated_by: string | null
  merge_grants: FullAutoMergeGrant[]
  merge_note: string
}

export interface FullAutoWorkspace {
  workspace: string
  name: string
  bots: FullAutoBot[]
  on_count: number
  audit: { id: number; slug: string; enabled: boolean; previous: boolean; via: 'bot' | 'all_bots'; actor: string | null; created_at: string }[]
}

export interface FullAutoState {
  label: string
  workspaces: FullAutoWorkspace[]
  can_manage: boolean
  hard_stops: { key: string; label: string }[]
  copy: { not_full_access: string; ships_off: string }
}

export function SettingsFullAuto() {
  const [state, setState] = useState<FullAutoState | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState('')

  const load = useCallback(() => {
    api.get<FullAutoState>('/admin/full-auto')
      .then(setState)
      .catch(err => setError(errText(err, 'Could not load Full Auto.')))
  }, [])
  useEffect(load, [load])

  const run = async (key: string, call: () => Promise<FullAutoState>) => {
    setBusy(key)
    setError('')
    try {
      setState(await call())
    } catch (err) {
      setError(errText(err, 'Saving Full Auto failed.'))
    } finally {
      setBusy(null)
    }
  }
  const toggleBot = (workspace: string, slug: string, enabled: boolean) =>
    run(`${workspace}/${slug}`, () =>
      api.put<FullAutoState>(`/admin/full-auto/${encodeURIComponent(workspace)}/bots/${encodeURIComponent(slug)}`, { enabled }))
  const setAll = (workspace: string, enabled: boolean) =>
    run(`${workspace}/*`, () => api.post<FullAutoState>(`/admin/full-auto/${encodeURIComponent(workspace)}/all-bots`, { enabled }))

  return (
    <div className="space-y-4">
      <Card className="space-y-2" aria-labelledby="full-auto-title">
        <h3 id="full-auto-title" className="font-display text-lg font-semibold tracking-tight text-fg-0">Full Auto</h3>
        <p className="text-sm text-fg-2">
          Turn this on for a bot in a workspace and you stop being asked for everyday things while that bot works there. With a
          merge grant, the bot merges its own pull requests once the AI review passed and CI is green, without asking you each
          time. When a card the bot works asks for a key the vault already holds, it is told to use it instead of asking you to
          paste it.
        </p>
        <p className="text-sm text-fg-2">
          Each bot has its own switch. &ldquo;Turn on for all bots in this workspace&rdquo; switches on every bot there in one
          go; you can still turn any one of them off afterwards. Other workspaces never change.
        </p>
        <p className="text-sm text-fg-2" data-testid="full-auto-ships-off">
          {state?.copy.ships_off ?? 'Off by default. Turning it on does not switch on install-wide auto-merge, auto-deploy, the code-health job or the knowledge curator, and it never deploys.'}
        </p>
        <p className="text-xs text-fg-3" data-testid="full-auto-not-full-access">
          {state?.copy.not_full_access ?? 'Full Auto is not Full access: Full access gives a bot extra tools; Full Auto gives no one new tools or keys, it only stops everyday asks while that bot works in this workspace.'}
        </p>
        {error && <Alert tone="alarm">{error}</Alert>}
        {state && !state.can_manage && (
          <Alert tone="info">Only an admin signed in to the app in the browser can switch Full Auto.</Alert>
        )}
      </Card>

      {!state ? (
        <div className="space-y-2" aria-hidden="true">
          <Skeleton className="h-24 w-full" />
          <Skeleton className="h-24 w-full" />
        </div>
      ) : (
        state.workspaces.map(w => {
          const listed = w.bots.filter(b => b.in_workspace)
          const allOn = listed.length > 0 && listed.every(b => b.enabled)
          const anyOn = w.bots.some(b => b.enabled)
          return (
            <Card key={w.workspace} className="space-y-3" aria-labelledby={`full-auto-ws-${w.workspace}`} data-testid={`full-auto-ws-${w.workspace}`}>
              <div className="flex flex-wrap items-center gap-2">
                <h3 id={`full-auto-ws-${w.workspace}`} className="flex-1 font-display text-base font-semibold tracking-tight text-fg-0">
                  {w.name}
                  <span className="ml-2 text-xs font-normal text-fg-3">
                    {w.on_count} of {listed.length} bot{listed.length === 1 ? '' : 's'} on
                  </span>
                </h3>
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() => void setAll(w.workspace, true)}
                  disabled={!state.can_manage || busy !== null || listed.length === 0 || allOn}
                  loading={busy === `${w.workspace}/*`}
                  data-testid={`full-auto-all-on-${w.workspace}`}
                >
                  Turn on for all bots in this workspace
                </Button>
                {anyOn && (
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => void setAll(w.workspace, false)}
                    disabled={!state.can_manage || busy !== null}
                    data-testid={`full-auto-all-off-${w.workspace}`}
                  >
                    Turn off for all
                  </Button>
                )}
              </div>
              {w.bots.length === 0 ? (
                <p className="text-sm text-fg-3">No agent works in this workspace yet. Give an agent this workspace in Agents → the agent → Settings → Workspace access.</p>
              ) : (
                <ul className="divide-y divide-line rounded-md border border-line" aria-label={`Full Auto by bot in ${w.name}`}>
                  {w.bots.map(b => (
                    <li key={b.slug} className="flex flex-col gap-1.5 px-3 py-2">
                      <div className="flex min-h-[44px] flex-wrap items-center gap-2">
                        <span className="flex-1 text-sm text-fg-1">{b.name}</span>
                        {!b.in_workspace && <Badge tone="amber">No longer in this workspace</Badge>}
                        {b.enabled && b.merge_grants.length === 0 && <Badge tone="amber">No merge grant</Badge>}
                        {b.enabled && <Badge tone="verify">On</Badge>}
                        {b.updated_at && (
                          <span className="text-xs text-fg-3" title={formatDateTime(b.updated_at).title}>
                            changed {formatDateTime(b.updated_at).label}
                            {b.updated_by ? ` by ${b.updated_by}` : ''}
                          </span>
                        )}
                        <Switch
                          checked={b.enabled}
                          onChange={v => void toggleBot(w.workspace, b.slug, v)}
                          disabled={!state.can_manage || busy !== null || (!b.in_workspace && !b.enabled)}
                          busy={busy === `${w.workspace}/${b.slug}`}
                          aria-label={`Full Auto for ${b.name} in ${w.name}`}
                        />
                      </div>
                      <p className="text-xs text-fg-3" data-testid={`full-auto-merge-note-${w.workspace}-${b.slug}`}>{b.merge_note}</p>
                    </li>
                  ))}
                </ul>
              )}
            </Card>
          )
        })
      )}

      {state && (
        <Card className="space-y-2" aria-labelledby="full-auto-hard-stops">
          <h3 id="full-auto-hard-stops" className="font-display text-base font-semibold tracking-tight text-fg-0">Always asks you, even with Full Auto on</h3>
          <ul className="list-disc space-y-1 pl-5 text-sm text-fg-2">
            {state.hard_stops.map(h => <li key={h.key}>{h.label}</li>)}
          </ul>
          <p className="text-xs text-fg-3">
            Sandboxes, the credential broker, browser limits and workspace walls are unchanged. Turning Full Auto on for a bot in
            one workspace never changes another workspace or another bot.
          </p>
        </Card>
      )}

      {state?.can_manage && <DeliveryLoopSection />}
    </div>
  )
}
