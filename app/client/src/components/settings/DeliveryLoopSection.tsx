/**
 * Settings → Full Auto → Delivery loop (obj 902598). One install-wide admin
 * switch, off by default. While it is on, the server itself takes cards in the
 * listed workspaces whose AI review passed: an independent review pinned to
 * the PR head, a squash-merge only on green CI and a CLEAN PR, then a guarded
 * deploy on the host with automatic rollback. Excluded PRs are never merged or
 * deployed by it. `GET|PUT /api/admin/delivery-loop` (admin).
 */
import { useCallback, useEffect, useState } from 'react'
import { api } from '../../lib/api'
import { Alert, Button, Card, Field, Input } from '../ui'
import { Switch } from '../ui/Switch'
import { errText, formatDateTime } from '../../lib/format'

export interface DeliveryLoopDeploy {
  id: number
  status: string
  target_sha: string | null
  created_at: string
  prs: unknown
}

/** One card's latest loop decision (delivery_loop_status row). */
export interface DeliveryLoopStatusRow {
  objective_id: number
  repo: string | null
  pr_number: number | null
  head_sha: string | null
  outcome: string
  code: string
  detail: string | null
  checked_at: string
  since?: string
}

/** GitHub access as the loop last resolved it: a source name or a reason, never a token. */
export interface DeliveryLoopGithub {
  ok: boolean
  source?: string
  source_label?: string
  code?: string
  why?: string
  needs?: string
  at: string
}

export interface DeliveryLoopDeployStep {
  action: string
  code: string
  why: string
  target: string | null
  at: string
}

export interface DeliveryLoopTick {
  at: string
  enabled: boolean
  cards: number
  github: DeliveryLoopGithub | null
  /** obj 902635: the last deploy step (code + plain reason). */
  deploy?: DeliveryLoopDeployStep | null
}

/** obj 902638: the host deploy watcher's heartbeat (deploys with the host runner off). */
export interface DeliveryLoopHostWatcher {
  present: boolean
  fresh: boolean
  at: string | null
  enabled: boolean
  head: string | null
  update_running: boolean | null
  next_allowed_at: string | null
  last: { deploy_id: number; status: string; code: string; at: string } | null
}

export interface DeliveryLoopState {
  enabled: boolean
  workspaces: string[]
  excluded_prs: string
  fk_known: string
  repo: string | null
  built_in_exclusions: string[]
  recent: { deploys: DeliveryLoopDeploy[]; audit: unknown[] }
  status?: DeliveryLoopStatusRow[]
  last_tick?: DeliveryLoopTick | null
  github_connect?: { path: string; needs: string }
  host_watcher?: DeliveryLoopHostWatcher | null
  changed?: string[]
}

const GITHUB_CODES = new Set(['github_credential_missing', 'github_scope_missing'])

/**
 * Last tick, GitHub access and the per-PR reasons (obj 902620), so the admin
 * sees why the loop is or is not merging without reading server logs. When
 * GitHub access is missing or too narrow it offers one Connect GitHub button.
 */
export function DeliveryLoopStatus({ state }: { state: DeliveryLoopState }) {
  const tick = state.last_tick ?? null
  const gh = tick?.github ?? null
  const dep = tick?.deploy ?? null
  const hw = state.host_watcher ?? null
  const rows = Array.isArray(state.status) ? state.status : []
  const ghRowProblem = rows.find(r => GITHUB_CODES.has(r.code))
  const problem = gh && !gh.ok ? gh : ghRowProblem ? { ok: false, code: ghRowProblem.code, why: ghRowProblem.detail ?? undefined, at: ghRowProblem.checked_at } as DeliveryLoopGithub : null
  const connect = state.github_connect?.path || '/settings/integrations'
  const needs = problem?.needs || (problem?.code === 'github_scope_missing' ? state.github_connect?.needs : undefined)
  return (
    <div className="space-y-2 rounded-md border border-line-1 p-3" data-testid="delivery-loop-status">
      <p className="text-xs text-fg-2" data-testid="delivery-loop-last-tick">
        {tick
          ? <>Last check: <span title={formatDateTime(tick.at).title}>{formatDateTime(tick.at).label}</span> · {tick.enabled ? `${tick.cards} card${tick.cards === 1 ? '' : 's'} ready for the loop` : 'the loop is off'}</>
          : 'No check since the server started. The loop looks at cards once a minute while it is on.'}
      </p>
      {gh?.ok && (
        <p className="text-xs text-fg-2" data-testid="delivery-loop-github-ok">GitHub access: {gh.source_label ?? gh.source}</p>
      )}
      {problem && (
        <Alert tone="alarm">
          <div className="space-y-2" data-testid="delivery-loop-github-problem">
            <p className="text-sm">
              {problem.code === 'github_scope_missing'
                ? `The loop's GitHub access cannot merge: it needs ${needs ?? 'write access to the repository'}.`
                : 'The loop has no GitHub access it may use, so it cannot read or merge pull requests.'}
            </p>
            {problem.why && <p className="text-xs opacity-80">{problem.why}</p>}
            <a href={connect} data-testid="delivery-loop-connect-github"
              className="inline-flex items-center rounded-md border border-transparent bg-accent px-3 py-1.5 text-sm font-medium text-accent-fg hover:bg-accent-hover active:bg-accent-press">
              Connect GitHub
            </a>
          </div>
        </Alert>
      )}
      {dep && dep.code === 'host_runner_off' && (
        <Alert tone="alarm">
          <div className="space-y-1" data-testid="delivery-loop-host-runner-off">
            <p className="text-sm">The loop merges, but it cannot deploy: the host runner is off on this install, and the host deploy watcher is not running.</p>
            {dep.why && <p className="text-xs opacity-80">{dep.why}</p>}
            <p className="text-xs opacity-80">Running update.sh once on the server installs the watcher (ok-loop-deploy).</p>
            {dep.target && <p className="text-xs opacity-80">Waiting to deploy {dep.target.slice(0, 12)}.</p>}
          </div>
        </Alert>
      )}
      {dep && dep.code !== 'host_runner_off' && (
        <p className="text-xs text-fg-2" data-testid="delivery-loop-deploy">
          Deploy: <span className="font-medium">{dep.action} {dep.code}</span>{dep.why ? ` — ${dep.why}` : ''} · <span title={formatDateTime(dep.at).title}>{formatDateTime(dep.at).label}</span>
        </p>
      )}
      <p className="text-xs text-fg-2" data-testid="delivery-loop-host-watcher">
        {!hw || !hw.present
          ? 'Host deploy watcher: not installed on this server yet (update.sh installs it).'
          : !hw.enabled
            ? 'Host deploy watcher: switched off on the server (LOOP_DEPLOY_WATCHER="off" in client.conf).'
            : <>
                Host deploy watcher: {hw.fresh ? 'running' : 'not checking in'}
                {hw.at && <> · last seen <span title={formatDateTime(hw.at).title}>{formatDateTime(hw.at).label}</span></>}
                {hw.head && <> · live {hw.head.slice(0, 12)}</>}
                {hw.last && <> · last deploy #{hw.last.deploy_id}: <span className="font-medium">{hw.last.status} {hw.last.code}</span></>}
              </>}
      </p>
      {rows.length > 0 && (
        <ul className="space-y-1 text-xs text-fg-3" aria-label="Delivery loop status per pull request">
          {rows.map(r => (
            <li key={r.objective_id} data-testid="delivery-loop-status-row">
              Card #{r.objective_id}{r.pr_number ? ` · PR #${r.pr_number}` : ''}{r.head_sha ? `@${r.head_sha.slice(0, 8)}` : ''} · <span className="font-medium text-fg-2">{r.outcome} {r.code}</span>
              {r.detail ? ` — ${r.detail}` : ''} · <span title={formatDateTime(r.checked_at).title}>{formatDateTime(r.checked_at).label}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

function isState(v: unknown): v is DeliveryLoopState {
  const s = v as DeliveryLoopState | null
  return !!s && typeof s.enabled === 'boolean' && Array.isArray(s.workspaces) && typeof s.excluded_prs === 'string'
}

export function DeliveryLoopSection() {
  const [state, setState] = useState<DeliveryLoopState | null>(null)
  const [workspaces, setWorkspaces] = useState('')
  const [excluded, setExcluded] = useState('')
  const [busy, setBusy] = useState<'switch' | 'save' | null>(null)
  const [error, setError] = useState('')

  const take = (s: unknown) => {
    if (!isState(s)) return
    setState(s)
    setWorkspaces(s.workspaces.join(', '))
    setExcluded(s.excluded_prs)
  }
  const load = useCallback(() => {
    api.get<DeliveryLoopState>('/admin/delivery-loop')
      .then(take)
      .catch(err => setError(errText(err, 'Could not load the delivery loop.')))
  }, [])
  useEffect(load, [load])
  // Keep the status fresh (the loop ticks once a minute) without touching the inputs.
  useEffect(() => {
    const t = setInterval(() => {
      api.get<DeliveryLoopState>('/admin/delivery-loop')
        .then(s => { if (isState(s)) setState(prev => prev ? { ...prev, status: s.status, last_tick: s.last_tick, github_connect: s.github_connect, recent: s.recent } : prev) })
        .catch(() => { /* the next poll tries again */ })
    }, 30_000)
    return () => clearInterval(t)
  }, [])

  const save = async (kind: 'switch' | 'save', body: Record<string, unknown>) => {
    setBusy(kind)
    setError('')
    try {
      take(await api.put<DeliveryLoopState>('/admin/delivery-loop', body))
    } catch (err) {
      setError(errText(err, 'Saving the delivery loop failed.'))
    } finally {
      setBusy(null)
    }
  }
  const wsList = workspaces.split(',').map(w => w.trim()).filter(Boolean)
  const dirty = !!state && (wsList.join(',') !== state.workspaces.join(',') || excluded.trim() !== state.excluded_prs)

  return (
    <Card className="space-y-3" aria-labelledby="delivery-loop-title" data-testid="delivery-loop">
      <div className="flex flex-wrap items-center gap-2">
        <h3 id="delivery-loop-title" className="flex-1 font-display text-base font-semibold tracking-tight text-fg-0">Delivery loop</h3>
        {state && (
          <Switch
            checked={state.enabled}
            onChange={v => void save('switch', { enabled: v })}
            disabled={busy !== null}
            busy={busy === 'switch'}
            aria-label="Delivery loop on"
          />
        )}
      </div>
      <p className="text-sm text-fg-2">
        When this is on, the server finishes cards in the workspaces below once their AI review passed: a second, independent
        review of the exact pull request commit, a squash-merge only when every check is green and GitHub says the PR is clean,
        then a deploy on this server that rolls itself back if any check after it fails. You hear about it only when a deploy
        was refused or rolled back; a deploy that went live is noted on the card.
      </p>
      <p className="text-xs text-fg-3" data-testid="delivery-loop-ships-off">
        Off by default. It never merges with admin rights, never changes branch protection, CodeQL or workflows, and never
        touches an excluded pull request. Full Auto and merge grants are separate and unchanged.
      </p>
      {error && <Alert tone="alarm">{error}</Alert>}
      {state && (
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Workspaces" hint="Comma separated workspace slugs.">
            <Input value={workspaces} onChange={e => setWorkspaces(e.target.value)} disabled={busy !== null} />
          </Field>
          <Field label="Excluded pull requests" hint={`owner/repo#N, comma separated. Always excluded: ${state.built_in_exclusions.join(', ')}.`}>
            <Input value={excluded} onChange={e => setExcluded(e.target.value)} disabled={busy !== null} />
          </Field>
        </div>
      )}
      {state && (
        <div className="flex flex-wrap items-center gap-2">
          <Button size="sm" variant="secondary" disabled={!dirty || busy !== null} loading={busy === 'save'}
            onClick={() => void save('save', { workspaces: wsList, excluded_prs: excluded.trim() })}>
            Save
          </Button>
          {state.repo && <span className="text-xs text-fg-3">Repository: {state.repo}</span>}
        </div>
      )}
      {state && <DeliveryLoopStatus state={state} />}
      {state && state.recent.deploys.length > 0 && (
        <ul className="space-y-1 text-xs text-fg-3" aria-label="Recent delivery loop deploys">
          {state.recent.deploys.map(d => (
            <li key={d.id}>
              Deploy #{d.id} · {d.status}{d.target_sha ? ` · ${d.target_sha.slice(0, 12)}` : ''} · <span title={formatDateTime(d.created_at).title}>{formatDateTime(d.created_at).label}</span>
            </li>
          ))}
        </ul>
      )}
    </Card>
  )
}
