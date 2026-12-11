import { useCallback, useEffect, useMemo, useState } from 'react'
import { Link } from 'react-router-dom'
import {
  NEEDS_YOU_LABELS,
  WORK_GROUPS,
  type BotWorkCard,
  type BotWorkView,
  type HumanBlockerCard,
  type HumanBlockerLoop,
} from '@operationkit/shared'
import { api } from '../../lib/api'
import { loopRoute } from '../../lib/routes'
import { Button, Skeleton } from '../ui'
import { InlineDecisionList } from '../decisions/InlineDecision'
import { NeedsAccessRows, type AccessNeedsItem } from '../decisions/AccessConnect'
import { useNeedsYouCounts } from '../decisions/needsYouStore'
import { singleWorkspace } from '../loops/loops-api'

/* The bot header's "N needs you" chip opens this (obj 902452, extended in L-27
   A5+C4(A)): what this bot needs from the person in the active workspace,
   answerable right here. Each decision shows its question and answer buttons;
   Needs access cards show their Connect / Grant buttons; non-decision blocking
   card asks (needs_secret, over_ceiling, approval_beyond_grant, blocked) and
   unstick_stage='person' loops show one row naming that reason. */

interface BotBlockersPayload {
  cards?: HumanBlockerCard[]
  loops?: HumanBlockerLoop[]
  access_needs?: AccessNeedsItem[]
}

export function needsYouCards(view: BotWorkView | null): BotWorkCard[] {
  if (!view) return []
  return WORK_GROUPS.flatMap(g => view.groups[g] ?? []).filter(c => c.needs_you.length > 0)
}

export function BotNeedsYouPanel({ slug, botName, workspace, onOpenRuns, onChanged }: {
  slug: string
  botName: string
  /** L-27 A5: active workspace scope (matches the header chip and BotSidebar). */
  workspace?: string
  /** The Runs tab. */
  onOpenRuns?: () => void
  /** Something was answered (refresh the counts). */
  onChanged?: () => void
}) {
  const ws = singleWorkspace(workspace)
  const [view, setView] = useState<BotWorkView | null>(null)
  const [extraCards, setExtraCards] = useState<HumanBlockerCard[]>([])
  const [blockerLoops, setBlockerLoops] = useState<HumanBlockerLoop[]>([])
  const [accessNeeds, setAccessNeeds] = useState<AccessNeedsItem[]>([])
  const [error, setError] = useState<string | null>(null)
  const needs = useNeedsYouCounts({ workspace: ws })
  const load = useCallback(async () => {
    const workPath = `/agent-chat/agents/${encodeURIComponent(slug)}/work${ws ? `?workspace=${encodeURIComponent(ws)}` : ''}`
    const blockersParams = new URLSearchParams({ bot: slug })
    if (ws) blockersParams.set('workspace', ws)
    const blockersPath = `/decisions/queue/blockers?${blockersParams.toString()}`
    try {
      const [workRes, blkRes] = await Promise.all([
        api.get<BotWorkView>(workPath),
        api.get<BotBlockersPayload>(blockersPath).catch(() => null),
      ])
      setView(workRes)
      setExtraCards(Array.isArray(blkRes?.cards) ? blkRes.cards : [])
      setBlockerLoops(Array.isArray(blkRes?.loops) ? blkRes.loops : [])
      setAccessNeeds(Array.isArray(blkRes?.access_needs) ? blkRes.access_needs : [])
      setError(null)
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not load what needs you')
    }
  }, [slug, ws])
  useEffect(() => { void load() }, [load])

  const cards = useMemo(() => needsYouCards(view), [view])
  const byCard = useMemo(() => {
    const m = new Map<number, BotWorkCard>()
    for (const c of cards) for (const id of c.decision_ids ?? []) m.set(id, c)
    return m
  }, [cards])
  // obj 902783: include this bot's live open decisions from the shared Needs-you store
  // (covers loop-only decisions that sit on a loop rather than on a single card).
  const storeIds = needs.idsByBot[slug]
  const ids = useMemo(() => {
    const seen = new Set<number>()
    const out: number[] = []
    for (const id of byCard.keys()) {
      if (!seen.has(id)) { seen.add(id); out.push(id) }
    }
    for (const id of storeIds ?? []) {
      if (!seen.has(id)) { seen.add(id); out.push(id) }
    }
    return out
  }, [byCard, storeIds])

  const accessCardIds = useMemo(() => new Set(accessNeeds.map(a => a.objective_id)), [accessNeeds])
  const other = useMemo(() => {
    const byId = new Map<number, { id: number; title: string; label: string }>()
    for (const c of extraCards) {
      if (accessCardIds.has(c.id)) continue
      byId.set(c.id, {
        id: c.id,
        title: c.title,
        label: c.needs_secret_names?.length
          ? `Needs secret: ${c.needs_secret_names.join(', ')}`
          : c.reasons.map(r => NEEDS_YOU_LABELS[r]).join(', '),
      })
    }
    for (const c of cards) {
      if (accessCardIds.has(c.id) || byId.has(c.id)) continue
      const reasons = c.needs_you.filter(r => r !== 'decision')
      if (reasons.length === 0) continue
      byId.set(c.id, {
        id: c.id,
        title: c.title,
        label: reasons.map(r => NEEDS_YOU_LABELS[r]).join(', '),
      })
    }
    return [...byId.values()]
  }, [cards, extraCards, accessCardIds])

  const isEmpty = view && ids.length === 0 && other.length === 0 && accessNeeds.length === 0 && blockerLoops.length === 0

  return (
    <section
      aria-label={`What ${botName} needs from you`}
      data-testid="bot-needs-you-panel"
      className="border-b border-line-default bg-raised"
    >
      <div className="mx-auto flex max-w-[860px] flex-col gap-2 px-3 py-3 sm:px-6">
        <div className="flex items-center gap-2">
          <h2 className="text-label text-primary">Needs you</h2>
          {onOpenRuns && (
            <Button size="xs" variant="ghost" className="ml-auto" onClick={onOpenRuns}>All runs</Button>
          )}
        </div>
        {error && !view && <p role="alert" className="text-body-sm text-sig-bad-text">{error}</p>}
        {!view && !error && <Skeleton className="h-16 w-full" />}
        {isEmpty && (
          <p className="text-body-sm text-secondary" data-testid="bot-needs-you-empty">Nothing needs you right now.</p>
        )}
        {ids.length > 0 && (
          <InlineDecisionList
            ids={ids}
            from={() => botName}
            label={d => {
              const c = d.objective_id != null ? byCard.get(d.id) : undefined
              return c ? <Link to={`/o/${c.id}`} className="hover:text-accent-text"><span className="tabular-nums text-tertiary">#{c.id}</span> {c.title}</Link> : undefined
            }}
            onAnswered={() => { onChanged?.(); void load() }}
            className="rounded-lg border border-line-default bg-canvas"
          />
        )}
        {accessNeeds.length > 0 && (
          <div className="rounded-lg border border-line-default bg-canvas" data-testid="bot-needs-you-access">
            <NeedsAccessRows items={accessNeeds} onChanged={() => { onChanged?.(); void load() }} />
          </div>
        )}
        {other.length > 0 && (
          <ul className="divide-y divide-line-default rounded-lg border border-line-default bg-canvas">
            {other.map(c => (
              <li key={c.id} className="flex flex-wrap items-center gap-2 px-3 py-2 text-body-sm" data-testid="bot-needs-you-card" data-card={c.id}>
                <Link to={`/o/${c.id}`} className="min-w-0 flex-1 truncate text-primary hover:text-accent-text"><span className="tabular-nums text-tertiary">#{c.id}</span> {c.title}</Link>
                <span className="text-caption text-secondary">{c.label}</span>
              </li>
            ))}
          </ul>
        )}
        {blockerLoops.length > 0 && (
          <ul className="divide-y divide-line-default rounded-lg border border-line-default bg-canvas" data-testid="bot-needs-you-loops">
            {blockerLoops.map(l => (
              <li key={l.id} className="flex flex-wrap items-center gap-2 px-3 py-2 text-body-sm" data-testid="bot-needs-you-loop" data-loop={l.id}>
                <Link to={loopRoute(l.id)} className="min-w-0 flex-1 truncate text-primary hover:text-accent-text"><span className="tabular-nums text-tertiary">{l.ref}</span> {l.title}</Link>
                <span className="text-caption text-secondary">{l.reason || 'Needs you to unstick'}</span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  )
}
