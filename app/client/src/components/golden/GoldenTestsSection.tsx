/**
 * Golden tests on the System page (obj 902573, docs/testing/golden-tests.md).
 *
 * A fixed set of test cases is re-run on every model the cards use, so a model
 * that gets worse after a provider update is noticed. Per model: the latest run,
 * pass/fail and score per case, cost, time, and what changed since the last
 * passing run. Run now always works; automatic runs (a model changed + weekly)
 * sit behind one switch that ships OFF.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { api } from '../../lib/api'
import { errText, formatCost, formatDateTime, formatDuration } from '../../lib/format'
import { Alert, Badge, Button, Card, CardBody, CardHeader, Input, SkeletonText, Switch } from '../ui'

export interface GoldenCheck { label: string; ok: boolean; required: boolean; detail?: string }
export interface GoldenCaseRow {
  case_id: string
  status: 'passed' | 'failed' | 'skipped' | 'error' | 'not_run'
  passed: boolean
  score: number
  cost_usd: number
  tokens: number
  latency_ms: number
  served_model: string | null
  error: string | null
  checks: GoldenCheck[]
}
export interface GoldenDiffCase {
  case_id: string
  before: { passed: boolean; score: number } | null
  flipped: 'pass_to_fail' | 'fail_to_pass' | null
  score_delta: number | null
  regressed: boolean
}
export interface GoldenRun {
  id: number
  status: 'running' | 'passed' | 'failed' | 'capped' | 'skipped' | 'error'
  trigger: string
  reason: string | null
  version: string
  golden_set_version: number
  cases_total: number
  cases_passed: number
  cost_usd: number
  tokens: number
  latency_ms: number
  capped_reason: string | null
  error: string | null
  regression: boolean
  regression_card_id: number | null
  started_at: string
  diff: { compare_run_id: number; cost_delta_usd: number; latency_delta_ms: number; cases: GoldenDiffCase[] } | null
  cases?: GoldenCaseRow[]
}
export interface GoldenModel {
  id: string
  label: string
  engine: string
  roles: string[]
  running: boolean
  version: string | null
  latest_run: GoldenRun | null
  last_passing_run: { id: number; started_at: string } | null
}
export interface GoldenStatus {
  auto_enabled: boolean
  killed: boolean
  caps: { run_usd: number; day_usd: number }
  spent_today_usd: number
  set: { version: number; cases: Array<{ id: string; title: string; what_it_checks: string }> } | null
  set_error: string | null
  models: GoldenModel[]
}

const STATUS_WORDS: Record<GoldenRun['status'], { label: string; tone: 'verify' | 'alarm' | 'amber' | 'neutral' | 'info' }> = {
  running: { label: 'Running', tone: 'info' },
  passed: { label: 'All passed', tone: 'verify' },
  failed: { label: 'Some failed', tone: 'alarm' },
  capped: { label: 'Stopped at the spending limit', tone: 'amber' },
  skipped: { label: 'Not run', tone: 'neutral' },
  error: { label: 'Could not run', tone: 'amber' },
}

const CASE_WORDS: Record<GoldenCaseRow['status'], string> = {
  passed: 'Passed', failed: 'Failed', skipped: 'Not run', error: 'Error', not_run: 'Not run (limit)',
}

const TRIGGER_WORDS: Record<string, string> = {
  auto: 'model changed', manual: 'run by hand', weekly: 'weekly check', test: 'test',
}

const ROLE_WORDS: Record<string, string> = {
  default: 'default', planner: 'planner', grunt: 'small tasks', reviewer: 'AI review',
}

function roleText(roles: string[]): string {
  return roles.map(r => (r.startsWith('bot:') ? `bot ${r.slice(4)}` : ROLE_WORDS[r] ?? r)).join(', ')
}

function signedCost(n: number): string {
  return `${n >= 0 ? '+' : '−'}${formatCost(Math.abs(n))}`
}
function signedTime(ms: number): string {
  return `${ms >= 0 ? '+' : '−'}${formatDuration(Math.abs(ms))}`
}

/** "was passing", "score −0.25", "now passes" — what changed for one case. */
export function changeText(d: GoldenDiffCase | undefined): string {
  if (!d || !d.before) return ''
  if (d.flipped === 'pass_to_fail') return 'was passing'
  if (d.flipped === 'fail_to_pass') return 'now passes'
  if (d.score_delta !== null && d.score_delta !== 0) return `score ${d.score_delta > 0 ? '+' : '−'}${Math.abs(d.score_delta).toFixed(2)}`
  return 'same'
}

function ModelBlock({ m, titles, onRun, onMark, busy }: {
  m: GoldenModel
  titles: Map<string, string>
  onRun: (id: string) => void
  onMark: (id: string, note: string) => void
  busy: boolean
}) {
  const [marking, setMarking] = useState(false)
  const [note, setNote] = useState('')
  const run = m.latest_run
  const words = run ? STATUS_WORDS[m.running ? 'running' : run.status] : null
  const diffBy = new Map((run?.diff?.cases ?? []).map(c => [c.case_id, c]))
  return (
    <div data-testid={`golden-model-${m.id}`} className="rounded-md border border-line-soft p-3">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="font-medium text-fg-0">{m.label} <span className="font-mono text-xs text-fg-3">{m.id}</span></div>
          <div className="text-xs text-fg-3">Used for: {roleText(m.roles)}</div>
          {m.version && <div className="text-xs text-fg-3">Version: {m.version}</div>}
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {words && <Badge tone={words.tone}>{words.label}</Badge>}
          {!run && !m.running && <Badge tone="neutral">Not tested yet</Badge>}
          <Button size="sm" variant="secondary" disabled={busy || m.running} onClick={() => onRun(m.id)}>Run this model</Button>
          <Button size="sm" variant="ghost" disabled={busy || m.running} onClick={() => setMarking(v => !v)}>Mark model updated</Button>
        </div>
      </div>

      {marking && (
        <form
          className="mt-2 flex flex-wrap items-center gap-2"
          onSubmit={e => { e.preventDefault(); onMark(m.id, note); setMarking(false); setNote('') }}
        >
          <Input
            aria-label="What changed (optional)"
            placeholder="What changed? e.g. provider announced a new snapshot"
            value={note}
            onChange={e => setNote(e.target.value)}
            className="min-w-[16rem] flex-1"
          />
          <Button size="sm" type="submit" variant="primary">Mark and run</Button>
        </form>
      )}

      {run && (
        <div className="mt-2 space-y-2 text-sm">
          <div className="text-fg-2">
            {run.cases_passed} of {run.cases_total} passed · {formatCost(run.cost_usd)} · {formatDuration(run.latency_ms)} ·{' '}
            <span title={formatDateTime(run.started_at).title}>{formatDateTime(run.started_at).label}</span> ·{' '}
            {TRIGGER_WORDS[run.trigger] ?? run.trigger}
            {run.reason ? <span className="text-fg-3"> — {run.reason}</span> : null}
          </div>
          {run.capped_reason && <Alert tone="amber">{run.capped_reason}</Alert>}
          {run.status === 'error' && run.error && <Alert tone="amber">{run.error}</Alert>}
          {run.regression && (
            <Alert tone="alarm" title="Worse than the last passing run">
              Some cases that passed on run #{run.diff?.compare_run_id} fail now (or scored much lower).
              {run.regression_card_id
                ? <> A card was filed: <Link className="underline" to={`/o/${run.regression_card_id}`}>#{run.regression_card_id}</Link>.</>
                : ' A card for this model version was already filed.'}
              {' '}Nothing was switched or turned off automatically.
            </Alert>
          )}
          {run.diff && (
            <div data-testid="golden-diff" className="text-xs text-fg-3">
              Compared with the last passing run #{run.diff.compare_run_id}: cost {signedCost(run.diff.cost_delta_usd)}, time {signedTime(run.diff.latency_delta_ms)}.
            </div>
          )}
          {run.cases && run.cases.length > 0 && (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="text-fg-3">
                  <tr>
                    <th className="py-1 pr-3 font-medium">Test</th>
                    <th className="py-1 pr-3 font-medium">Result</th>
                    <th className="py-1 pr-3 font-medium">Score</th>
                    <th className="py-1 pr-3 font-medium">Cost</th>
                    <th className="py-1 pr-3 font-medium">Time</th>
                    <th className="py-1 font-medium">Since last pass</th>
                  </tr>
                </thead>
                <tbody>
                  {run.cases.map(c => {
                    const failed = c.checks.filter(x => !x.ok)
                    const d = diffBy.get(c.case_id)
                    return (
                      <tr key={c.case_id} className="border-t border-line-soft align-top">
                        <td className="py-1 pr-3 text-fg-1">
                          {titles.get(c.case_id) ?? c.case_id}
                          {failed.length > 0 && (
                            <ul className="mt-0.5 list-disc pl-4 text-fg-3">
                              {failed.map(x => <li key={x.label}>{x.label}{x.detail ? `: ${x.detail}` : ''}</li>)}
                            </ul>
                          )}
                          {c.error && c.status !== 'passed' && c.status !== 'failed' && <div className="text-fg-3">{c.error}</div>}
                        </td>
                        <td className="py-1 pr-3">
                          <span className={c.status === 'passed' ? 'text-sig-ok-text' : c.status === 'failed' ? 'text-sig-bad-text' : 'text-fg-3'}>
                            {CASE_WORDS[c.status]}
                          </span>
                        </td>
                        <td className="py-1 pr-3 tabular-nums">{c.status === 'passed' || c.status === 'failed' ? c.score.toFixed(2) : '—'}</td>
                        <td className="py-1 pr-3 tabular-nums">{formatCost(c.cost_usd)}</td>
                        <td className="py-1 pr-3 tabular-nums">{c.latency_ms ? formatDuration(c.latency_ms) : '—'}</td>
                        <td className={d?.regressed ? 'py-1 font-medium text-sig-bad-text' : 'py-1 text-fg-3'}>{changeText(d)}</td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
    </div>
  )
}

export function GoldenTestsSection() {
  const [data, setData] = useState<GoldenStatus | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState<string | null>(null)
  const [runCap, setRunCap] = useState('')
  const [dayCap, setDayCap] = useState('')
  const [hidden, setHidden] = useState(false)
  const pollUntil = useRef(0)

  const load = useCallback(async () => {
    try {
      const d = await api.get<GoldenStatus | null>('/admin/golden')
      if (!d || !d.caps) { setHidden(true); return }
      setData(d)
      setError(null)
      setRunCap(prev => (prev === '' ? String(d.caps.run_usd) : prev))
      setDayCap(prev => (prev === '' ? String(d.caps.day_usd) : prev))
    } catch (e) {
      // Admins only: anyone else who opens this page sees no section at all.
      if ((e as { status?: number })?.status === 403) setHidden(true)
      else setError(errText(e, 'Could not load the golden tests'))
    }
  }, [])

  useEffect(() => { void load() }, [load])

  // Poll while a run is going (and for a short while after pressing Run).
  const running = !!data?.models.some(m => m.running)
  useEffect(() => {
    if (!running && Date.now() > pollUntil.current) return
    const t = setInterval(() => { void load() }, 5000)
    return () => clearInterval(t)
  }, [running, load, data])

  const act = async (fn: () => Promise<unknown>, done: string) => {
    setBusy(true)
    setNote(null)
    try {
      await fn()
      setNote(done)
      pollUntil.current = Date.now() + 30_000
      await load()
    } catch (e) {
      setError(errText(e, 'That did not work'))
    } finally {
      setBusy(false)
    }
  }

  const runNow = (model?: string) =>
    act(() => api.post('/admin/golden/run', model ? { model } : {}), model ? `Started a run for ${model}.` : 'Started a run for every model in use.')
  const markUpdated = (model: string, text: string) =>
    act(() => api.post('/admin/golden/mark-updated', { model, note: text }), `Marked ${model} as updated and started a run.`)
  const setAuto = (on: boolean) =>
    act(() => api.put('/admin/golden/settings', { auto_enabled: on }), on ? 'Automatic runs are on.' : 'Automatic runs are off.')
  const saveCaps = () => {
    const r = Number(runCap)
    const d = Number(dayCap)
    if (!Number.isFinite(r) || r < 0 || !Number.isFinite(d) || d < 0) {
      setError('Limits must be dollar amounts of 0 or more.')
      return
    }
    void act(() => api.put('/admin/golden/settings', { run_max_usd: r, day_max_usd: d }), 'Spending limits saved.')
  }

  const titles = new Map((data?.set?.cases ?? []).map(c => [c.id, c.title]))

  if (hidden) return null
  return (
    <div id="golden-tests">
      <Card inset>
        <CardHeader
          title="Golden tests"
          eyebrow="Model quality"
          actions={<Button size="sm" variant="primary" loading={busy} disabled={!data || running} onClick={() => void runNow()}>Run now</Button>}
        />
        <CardBody>
          {!data && !error && <SkeletonText lines={3} />}
          {error && <Alert tone="amber" className="mb-3">{error}</Alert>}
          {note && <Alert tone="info" className="mb-3">{note}</Alert>}
          {data && (
            <div className="space-y-4">
              <p className="text-sm text-fg-2">
                A fixed set of {data.set?.cases.length ?? 0} test cases{data.set ? ` (version ${data.set.version})` : ''} that runs on every model
                your cards use: AI review of a good and a bad change, planning a card, a small code fix, and a decision summary. It shows when a
                model gets worse after the provider updates it. If one does, one card is filed for that model version. Nothing is switched off on its own.
              </p>
              {data.set_error && <Alert tone="alarm">The test set could not be loaded: {data.set_error}</Alert>}

              <div className="grid gap-4 sm:grid-cols-2">
                <div>
                  <Switch
                    checked={data.auto_enabled}
                    disabled={busy}
                    onChange={on => void setAuto(on)}
                    label="Run automatically when a model changes, and once a week"
                  />
                  <p className="text-xs text-fg-3">
                    Off by default. Turn it on after one Run now, once you have seen what a run costs. Run now always works.
                  </p>
                  {data.killed && <Alert tone="amber" className="mt-2">Automatic runs are stopped by the kill switch (setting golden_killed).</Alert>}
                </div>
                <form className="space-y-2" onSubmit={e => { e.preventDefault(); saveCaps() }}>
                  <div className="flex flex-wrap items-end gap-2">
                    <label className="text-xs text-fg-2">
                      Most one run may spend ($)
                      <Input aria-label="Most one run may spend in dollars" inputMode="decimal" value={runCap} onChange={e => setRunCap(e.target.value)} className="mt-1 w-24" />
                    </label>
                    <label className="text-xs text-fg-2">
                      Most per day ($)
                      <Input aria-label="Most golden tests may spend per day in dollars" inputMode="decimal" value={dayCap} onChange={e => setDayCap(e.target.value)} className="mt-1 w-24" />
                    </label>
                    <Button size="sm" type="submit" disabled={busy}>Save limits</Button>
                  </div>
                  <p data-testid="golden-spend" className="text-xs text-fg-3">
                    Spent today: {formatCost(data.spent_today_usd)} of {formatCost(data.caps.day_usd)}. A run stops before a test that would go over a limit.
                  </p>
                </form>
              </div>

              {data.models.length === 0 && <p className="text-sm text-fg-3">No enabled model is in use yet.</p>}
              <div className="space-y-3">
                {data.models.map(m => (
                  <ModelBlock key={m.id} m={m} titles={titles} busy={busy} onRun={id => void runNow(id)} onMark={(id, t) => void markUpdated(id, t)} />
                ))}
              </div>
            </div>
          )}
        </CardBody>
      </Card>
    </div>
  )
}
