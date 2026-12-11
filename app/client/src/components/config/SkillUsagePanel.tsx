/**
 * Skill usage (obj 902574) — the Usage view of Agent setup → Skills (advanced).
 *
 * Three read-only blocks over GET /api/admin/skill-usage[/comparison|/ignored]:
 *   1. per skill: loads in the last 7 and 30 days, which bots loaded it, when
 *      it was last used, and a Never used / Not used in 30 days flag;
 *   2. the weekly ignored list, with a copy button for the owner of the skill
 *      inventory. It is a list only: nothing here deletes or switches off a skill;
 *   3. time and cost of cards that used a skill vs SIMILAR cards that did not
 *      (same workspace and card type), always labelled correlation, not proof.
 * How it works: docs/wiki/Skill-Usage.md.
 */
import { useEffect, useState } from 'react'
import { Alert, Badge, Card, CopyButton, DataTable, SegmentedControl, Skeleton, type Column } from '../ui'
import { api } from '../../lib/api'

export interface SkillBotUse { bot: string; uses_30d: number; uses_total: number }
export interface SkillUsageRow {
  skill: string
  description: string
  in_inventory: boolean
  uses_7d: number
  uses_30d: number
  uses_total: number
  cards_30d: number
  bots: SkillBotUse[]
  last_used: string | null
  last_used_basis: 'exact' | 'session_end' | null
  never_used: boolean
  unused_30d: boolean
}
export interface SkillUsageReport {
  generated_at: string
  workspace: string | null
  sources: Record<string, number>
  skills: SkillUsageRow[]
  totals: { skills: number; used_30d: number; never_used: number; unused_30d: number }
}
export interface IgnoredSkill { skill: string; description: string; reason: 'never_used' | 'unused_30d'; last_used: string | null; last_used_basis: 'exact' | 'session_end' | null; bots: string[] }
export interface IgnoredSkillsList { week_of: string; note: string; never_used: IgnoredSkill[]; unused_30d: IgnoredSkill[]; markdown: string }
export interface CohortStats { cards: number; reviewed: number; merged: number; median_hours_to_review: number | null; median_hours_to_merge: number | null; median_cost_usd: number | null }
export interface SkillComparisonRow { skill: string; with_skill: CohortStats; similar_without: CohortStats; enough_data: boolean }
export interface SkillComparison { window_days: number; min_cards: number; label: string; similar_rule: string; measures: Record<string, string>; skills: SkillComparisonRow[] }

type Status = { label: string; tone: 'verify' | 'amber' | 'neutral' }

/** The one status a row shows. A skill whose file is gone is never "ignored". */
export function usageStatus(r: SkillUsageRow): Status {
  if (!r.in_inventory) return { label: 'File gone', tone: 'neutral' }
  if (r.never_used) return { label: 'Never used', tone: 'amber' }
  if (r.unused_30d) return { label: 'Not used in 30 days', tone: 'amber' }
  return { label: 'In use', tone: 'verify' }
}

export function formatDay(iso: string | null): string {
  if (!iso) return '—'
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? '—' : d.toISOString().slice(0, 10)
}

export function formatHours(h: number | null): string {
  if (h === null || h === undefined) return '—'
  return h >= 48 ? `${Math.round((h / 24) * 10) / 10} d` : `${h} h`
}

export function formatUsd(n: number | null): string {
  return n === null || n === undefined ? '—' : `$${n.toFixed(2)}`
}

function botsLine(bots: SkillBotUse[]): string {
  if (!bots.length) return '—'
  const shown = bots.slice(0, 3).map(b => b.bot).join(', ')
  return bots.length > 3 ? `${shown} +${bots.length - 3}` : shown
}

const USAGE_COLUMNS: Column<SkillUsageRow>[] = [
  { key: 'skill', header: 'Skill', mono: true, sortable: true, sortValue: r => r.skill, cell: r => r.skill, hideOnMobile: true },
  { key: 'd7', header: '7 days', align: 'right', mono: true, sortable: true, sortValue: r => r.uses_7d, cell: r => r.uses_7d },
  { key: 'd30', header: '30 days', align: 'right', mono: true, sortable: true, sortValue: r => r.uses_30d, cell: r => r.uses_30d },
  { key: 'bots', header: 'Bots', cell: r => botsLine(r.bots) },
  {
    key: 'last', header: 'Last used', mono: true, sortable: true, sortValue: r => r.last_used ?? '',
    cell: r => (
      <span title={r.last_used_basis === 'session_end' ? 'Older record: only the end of that session is known' : undefined}>
        {formatDay(r.last_used)}{r.last_used_basis === 'session_end' ? ' *' : ''}
      </span>
    ),
  },
  { key: 'status', header: 'Status', cell: r => { const s = usageStatus(r); return <Badge tone={s.tone}>{s.label}</Badge> } },
]

const pair = (a: string, b: string) => `${a} vs ${b}`

const COMPARISON_COLUMNS: Column<SkillComparisonRow>[] = [
  { key: 'skill', header: 'Skill', mono: true, cell: r => r.skill, hideOnMobile: true },
  { key: 'cards', header: 'Cards (used / similar)', mono: true, align: 'right', cell: r => `${r.with_skill.cards} / ${r.similar_without.cards}` },
  { key: 'review', header: 'Median time to review', mono: true, cell: r => pair(formatHours(r.with_skill.median_hours_to_review), formatHours(r.similar_without.median_hours_to_review)) },
  { key: 'merge', header: 'Median time to merge', mono: true, cell: r => pair(formatHours(r.with_skill.median_hours_to_merge), formatHours(r.similar_without.median_hours_to_merge)) },
  { key: 'cost', header: 'Median cost per card', mono: true, cell: r => pair(formatUsd(r.with_skill.median_cost_usd), formatUsd(r.similar_without.median_cost_usd)) },
  { key: 'data', header: '', cell: r => (r.enough_data ? null : <Badge tone="neutral">Few cards</Badge>) },
]

export function SkillUsagePanel({ workspace }: { workspace?: string }) {
  const [scope, setScope] = useState<'all' | 'this'>('all')
  const [report, setReport] = useState<SkillUsageReport | null>(null)
  const [ignored, setIgnored] = useState<IgnoredSkillsList | null>(null)
  const [comparison, setComparison] = useState<SkillComparison | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let live = true
    const q = scope === 'this' && workspace ? `?workspace=${encodeURIComponent(workspace)}` : ''
    setError(null)
    Promise.all([
      api.get<SkillUsageReport>(`/admin/skill-usage${q}`),
      api.get<IgnoredSkillsList>(`/admin/skill-usage/ignored${q}`),
      api.get<SkillComparison>(`/admin/skill-usage/comparison${q}`),
    ]).then(([r, i, c]) => {
      if (!live) return
      setReport(r); setIgnored(i); setComparison(c)
    }).catch((err: unknown) => {
      if (live) setError(err instanceof Error ? err.message : 'Could not load skill usage')
    })
    return () => { live = false }
  }, [scope, workspace])

  if (error) return <Alert tone="alarm" title="Skill usage did not load">{error}</Alert>
  if (!report || !ignored || !comparison) return <Skeleton className="h-64 w-full" />

  const backfilled = report.sources.backfill ?? 0

  return (
    <div className="space-y-6" data-testid="skill-usage-panel">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="max-w-prose text-sm text-fg-2">
          How often each skill file is loaded by agents on cards and in chat: {report.totals.skills} skills,{' '}
          {report.totals.used_30d} used in the last 30 days, {report.totals.never_used} never used,{' '}
          {report.totals.unused_30d} not used in 30 days.
        </p>
        {workspace && (
          <SegmentedControl
            label="Which workspaces"
            value={scope}
            onChange={k => setScope(k === 'this' ? 'this' : 'all')}
            items={[{ key: 'all', label: 'All workspaces' }, { key: 'this', label: workspace }]}
          />
        )}
      </div>

      <section aria-labelledby="skill-usage-table">
        <h3 id="skill-usage-table" className="mb-2 text-sm font-semibold text-fg-1">Use per skill</h3>
        <DataTable
          columns={USAGE_COLUMNS}
          rows={report.skills}
          rowKey={r => r.skill}
          mobileTitle={r => r.skill}
          empty={{ title: 'No skills yet', description: 'No skill files on this install and none loaded so far.' }}
        />
        {backfilled > 0 && (
          <p className="mt-2 text-xs text-fg-3">
            * {backfilled} older load{backfilled === 1 ? '' : 's'} came from session records that only keep the end of the
            session, so that time is shown instead of the exact moment.
          </p>
        )}
      </section>

      <Card>
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h3 className="text-sm font-semibold text-fg-1">Ignored skills, week of {ignored.week_of}</h3>
            <p className="mt-1 max-w-prose text-xs text-fg-3">{ignored.note}</p>
          </div>
          <CopyButton value={ignored.markdown} label="Copy list" />
        </div>
        <div className="mt-3 grid gap-4 sm:grid-cols-2">
          <IgnoredGroup title={`Never used (${ignored.never_used.length})`} items={ignored.never_used} />
          <IgnoredGroup title={`Not used in 30 days (${ignored.unused_30d.length})`} items={ignored.unused_30d} />
        </div>
      </Card>

      <section aria-labelledby="skill-usage-comparison">
        <h3 id="skill-usage-comparison" className="mb-2 text-sm font-semibold text-fg-1">
          Time and cost: cards that used a skill vs similar cards (last {comparison.window_days} days)
        </h3>
        <Alert tone="info" title="Correlation, not proof" data-testid="skill-comparison-label">
          {comparison.label.replace(/^Correlation, not proof\.\s*/, '')} {comparison.similar_rule} “Few cards” means one side has fewer than {comparison.min_cards}.
        </Alert>
        <div className="mt-3">
          <DataTable
            columns={COMPARISON_COLUMNS}
            rows={comparison.skills}
            rowKey={r => r.skill}
            mobileTitle={r => r.skill}
            empty={{ title: 'Nothing to compare yet', description: 'No card in this window loaded a skill.' }}
          />
        </div>
        <p className="mt-2 text-xs text-fg-3">Each cell reads “used the skill vs similar cards”. Times start when the card’s first run started.</p>
      </section>
    </div>
  )
}

function IgnoredGroup({ title, items }: { title: string; items: IgnoredSkill[] }) {
  return (
    <div>
      <h4 className="text-xs font-medium uppercase tracking-eyebrow text-fg-3">{title}</h4>
      {items.length === 0 ? (
        <p className="mt-1 text-sm text-fg-3">None</p>
      ) : (
        <ul className="mt-1 space-y-1 text-sm">
          {items.map(s => (
            <li key={s.skill}>
              <span className="font-mono text-fg-1">{s.skill}</span>
              {s.reason === 'unused_30d' && (
                <span className="text-fg-3"> — last used {formatDay(s.last_used)}{s.bots.length ? ` by ${s.bots.join(', ')}` : ''}</span>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
