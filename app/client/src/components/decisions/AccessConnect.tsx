import { useCallback, useEffect, useState } from 'react'
import { CheckCircle2, KeyRound, Link2 } from 'lucide-react'
import type { AccessNeedView, DecisionAccessView } from '@operationkit/shared'
import { api, ApiError } from '../../lib/api'
import { Button, cn } from '../ui'

/* Connect / Grant access right where the person decides (obj 902654).

   Card #902643: Operator picked "A: Add Gmail read access, then re-run" and was told
   "Once read access is on the card, I re-run the sweep" with no idea where or how.
   Now every place a decision is shown (the pop-up, the card panel, the Needs
   access list on Needs you) renders the option's needs with ONE button:

     Connect Gmail          no Google connection yet → Google's consent screen,
                            asking for the one narrow scope, and back here
     Add Gmail read access  connected, that scope missing → same, one scope
     Grant Gmail access     connected but the card's bot / workspace is left off
                            "Who can use it" → one click, no sign-in
     Allow <bot> to read    the card's bot is Google drafts only → one click lets
       Gmail (read-only)    that bot read that one service, then carries on into
                            Connect / Add permission if still needed (obj 902662)
     Connect Slack          a token connector → the masked form, in place

   The server decides the state and the button (GET /api/access-needs/…); this
   file only draws it and calls POST /api/access-needs/{connect,grant}. A card
   whose choice waits on access resumes by itself once the access is there. */

/** Where a sign-in comes back to: the page the person clicked on. */
export function currentReturnPath(): string {
  if (typeof window === 'undefined') return '/needs-you'
  return `${window.location.pathname}${window.location.search}`
}

/** The access view of one decision (null while loading or when it has no options). */
export function useDecisionAccess(decisionId: number | null, enabled = true) {
  const [view, setView] = useState<DecisionAccessView | null>(null)
  const load = useCallback(async () => {
    if (decisionId == null || !enabled) return
    try {
      const r = await api.get<DecisionAccessView>(`/access-needs/decisions/${decisionId}`)
      setView(r && typeof r === 'object' && r.options ? r : null)
    } catch {
      setView(null)
    }
  }, [decisionId, enabled])
  useEffect(() => {
    setView(null)
    void load()
  }, [load])
  return { view, reload: load }
}

export function AccessNeedRow({
  need,
  objectiveId,
  decisionId,
  viewerIsOwner,
  ownerName,
  onChanged,
}: {
  need: AccessNeedView
  objectiveId: number
  decisionId: number | null
  viewerIsOwner: boolean
  ownerName: string | null
  onChanged?: (need: AccessNeedView) => void
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [formOpen, setFormOpen] = useState(false)
  const [fields, setFields] = useState<Record<string, string>>({})
  const ready = need.state === 'ready'
  const body = { objective_id: objectiveId, decision_id: decisionId, connector: need.connector, ...(need.area ? { area: need.area } : {}) }

  const fail = (e: unknown) => setError(e instanceof ApiError || e instanceof Error ? e.message : 'That did not go through')

  /** One step for `n`; carries straight on into the next step when one is left (obj 902662). */
  const step = async (n: AccessNeedView, hops = 0): Promise<void> => {
    const nBody = { ...body, connector: n.connector, ...(n.area ? { area: n.area } : {}) }
    if (n.state === 'allow_bot_read') {
      const r = await api.post<{ need: AccessNeedView }>('/access-needs/allow-bot-read', nBody)
      onChanged?.(r.need)
      // The bot may read now; if consent or a grant is still missing, go on to it.
      if (hops < 2 && r.need && r.need.state !== 'ready' && r.need.state !== 'blocked' && r.need.state !== 'allow_bot_read' && r.need.connect_kind !== 'token') {
        await step(r.need, hops + 1)
      }
      return
    }
    if (n.state === 'grant') {
      const r = await api.post<{ need: AccessNeedView }>('/access-needs/grant', nBody)
      onChanged?.(r.need)
      return
    }
    const r = await api.post<{ redirect_url?: string; need?: AccessNeedView }>('/access-needs/connect', { ...nBody, return_to: currentReturnPath() })
    if (r.redirect_url) {
      window.location.assign(r.redirect_url)
      return
    }
    if (r.need) onChanged?.(r.need)
  }

  const act = async () => {
    if (need.state !== 'grant' && need.state !== 'allow_bot_read' && need.connect_kind === 'token') {
      setFormOpen(true)
      return
    }
    setBusy(true)
    setError(null)
    try {
      await step(need)
    } catch (e) {
      fail(e)
    }
    setBusy(false)
  }

  const saveFields = async () => {
    setBusy(true)
    setError(null)
    try {
      const r = await api.post<{ need?: AccessNeedView }>('/access-needs/connect', { ...body, fields })
      setFormOpen(false)
      setFields({})
      if (r.need) onChanged?.(r.need)
    } catch (e) {
      fail(e)
    } finally {
      setBusy(false)
    }
  }

  return (
    <li
      data-testid="access-need"
      data-connector={need.connector}
      data-state={need.state}
      className={cn('rounded-md px-3 py-2 text-body-sm', ready ? 'bg-sig-ok-tint' : 'bg-inset')}
    >
      <div className="flex flex-wrap items-center gap-2">
        {ready ? (
          <CheckCircle2 className="h-4 w-4 shrink-0 text-sig-ok-text" aria-hidden="true" />
        ) : (
          <KeyRound className="h-4 w-4 shrink-0 text-tertiary" aria-hidden="true" />
        )}
        <span className="min-w-[12rem] flex-1 break-words text-primary">{need.text}</span>
        {need.button && viewerIsOwner && !formOpen && (
          <Button size="sm" variant="primary" loading={busy} onClick={() => void act()} leftIcon={<Link2 className="h-3.5 w-3.5" aria-hidden="true" />}>
            {need.button}
          </Button>
        )}
        {need.button && !viewerIsOwner && (
          <span data-testid="access-need-owner-only" className="text-caption text-tertiary">
            Only {ownerName ?? 'the card owner'} can connect this (it uses their account).
          </span>
        )}
        {need.state === 'blocked' && need.settings_path && (
          <a href={need.settings_path} className="text-label text-accent-text hover:underline">Open Settings</a>
        )}
      </div>
      {formOpen && need.fields && (
        <form
          data-testid="access-need-form"
          className="mt-2 flex flex-col gap-2"
          onSubmit={e => {
            e.preventDefault()
            void saveFields()
          }}
        >
          {need.fields.map(f => (
            <label key={f.key} className="flex flex-col gap-1 text-caption text-secondary">
              {f.label}
              <input
                type={f.secret ? 'password' : 'text'}
                autoComplete="off"
                value={fields[f.key] ?? ''}
                placeholder={f.placeholder}
                onChange={e => setFields(v => ({ ...v, [f.key]: e.target.value }))}
                className="rounded-md border border-line-default bg-raised px-2.5 py-1.5 text-body-sm text-primary"
              />
            </label>
          ))}
          <div className="flex gap-2">
            <Button size="sm" variant="primary" type="submit" loading={busy}>Save and connect</Button>
            <Button size="sm" variant="ghost" type="button" onClick={() => setFormOpen(false)}>Cancel</Button>
          </div>
        </form>
      )}
      {error && <p role="alert" className="mt-1 text-caption text-sig-bad-text">{error}</p>}
    </li>
  )
}

export function AccessNeedList({
  needs,
  objectiveId,
  decisionId,
  viewerIsOwner,
  ownerName,
  onChanged,
  className,
}: {
  needs: AccessNeedView[]
  objectiveId: number
  decisionId: number | null
  viewerIsOwner: boolean
  ownerName: string | null
  onChanged?: () => void
  className?: string
}) {
  if (needs.length === 0) return null
  return (
    <ul className={cn('flex flex-col gap-1.5', className)} aria-label="Access this needs">
      {needs.map(n => (
        <AccessNeedRow
          key={`${n.connector}:${n.area ?? ''}:${n.level}`}
          need={n}
          objectiveId={objectiveId}
          decisionId={decisionId}
          viewerIsOwner={viewerIsOwner}
          ownerName={ownerName}
          onChanged={() => onChanged?.()}
        />
      ))}
    </ul>
  )
}

/**
 * The access block of one decision for one option (the chosen one, or the one
 * the person has selected). Renders nothing when that option needs no access.
 */
export function DecisionAccessBlock({
  view,
  optionKey,
  onChanged,
  heading,
  className,
}: {
  view: DecisionAccessView | null
  optionKey: string | null | undefined
  onChanged?: () => void
  heading?: string
  className?: string
}) {
  if (!view || !optionKey || view.objective_id == null) return null
  const needs = view.options[optionKey]
  if (!needs || needs.length === 0) return null
  const allReady = needs.every(n => n.state === 'ready')
  return (
    <section data-testid="decision-access" data-option={optionKey} className={cn('flex flex-col gap-1.5', className)}>
      <p className="text-label font-medium text-primary">
        {heading ?? (allReady ? `Option ${optionKey}: access is in place` : `Option ${optionKey} needs access first`)}
      </p>
      <AccessNeedList
        needs={needs}
        objectiveId={view.objective_id}
        decisionId={view.decision_id}
        viewerIsOwner={view.viewer_is_owner}
        ownerName={view.owner_name}
        onChanged={onChanged}
      />
      {!allReady && view.waiting && (
        <p className="text-caption text-tertiary">The card picks up by itself as soon as this is connected.</p>
      )}
    </section>
  )
}

/** One row of GET /api/access-needs (server `AccessNeedsItem`). */
export interface AccessNeedsItem {
  kind: 'decision' | 'card'
  objective_id: number
  title: string
  workspace: string
  decision_id: number | null
  option: { key: string; label: string } | null
  owner_user_id: number | null
  owner_name: string | null
  viewer_is_owner: boolean
  needs: AccessNeedView[]
  since: string
}

/** Every card waiting on a connection, for the Needs access group on Needs you. */
export function useAccessNeeds(opts: number | { workspace?: string | null; pollMs?: number } = 30_000) {
  const pollMs = typeof opts === 'number' ? opts : (opts.pollMs ?? 30_000)
  const wsRaw = typeof opts === 'number' ? null : (opts.workspace ?? null)
  const workspace = wsRaw && wsRaw !== 'all' ? wsRaw : null
  const [items, setItems] = useState<AccessNeedsItem[] | null>(null)
  const load = useCallback(async () => {
    try {
      const path = workspace ? `/access-needs?workspace=${encodeURIComponent(workspace)}` : '/access-needs'
      const r = await api.get<{ items: AccessNeedsItem[] }>(path)
      setItems(Array.isArray(r?.items) ? r.items : [])
    } catch {
      setItems(prev => prev ?? [])
    }
  }, [workspace])
  useEffect(() => {
    void load()
    const t = setInterval(() => void load(), pollMs)
    return () => clearInterval(t)
  }, [load, pollMs])
  return { items, reload: load }
}

/** The body of the Needs access group: one row per waiting card, each with its buttons. */
export function NeedsAccessRows({ items, onChanged }: { items: AccessNeedsItem[]; onChanged: () => void }) {
  return (
    <ul className="flex flex-col" data-testid="needs-access-list">
      {items.map(i => (
        <li
          key={`${i.objective_id}:${i.decision_id ?? 'card'}`}
          data-testid="needs-access-item"
          data-objective-id={i.objective_id}
          className="flex flex-col gap-2 border-b border-line-default px-1 py-3 sm:px-3"
        >
          <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
            <a href={`/o/${i.objective_id}`} className="min-w-0 break-words text-body font-medium text-primary hover:underline">
              <span className="font-mono text-secondary">#{i.objective_id}</span> {i.title}
            </a>
            <span className="text-caption text-tertiary">{i.workspace}</span>
          </div>
          <p className="text-body-sm text-secondary">
            {i.option ? <>You chose <span className="text-primary">{i.option.key}: {i.option.label}</span>. It runs as soon as this is connected.</> : 'The card stopped: it needs this access to go on.'}
          </p>
          <AccessNeedList
            needs={i.needs}
            objectiveId={i.objective_id}
            decisionId={i.decision_id}
            viewerIsOwner={i.viewer_is_owner}
            ownerName={i.owner_name}
            onChanged={onChanged}
          />
        </li>
      ))}
    </ul>
  )
}
