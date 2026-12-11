/**
 * Settings → Seats (admin only). The subscription seat pool: every Claude /
 * Codex / Grok subscription the server can run sessions on, grouped by engine,
 * with health, usage, credential summary and per-seat actions, plus the
 * per-workspace engine-failover policy.
 *
 * Credentials are write-only here: a pasted token is cleared from state the
 * moment it is submitted and the server only ever sends back the last 4 chars.
 * Claude seats sign in from the browser (SeatClaudeSignIn — the in-app
 * `claude setup-token`); pasting a setup token stays as the fallback.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { Plus } from 'lucide-react'
import { api, ApiError } from '../../lib/api'
import { errText } from '../../lib/format'
import { useWorkspaces } from '../../hooks/useWorkspaces'
import { useOptionalAuthUser } from '../../context/AuthContext'
import { ChevronDown } from 'lucide-react'
import { Alert, Badge, Button, Card, EmptyState, Field, IconButton, Input, SectionHeader, SettingsSection, Skeleton, cn, useConfirm } from '../../components/ui'
import { Switch } from '../ui/Switch'
import { SeatDeviceLogin } from './SeatDeviceLogin'
import { SeatClaudeSignIn } from './SeatClaudeSignIn'
import { ProvisioningBanner, SeatUsageStats, type ProvisioningHint } from './SeatUsage'
import { ProviderKeysSection } from './ProviderKeysSection'
import { SeatRotationPanel } from './SeatRotationPanel'
import { ReviewerModelPanel } from './ReviewerModelPanel'
import { ModelsModule } from '../ModelsModule'
import { ModelsHelp, PRIORITY_FIELD_HINT } from './ModelsHelp'
import { Select } from '../ui/Select'
import type {
  SeatKind,
  SeatSummary,
  SeatTestOutcome as TestOutcome,
  WorkspaceFailoverPolicy as FailoverPolicy,
} from '@operationkit/shared'

export type { ProvisioningHint, SeatUsage } from './SeatUsage'
export type { SeatHealth, SeatKind, SeatSummary } from '@operationkit/shared'

const ENGINES: { kind: SeatKind; name: string; empty: string }[] = [
  { kind: 'claude', name: 'Claude', empty: 'No Claude seats yet — sessions use the server token if one is set' },
  { kind: 'codex', name: 'Codex', empty: 'No Codex seats' },
  { kind: 'grok', name: 'Grok', empty: 'No Grok seats' },
  // obj 901948: a Google AI Ultra / Pro subscription signed in to Google's agy CLI.
  // Runs Gemini 4 Neon cards; the model only appears in pickers once one is signed in.
  { kind: 'antigravity', name: 'Google AI', empty: 'No Google AI seats — Gemini 4 Neon stays hidden until one is signed in' },
]
const ENGINE_NAME: Record<SeatKind, string> = { claude: 'Claude', codex: 'Codex', grok: 'Grok', antigravity: 'Google AI' }

const TEST_COPY: Record<TestOutcome, { ok: boolean; text: string }> = {
  healthy: { ok: true, text: 'works.' },
  unparked: { ok: true, text: 'works again and is back in rotation.' },
  parked: { ok: false, text: 'failed the test and was taken out of rotation.' },
  rate_limited: { ok: false, text: 'is rate limited right now and will cool down.' },
  inconclusive: { ok: false, text: 'test was inconclusive. Try again in a minute.' },
  skipped: { ok: true, text: 'was not tested (nothing to test yet).' },
}

// ── Helpers ─────────────────────────────────────────────────────────────────
/**
 * One key per open Add form / Add click. The server treats a repeat with the
 * same key as the same request, so a double-click or a retry after a dropped
 * reply returns the seat it already made instead of adding a second one.
 */
export function newIdempotencyKey(): string {
  const c = globalThis.crypto as Crypto | undefined
  if (c?.randomUUID) return c.randomUUID()
  return `k${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}`
}

/** A Claude seat not on the in-app sign-in yet (pasted token, older flows) is offered it by name. */
export function offersClaudeSignIn(seat: Pick<SeatSummary, 'kind' | 'credential'>): boolean {
  return seat.kind === 'claude' && seat.credential.source !== 'oauth'
}

/** After a Google AI seat signs in: which Gemini models its subscription offers (obj 901948). */
export function modelsNote(models?: { listed: string[]; error?: string }): string {
  if (!models) return ''
  if (models.error || models.listed.length === 0) return ' Could not read its model list yet; use Test to try again.'
  const neon = models.listed.filter(m => /neon/i.test(m))
  return neon.length > 0
    ? ` Gemini 4 Neon is now in the model picker (${neon.join(', ')}).`
    : ` This subscription lists ${models.listed.length} Gemini model${models.listed.length === 1 ? '' : 's'} but no Gemini 4 Neon.`
}

function fmtTime(iso: string): string {
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
}
/** A reset time: the clock time, with the weekday when it is not today (obj 901395). */
export function fmtResetTime(iso: string, now = new Date()): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  const sameDay = d.toDateString() === now.toDateString()
  return sameDay ? fmtTime(iso) : `${d.toLocaleDateString([], { weekday: 'short' })} ${fmtTime(iso)}`
}
function fmtDate(iso: string | null): string | null {
  if (!iso) return null
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleDateString([], { year: 'numeric', month: 'short', day: 'numeric' })
}
const fmtTokens = (n: number) => new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 }).format(n)

export function healthBadge(seat: Pick<SeatSummary, 'health' | 'cooldownUntil' | 'cooldownReason'>): { tone: 'verify' | 'amber' | 'alarm' | 'neutral'; text: string } {
  switch (seat.health) {
    case 'healthy': return { tone: 'verify', text: 'Healthy' }
    case 'cooling_down': {
      // obj 901395: say why it rests and when it is back, so a parked seat reads at a glance.
      const why = seat.cooldownReason === 'empty_turn' ? ' (empty reply)' : seat.cooldownReason === 'limit' ? ' (usage limit)' : ''
      return { tone: 'amber', text: seat.cooldownUntil ? `Cooling down until ${fmtResetTime(seat.cooldownUntil)}${why}` : `Cooling down${why}` }
    }
    case 'needs_reconnect': return { tone: 'alarm', text: 'Needs reconnect' }
    case 'needs_admin': return { tone: 'alarm', text: 'Needs admin' }
    case 'credits_exhausted': return { tone: 'amber', text: 'Credits used up' }
    case 'disabled': return { tone: 'neutral', text: 'Disabled' }
  }
}

/** The card's status chip: credential problems first, then pool health. */
export function seatBadge(seat: Pick<SeatSummary, 'health' | 'cooldownUntil' | 'cooldownReason' | 'credential' | 'kind'>): ReturnType<typeof healthBadge> {
  if (seat.credential.needsClaudeSignIn) return { tone: 'alarm', text: 'Needs Sign in with Claude' }
  if (seat.health === 'healthy' && seat.credential.usable === false) {
    return { tone: 'amber', text: seat.kind === 'claude' ? 'Needs a token' : 'Not signed in' }
  }
  return healthBadge(seat)
}

function Chevron({ up }: { up?: boolean }) {
  return <ChevronDown aria-hidden="true" className={cn('h-4 w-4', up && 'rotate-180')} />
}

function SeatSkeleton() {
  return (
    <div className="rounded-lg border border-line bg-surface-2 p-4" aria-hidden="true">
      <div className="flex items-center gap-2">
        <Skeleton className="h-4 w-28" />
        <Skeleton className="h-4 w-16" />
      </div>
      <div className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-4">
        {Array.from({ length: 4 }).map((_, i) => <Skeleton key={i} className="h-8" />)}
      </div>
      <Skeleton className="mt-4 h-9 w-full sm:w-2/3" />
    </div>
  )
}

type Notice = { ok: boolean; text: string } | null

// ── Add Claude seat form ────────────────────────────────────────────────────
/** Shared: "<seat> works." style notice after a sign-in + test turn. */
const SIGN_IN_COPY: Record<TestOutcome, { ok: boolean; text: string }> = {
  healthy: { ok: true, text: 'is signed in and answered its test turn. Healthy.' },
  unparked: { ok: true, text: 'is signed in and answered its test turn. Back in rotation.' },
  parked: { ok: false, text: 'is signed in, but failed its test turn and is out of rotation.' },
  rate_limited: { ok: false, text: 'is signed in, but rate limited right now. It will cool down.' },
  inconclusive: { ok: false, text: 'is signed in, but the test turn was inconclusive. Press Test now in a minute.' },
  skipped: { ok: true, text: 'is signed in.' },
}
function signInNotice(name: string, outcome: TestOutcome): Notice {
  const copy = SIGN_IN_COPY[outcome] ?? { ok: false, text: `is signed in (test: ${outcome}).` }
  return { ok: copy.ok, text: `${name} ${copy.text}` }
}

/** "Paste a token instead" style switch between the two ways to connect a seat. */
function TextToggle({ onClick, children, disabled }: { onClick: () => void; children: ReactNode; disabled?: boolean }) {
  return (
    <Button type="button" variant="ghost" size="sm" onClick={onClick} disabled={disabled} className="-ml-2 text-accent-hover">
      {children}
    </Button>
  )
}

function AddClaudeForm({ onAdded, onCancel, onNotice }: {
  onAdded: (seat: SeatSummary) => void; onCancel: () => void; onNotice: (n: Notice) => void
}) {
  const [mode, setMode] = useState<'signin' | 'paste'>('signin')
  const [label, setLabel] = useState('')
  const [token, setToken] = useState('')
  const [expiresAt, setExpiresAt] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const idempotencyKey = useRef(newIdempotencyKey())
  const sending = useRef(false)

  const submit = async (e: FormEvent) => {
    e.preventDefault()
    const credential = token.trim()
    // Drop the value from state before the request is even sent.
    setToken('')
    if (!credential) {
      setError('Paste the setup token first.')
      return
    }
    if (sending.current) return
    sending.current = true
    setSaving(true)
    setError('')
    try {
      const body: Record<string, unknown> = { kind: 'claude', credential, idempotencyKey: idempotencyKey.current }
      if (label.trim()) body.label = label.trim()
      if (expiresAt) body.expiresAt = expiresAt
      const res = await api.post<{ ok: boolean; seat: SeatSummary; duplicate?: boolean }>('/admin/seats', body)
      onNotice(res.duplicate
        ? { ok: true, text: `That token is already on ${res.seat?.label || 'a Claude seat'}. Nothing new was added.` }
        : { ok: true, text: `${res.seat?.label || 'Claude seat'} added.` })
      onAdded(res.seat)
    } catch (err) {
      setError(errText(err, 'Adding the seat failed.'))
    } finally {
      sending.current = false
      setSaving(false)
    }
  }

  return (
    <div className="space-y-4 rounded-md border border-line bg-surface-1 p-4" role="group" aria-label="Add Claude seat">
      <Field label="Label" id="seat-claude-label">
        <Input value={label} onChange={e => setLabel(e.target.value)} placeholder="Seat 1" autoComplete="off" disabled={saving} />
      </Field>

      {mode === 'signin' ? (
        <>
          <SeatClaudeSignIn<SeatSummary>
            label={label}
            onSuccess={(seat, outcome) => {
              onNotice(signInNotice(seat?.label || 'Claude seat', outcome))
              onAdded(seat)
            }}
            onCancel={onCancel}
          />
          <div className="border-t border-line pt-2">
            <TextToggle onClick={() => setMode('paste')}>Have a setup token already? Paste it instead</TextToggle>
          </div>
        </>
      ) : (
        <form onSubmit={submit} className="space-y-3" aria-label="Paste a Claude setup token">
          <Field
            label="Setup token"
            id="seat-claude-token"
            hint={<>From <code className="font-mono text-fg-1">claude setup-token</code> on a machine signed in to the subscription. It is stored encrypted and never shown again.</>}
          >
            <Input
              type="password"
              autoComplete="off"
              spellCheck={false}
              className="font-mono"
              value={token}
              onChange={e => setToken(e.target.value)}
              disabled={saving}
            />
          </Field>
          <Field label="Expires" optional id="seat-claude-expiry">
            <Input type="date" className="sm:max-w-[220px]" value={expiresAt} onChange={e => setExpiresAt(e.target.value)} disabled={saving} />
          </Field>
          {error && <Alert tone="alarm" title={error} />}
          <div className="flex flex-wrap gap-2">
            <Button type="submit" variant="primary" loading={saving}>Add seat</Button>
            <Button type="button" variant="ghost" onClick={onCancel} disabled={saving}>Cancel</Button>
          </div>
          <div className="border-t border-line pt-2">
            <TextToggle onClick={() => { setMode('signin'); setToken(''); setError('') }} disabled={saving}>Sign in with Claude instead (no terminal)</TextToggle>
          </div>
        </form>
      )}
    </div>
  )
}

// ── One seat ────────────────────────────────────────────────────────────────

// ── Benched seat: Check now / Clear cooldown (obj 902607, client issue #15) ──
/** Reply of POST /api/admin/accounts/:id/recheck (the live probe). */
export interface SeatRecheckResult {
  ok: boolean
  stillLimited?: boolean
  probed?: boolean
  note?: string
  resetsAt?: string | null
  needsReconnect?: boolean
  cleared?: boolean
  inconclusive?: boolean
  error?: string
}

/** A Claude seat cooling down after a usage limit (or an empty reply): the one the two buttons are for. */
export function isBenchedSeat(seat: Pick<SeatSummary, 'kind' | 'health'>): boolean {
  return seat.kind === 'claude' && seat.health === 'cooling_down'
}

/** Why the seat is benched and until when, in one line. */
export function benchLine(seat: Pick<SeatSummary, 'cooldownUntil' | 'cooldownReason'>): string {
  const why = seat.cooldownReason === 'empty_turn' ? 'A reply came back empty' : 'It hit its Claude usage limit'
  return seat.cooldownUntil ? `${why}. Benched until ${fmtResetTime(seat.cooldownUntil)}.` : `${why}. Benched.`
}

/** What "Check now" found, as the line shown to the admin. */
export function recheckNotice(name: string, res: SeatRecheckResult): { ok: boolean; text: string } {
  if (res.cleared) return { ok: true, text: `${name} passed the check and is back in rotation.` }
  if (res.needsReconnect) return { ok: false, text: `${name}'s sign-in no longer works. Press Reconnect to sign in again.` }
  if (res.inconclusive) return { ok: false, text: `The check on ${name} was inconclusive${res.error ? ` (${res.error.slice(0, 160)})` : ''}. Try again in a minute.` }
  if (res.stillLimited) return { ok: false, text: `${name} is still at its usage limit${res.resetsAt ? `; it resets ${fmtResetTime(res.resetsAt)}` : ''}.` }
  if (res.probed === false) return { ok: true, text: `${name}: ${res.note || 'nothing to check'}.` }
  return { ok: true, text: `${name} was checked.` }
}

function SeatCard({ seat, onChange, onRemoved, onNotice, confirm }: {
  seat: SeatSummary
  onChange: (seat: SeatSummary) => void
  onRemoved: (id: string) => void
  onNotice: (n: Notice) => void
  confirm: ReturnType<typeof useConfirm>['confirm']
}) {
  const [busy, setBusy] = useState<null | 'rename' | 'priority' | 'enabled' | 'test' | 'rotate' | 'remove' | 'recheck' | 'clear'>(null)
  const isAdmin = useOptionalAuthUser()?.role === 'admin'
  const [renaming, setRenaming] = useState(false)
  const [labelDraft, setLabelDraft] = useState(seat.label)
  const [priorityDraft, setPriorityDraft] = useState(String(seat.priority))
  const [rotating, setRotating] = useState(false)
  const [rotateMode, setRotateMode] = useState<'signin' | 'paste'>('signin')
  const [rotateToken, setRotateToken] = useState('')
  const [rotateExpiry, setRotateExpiry] = useState('')
  const [rowError, setRowError] = useState('')
  const [rowInfo, setRowInfo] = useState('')
  const id = encodeURIComponent(seat.id)
  const name = seat.label || `${ENGINE_NAME[seat.kind]} seat`
  const badge = seatBadge(seat)
  const isClaude = seat.kind === 'claude'
  const needsSignIn = !!seat.credential.needsClaudeSignIn
  const notSignedIn = !needsSignIn && seat.credential.usable === false

  useEffect(() => { setPriorityDraft(String(seat.priority)) }, [seat.priority])

  const patch = async (what: 'rename' | 'priority' | 'enabled', body: Record<string, unknown>) => {
    setBusy(what)
    setRowError('')
    try {
      const res = await api.patch<{ ok: boolean; seat: SeatSummary }>(`/admin/seats/${id}`, body)
      onChange(res.seat)
      return true
    } catch (err) {
      setRowError(errText(err, 'Saving failed.'))
      return false
    } finally {
      setBusy(null)
    }
  }

  const saveLabel = async () => {
    const next = labelDraft.trim()
    if (next === seat.label) { setRenaming(false); return }
    if (await patch('rename', { label: next })) setRenaming(false)
  }

  const savePriority = async (value: number) => {
    if (!Number.isFinite(value) || value === seat.priority) { setPriorityDraft(String(seat.priority)); return }
    await patch('priority', { priority: Math.round(value) })
  }

  const test = async () => {
    setBusy('test')
    setRowError('')
    onNotice(null)
    try {
      const res = await api.post<{ ok: boolean; outcome: TestOutcome; seat: SeatSummary }>(`/admin/seats/${id}/test`, undefined, { timeoutMs: 90_000 })
      if (res.seat) onChange(res.seat)
      const copy = TEST_COPY[res.outcome] ?? { ok: false, text: `test finished: ${res.outcome}.` }
      onNotice({ ok: copy.ok, text: `${name} ${copy.text}` })
    } catch (err) {
      setRowError(errText(err, 'The test did not finish.'))
    } finally {
      setBusy(null)
    }
  }

  /** Re-read this seat after an account-router write (those replies carry no SeatSummary). */
  const refreshSeat = async () => {
    try {
      const res = await api.get<{ seats: SeatSummary[] }>('/admin/seats')
      const next = res.seats?.find(s => s.id === seat.id)
      if (next) onChange(next)
    } catch { /* the next poll catches up */ }
  }

  const recheck = async () => {
    setBusy('recheck')
    setRowError('')
    onNotice(null)
    try {
      const res = await api.post<SeatRecheckResult>(`/admin/accounts/${id}/recheck`, undefined, { timeoutMs: 90_000 })
      onNotice(recheckNotice(name, res))
      await refreshSeat()
    } catch (err) {
      setRowError(errText(err, 'The check did not finish.'))
    } finally {
      setBusy(null)
    }
  }

  const clearCooldown = async () => {
    const ok = await confirm({
      title: `Clear the cooldown on ${name}?`,
      message: 'The seat goes back into rotation now, without a test. If it is still at its Claude usage limit, the next card on it is benched again. Check now tests it first.',
      confirmLabel: 'Clear cooldown',
    })
    if (!ok) return
    setBusy('clear')
    setRowError('')
    onNotice(null)
    try {
      await api.post(`/admin/accounts/${id}/clear-bench`)
      onNotice({ ok: true, text: `Cooldown cleared. ${name} is back in rotation.` })
      await refreshSeat()
    } catch (err) {
      setRowError(errText(err, 'Clearing the cooldown failed.'))
    } finally {
      setBusy(null)
    }
  }

  const rotate = async (e: FormEvent) => {
    e.preventDefault()
    const credential = rotateToken.trim()
    setRotateToken('')
    if (!credential) { setRowError('Paste the new setup token first.'); return }
    setBusy('rotate')
    setRowError('')
    try {
      const body: Record<string, unknown> = { credential }
      if (rotateExpiry) body.expiresAt = rotateExpiry
      const res = await api.post<{ ok: boolean; seat: SeatSummary }>(`/admin/seats/${id}/rotate`, body)
      onChange(res.seat)
      setRotating(false)
      setRotateExpiry('')
      onNotice({ ok: true, text: `New token saved for ${name}.` })
    } catch (err) {
      setRowError(errText(err, 'Saving the new token failed.'))
    } finally {
      setBusy(null)
    }
  }

  const remove = async () => {
    const ok = await confirm({
      title: `Remove ${name}?`,
      message: seat.sessions.active > 0
        ? `${name} is running ${seat.sessions.active} session${seat.sessions.active === 1 ? '' : 's'} right now. Nothing is cut off: the seat is disabled so no new work starts on it, and you can remove it once that work finishes.`
        : 'The seat leaves the pool and its stored sign-in is deleted. Its usage history stays in the logs. This cannot be undone.',
      confirmLabel: seat.sessions.active > 0 ? 'Disable and drain' : 'Remove seat',
      danger: true,
    })
    if (!ok) return
    setBusy('remove')
    setRowError('')
    setRowInfo('')
    try {
      await api.del(`/admin/seats/${id}`)
      onNotice({ ok: true, text: `${name} removed.` })
      onRemoved(seat.id)
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        const b = err.body as { error?: string; seat?: SeatSummary } | null
        if (b?.seat) onChange(b.seat)
        // A sentence from the server, or (older servers) a bare code → our own wording.
        setRowInfo(b?.error && /\s/.test(b.error) ? b.error : 'This seat is running sessions right now. It is disabled so no new work starts on it; remove it when they finish.')
      } else {
        setRowError(errText(err, 'Removing the seat failed.'))
      }
    } finally {
      setBusy(null)
    }
  }

  const cred = seat.credential
  const added = fmtDate(cred.addedAt)
  const expires = fmtDate(cred.expiresAt)

  return (
    <Card className="space-y-3" data-testid={`seat-${seat.id}`}>
      {/* Title row */}
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          {renaming ? (
            <form className="flex flex-wrap items-center gap-2" onSubmit={e => { e.preventDefault(); void saveLabel() }}>
              <Input
                id={`seat-label-${seat.id}`}
                aria-label="Seat name"
                className="max-w-[260px] flex-1"
                value={labelDraft}
                autoFocus
                autoComplete="off"
                onChange={e => setLabelDraft(e.target.value)}
                onKeyDown={e => { if (e.key === 'Escape') { setRenaming(false); setLabelDraft(seat.label) } }}
                disabled={busy === 'rename'}
              />
              <Button type="submit" variant="primary" loading={busy === 'rename'}>Save</Button>
              <Button type="button" variant="ghost" onClick={() => { setRenaming(false); setLabelDraft(seat.label) }} disabled={busy === 'rename'}>Cancel</Button>
            </form>
          ) : (
            <div className="flex flex-wrap items-center gap-2">
              <Badge mono className="uppercase tracking-eyebrow">{ENGINE_NAME[seat.kind]}</Badge>
              <h4 className="truncate font-display text-lg font-semibold tracking-tight text-fg-0">{name}</h4>
              <Badge tone={badge.tone}>{badge.text}</Badge>
              {seat.consecutiveFailures > 0 && (
                <span className="text-xs text-fg-3">{seat.consecutiveFailures} failure{seat.consecutiveFailures === 1 ? '' : 's'} in a row</span>
              )}
            </div>
          )}
        </div>
        <Switch
          checked={seat.enabled}
          onChange={v => void patch('enabled', { enabled: v })}
          busy={busy === 'enabled'}
          disabled={!!busy && busy !== 'enabled'}
          label={seat.enabled ? 'Enabled' : 'Disabled'}
        />
      </div>

      {/* Stats */}
      <dl className="grid grid-cols-2 gap-x-4 gap-y-2 text-sm sm:grid-cols-4">
        <div>
          <dt className="text-fg-3">Sessions</dt>
          <dd className="font-mono text-fg-1">{seat.sessions.active} active · {seat.sessions.today} today</dd>
        </div>
        <div>
          <dt className="text-fg-3">Usage today</dt>
          <dd className="font-mono text-fg-1">
            {fmtTokens(seat.usageToday.tokens)} tokens{isClaude && ` · $${seat.usageToday.cost.toFixed(2)}`}
          </dd>
        </div>
        {seat.usage && <SeatUsageStats usage={seat.usage} />}
        <div className="col-span-2">
          <dt className="text-fg-3">Credential</dt>
          <dd className="flex flex-wrap items-center gap-x-2 gap-y-1 text-fg-1">
            <span className="font-mono">
              {cred.kind === 'setup_token' ? `Setup token ••••${cred.last4 ?? '????'}` : 'CLI login'}
            </span>
            {isClaude && cred.source === 'oauth' && <span className="text-fg-3">via Sign in with Claude</span>}
            {isClaude && cred.source === 'pasted' && <span className="text-fg-3">pasted token</span>}
            {added && <span className="text-fg-3">added {added}</span>}
            {expires && (
              <span
                className={cn(
                  cred.expiry === 'expired' ? 'text-danger' : cred.expiry === 'expiring' ? 'text-warning' : 'text-fg-3',
                )}
              >
                {cred.expiry === 'expired' ? `expired ${expires}` : `expires ${expires}`}
              </span>
            )}
          </dd>
        </div>
      </dl>

      {needsSignIn && !rotating && (
        <Alert tone="alarm" title="Sessions cannot use this seat">
          <p className="text-fg-1">
            This seat is signed in with the Claude CLI, which sandboxed sessions cannot use, so it stays unavailable.
            Sign in with Claude once to switch it to a setup token. Its name, priority and history stay.
          </p>
          <Button variant="secondary" className="mt-2" onClick={() => { setRotating(true); setRotateMode('signin'); setRowError('') }} disabled={!!busy}>
            Reconnect with Sign in with Claude
          </Button>
        </Alert>
      )}
      {notSignedIn && !rotating && (
        <p className="text-sm text-warning">
          {isClaude ? 'No usable token yet. Press Reconnect to sign in.' : 'Not signed in yet. Press Sign in again to finish the login.'}
        </p>
      )}

      {isBenchedSeat(seat) && (
        <Alert tone="amber" title="Benched" data-testid={`seat-bench-${seat.id}`}>
          <p className="text-fg-1">
            {benchLine(seat)} If usage was reset on Claude's side, Check now tests the seat and puts it back.
          </p>
          {isAdmin && (
            <div className="mt-2 flex flex-wrap gap-2">
              <Button variant="secondary" onClick={() => void recheck()} loading={busy === 'recheck'} disabled={!!busy && busy !== 'recheck'} data-testid={`seat-recheck-${seat.id}`}>
                {busy === 'recheck' ? 'Checking…' : 'Check now'}
              </Button>
              <Button variant="ghost" onClick={() => void clearCooldown()} loading={busy === 'clear'} disabled={!!busy && busy !== 'clear'} data-testid={`seat-clear-bench-${seat.id}`}>
                Clear cooldown
              </Button>
            </div>
          )}
          {busy === 'recheck' && <p className="mt-1 text-xs text-fg-3" aria-live="polite">Running a small test turn. This can take up to a minute.</p>}
        </Alert>
      )}

      {/* Actions */}
      <div className="flex flex-wrap items-center gap-2 border-t border-line-soft pt-3">
        <Field
          id={`seat-priority-${seat.id}`}
          label="Priority"
          className="flex-row items-center"
          labelClassName="font-normal text-fg-2"
        >
          <Input
            type="number"
            inputMode="numeric"
            className="w-20 font-mono"
            value={priorityDraft}
            onChange={e => setPriorityDraft(e.target.value)}
            onBlur={() => void savePriority(Number(priorityDraft))}
            onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); void savePriority(Number(priorityDraft)) } }}
            disabled={busy === 'priority'}
            aria-describedby={`seat-priority-hint-${seat.id}`}
          />
          <span id={`seat-priority-hint-${seat.id}`} className="text-xs text-fg-3">{PRIORITY_FIELD_HINT}</span>
        </Field>
        {!renaming && <Button variant="ghost" onClick={() => { setLabelDraft(seat.label); setRenaming(true) }} disabled={!!busy}>Rename</Button>}
        <Button variant="secondary" onClick={() => void test()} loading={busy === 'test'} disabled={!!busy && busy !== 'test'}>
          {busy === 'test' ? 'Testing…' : 'Test now'}
        </Button>
        <Button variant="secondary" onClick={() => { setRotating(r => !r); setRotateMode('signin'); setRotateToken(''); setRowError('') }} disabled={!!busy} aria-expanded={rotating}>
          {!isClaude ? 'Sign in again' : offersClaudeSignIn(seat) && !needsSignIn ? 'Reconnect with Sign in with Claude' : 'Reconnect'}
        </Button>
        <Button variant="danger" onClick={() => void remove()} loading={busy === 'remove'} disabled={!!busy && busy !== 'remove'} className="sm:ml-auto">
          Remove
        </Button>
      </div>
      {busy === 'test' && (
        <p className="text-xs text-fg-3" aria-live="polite">Running a small test turn. This can take up to a minute.</p>
      )}

      {rotating && isClaude && rotateMode === 'signin' && (
        <div className="space-y-2 rounded-md border border-line bg-surface-1 p-4">
          <SeatClaudeSignIn<SeatSummary>
            seatId={seat.id}
            onSuccess={(s, outcome) => {
              if (s) onChange(s)
              setRotating(false)
              onNotice(signInNotice(name, outcome))
            }}
            onCancel={() => setRotating(false)}
          />
          <div className="border-t border-line pt-2">
            <TextToggle onClick={() => setRotateMode('paste')}>Paste a setup token instead</TextToggle>
          </div>
        </div>
      )}
      {rotating && isClaude && rotateMode === 'paste' && (
        <form onSubmit={rotate} className="space-y-3 rounded-md border border-line bg-surface-1 p-4" aria-label={`Rotate token for ${name}`}>
          <Field label="New setup token" id={`seat-rotate-${seat.id}`} hint="The old token is replaced. The new one is stored encrypted and never shown again.">
            <Input
              type="password"
              autoComplete="off"
              spellCheck={false}
              className="font-mono"
              value={rotateToken}
              onChange={e => setRotateToken(e.target.value)}
              disabled={busy === 'rotate'}
            />
          </Field>
          <Field label="Expires" optional id={`seat-rotate-expiry-${seat.id}`}>
            <Input type="date" className="sm:max-w-[220px]" value={rotateExpiry} onChange={e => setRotateExpiry(e.target.value)} disabled={busy === 'rotate'} />
          </Field>
          <div className="flex flex-wrap gap-2">
            <Button type="submit" variant="primary" loading={busy === 'rotate'}>Save new token</Button>
            <Button type="button" variant="ghost" onClick={() => { setRotating(false); setRotateToken('') }} disabled={busy === 'rotate'}>Cancel</Button>
          </div>
        </form>
      )}
      {rotating && !isClaude && (
        <SeatDeviceLogin<SeatSummary>
          seatId={seat.id}
          engine={ENGINE_NAME[seat.kind]}
          onSuccess={(s, models) => {
            if (s) onChange(s)
            setRotating(false)
            onNotice({ ok: true, text: `${name} is signed in.${modelsNote(models)}` })
          }}
          onCancel={() => setRotating(false)}
        />
      )}

      {rowInfo && <Alert tone="amber">{rowInfo}</Alert>}
      {rowError && <Alert tone="alarm" title={rowError} />}
    </Card>
  )
}

// ── Engine section ──────────────────────────────────────────────────────────
function EngineSection({ kind, name, empty, seats, onSeat, onRemoved, onNotice, confirm }: {
  kind: SeatKind
  name: string
  empty: string
  seats: SeatSummary[]
  onSeat: (seat: SeatSummary) => void
  onRemoved: (id: string) => void
  onNotice: (n: Notice) => void
  confirm: ReturnType<typeof useConfirm>['confirm']
}) {
  const [adding, setAdding] = useState(false)
  const [creating, setCreating] = useState(false)
  const [loginSeat, setLoginSeat] = useState<string | null>(null)
  const [error, setError] = useState('')
  // Kept across a failed attempt so a retry reuses it; a new one per successful add.
  const addKey = useRef<string | null>(null)
  const sending = useRef(false)

  const startAdd = async () => {
    setError('')
    if (kind === 'claude') { setAdding(true); return }
    if (sending.current) return
    sending.current = true
    setCreating(true)
    addKey.current ??= newIdempotencyKey()
    try {
      const res = await api.post<{ ok: boolean; seat: SeatSummary }>('/admin/seats', { kind, idempotencyKey: addKey.current })
      addKey.current = null
      onSeat(res.seat)
      setLoginSeat(res.seat.id)
    } catch (err) {
      setError(errText(err, `Adding the ${name} seat failed.`))
    } finally {
      sending.current = false
      setCreating(false)
    }
  }

  const addButton = (
    <Button variant="secondary" leftIcon={<Plus className="h-4 w-4" />} onClick={() => void startAdd()} loading={creating} disabled={adding || !!loginSeat}>
      Add {name} seat
    </Button>
  )

  return (
    <section aria-labelledby={`seats-${kind}`} className="space-y-3">
      <SectionHeader
        level={3}
        headingId={`seats-${kind}`}
        className="mb-0 sm:items-center"
        title={<>{name} <span className="font-mono text-xs font-normal text-fg-3">{seats.length}</span></>}
        actions={seats.length > 0 && addButton}
      />

      {adding && kind === 'claude' && (
        <AddClaudeForm onAdded={s => { onSeat(s); setAdding(false) }} onCancel={() => setAdding(false)} onNotice={onNotice} />
      )}
      {loginSeat && (
        <SeatDeviceLogin<SeatSummary>
          seatId={loginSeat}
          engine={name}
          onSuccess={(s, models) => {
            if (s) onSeat(s)
            setLoginSeat(null)
            onNotice({ ok: true, text: `${s?.label || `${name} seat`} is signed in.${modelsNote(models)}` })
          }}
          onCancel={() => setLoginSeat(null)}
        />
      )}
      {error && <Alert tone="alarm" title={error} />}

      {seats.length === 0 ? (
        !adding && !loginSeat && (
          <div className="rounded-lg border border-dashed border-line bg-surface-1">
            <EmptyState compact title={empty} description={`Add a ${name} subscription so sessions can run on it.`} action={addButton} />
          </div>
        )
      ) : (
        <div className="space-y-3">
          {seats.map(s => (
            <SeatCard key={s.id} seat={s} onChange={onSeat} onRemoved={onRemoved} onNotice={onNotice} confirm={confirm} />
          ))}
        </div>
      )}
    </section>
  )
}

// ── Failover panel ──────────────────────────────────────────────────────────
function pickInitialWorkspace(slugs: string[]): string {
  let stored: string | null = null
  try { stored = localStorage.getItem('cc-workspace') } catch { /* storage blocked */ }
  return stored && slugs.includes(stored) ? stored : slugs[0] ?? ''
}

function FailoverPanel({ onNotice }: { onNotice: (n: Notice) => void }) {
  const { slugs, labelOf } = useWorkspaces()
  const choices = useMemo(() => slugs.filter(s => s !== 'all'), [slugs])
  const [workspace, setWorkspace] = useState('')
  const [saved, setSaved] = useState<FailoverPolicy | null>(null)
  const [enabled, setEnabled] = useState(false)
  const [order, setOrder] = useState<SeatKind[]>(['claude', 'codex', 'grok'])
  const [loading, setLoading] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    if (!workspace && choices.length) setWorkspace(pickInitialWorkspace(choices))
  }, [choices, workspace])

  useEffect(() => {
    if (!workspace) return
    let live = true
    setLoading(true)
    setError('')
    api.get<FailoverPolicy>(`/admin/seats/failover/${encodeURIComponent(workspace)}`)
      .then(p => {
        if (!live) return
        setSaved(p)
        setEnabled(p.enabled)
        setOrder(p.order)
      })
      .catch(err => { if (live) setError(errText(err, 'Could not load the failover setting.')) })
      .finally(() => { if (live) setLoading(false) })
    return () => { live = false }
  }, [workspace])

  const dirty = !!saved && (saved.enabled !== enabled || saved.order.join() !== order.join())

  const move = (i: number, delta: -1 | 1) => {
    setOrder(o => {
      const j = i + delta
      if (j < 0 || j >= o.length) return o
      const next = [...o]
      ;[next[i], next[j]] = [next[j], next[i]]
      return next
    })
  }

  const save = async () => {
    setSaving(true)
    setError('')
    try {
      const p = await api.put<FailoverPolicy>(`/admin/seats/failover/${encodeURIComponent(workspace)}`, { enabled, order })
      setSaved(p)
      setEnabled(p.enabled)
      setOrder(p.order)
      onNotice({ ok: true, text: 'Failover setting saved.' })
    } catch (err) {
      setError(errText(err, 'Saving the failover setting failed.'))
    } finally {
      setSaving(false)
    }
  }

  return (
    <SettingsSection
      id="seats-failover"
      title="Engine failover"
      className="rounded-lg border border-line bg-surface-2 p-4"
      bodyClassName="space-y-3"
      actions={choices.length > 1 && (
        <Field id="seats-failover-ws" label="Workspace" className="flex-row items-center gap-2" labelClassName="font-normal text-fg-2">
          <Select className="w-auto" value={workspace} onChange={v => setWorkspace(v)} disabled={saving}>
            {choices.map(s => <option key={s} value={s}>{labelOf(s)}</option>)}
          </Select>
        </Field>
      )}
    >

      {!workspace ? (
        <p className="text-sm text-fg-3">No workspaces yet.</p>
      ) : loading && !saved ? (
        <div className="space-y-2" aria-hidden="true">
          <Skeleton className="h-6 w-3/4" />
          <Skeleton className="h-11 w-full" />
          <Skeleton className="h-11 w-full" />
          <Skeleton className="h-11 w-full" />
        </div>
      ) : (
        <>
          <Switch
            checked={enabled}
            onChange={setEnabled}
            disabled={saving || loading}
            label="If every seat of a card's engine is down, run it on another engine"
          />
          <ol className={cn('space-y-1.5 transition-opacity duration-base', !enabled && 'opacity-60')} aria-label="Failover order">
            {order.map((k, i) => (
              <li key={k} className="flex min-h-[44px] items-center gap-2 rounded-md border border-line bg-surface-1 pl-3 pr-1">
                <span className="w-5 font-mono text-xs text-fg-3">{i + 1}</span>
                <span className="flex-1 text-sm text-fg-1">{ENGINE_NAME[k]}</span>
                <IconButton label={`Move ${ENGINE_NAME[k]} up`} onClick={() => move(i, -1)} disabled={i === 0 || saving} className="disabled:cursor-not-allowed disabled:opacity-35">
                  <Chevron up />
                </IconButton>
                <IconButton label={`Move ${ENGINE_NAME[k]} down`} onClick={() => move(i, 1)} disabled={i === order.length - 1 || saving} className="disabled:cursor-not-allowed disabled:opacity-35">
                  <Chevron />
                </IconButton>
              </li>
            ))}
          </ol>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-xs text-fg-3">Cards pinned to one engine never move.</p>
            <Button variant="primary" onClick={() => void save()} loading={saving} disabled={!dirty || loading}>Save</Button>
          </div>
        </>
      )}
      {error && <Alert tone="alarm" title={error} />}
    </SettingsSection>
  )
}

// ── Seat list (shared by Settings → Seats and the Dashboard) ────────────────
/**
 * Every seat, grouped by engine, with every action (add, sign in, reconnect,
 * test, rename, priority, enable, remove). The Dashboard renders this same
 * component, so there is exactly one way to manage seats. (obj 720368)
 */
export function SeatPool({ refreshMs }: { refreshMs?: number } = {}) {
  const [seats, setSeats] = useState<SeatSummary[] | null>(null)
  const [loadError, setLoadError] = useState('')
  const [provisioning, setProvisioning] = useState<ProvisioningHint | null>(null)
  const [notice, setNotice] = useState<Notice>(null)
  const { confirm, confirmDialog } = useConfirm()

  // A poll that started before a local change (rename, remove, sign-in) and
  // resolves after it must not overwrite that change with stale data — the
  // obj 718892 "nickname reverts on poll" race. Only the newest request wins,
  // and every local write invalidates any request already in flight.
  const seq = useRef(0)
  const load = useCallback(async () => {
    const mine = ++seq.current
    try {
      const res = await api.get<{ seats: SeatSummary[]; provisioning?: ProvisioningHint | null }>('/admin/seats')
      if (mine !== seq.current) return
      setSeats(res.seats ?? [])
      setProvisioning(res.provisioning ?? null)
      setLoadError('')
    } catch (err) {
      if (mine !== seq.current) return
      setLoadError(errText(err, 'Could not load seats.'))
      setSeats(prev => prev ?? [])
    }
  }, [])

  useEffect(() => { void load() }, [load])
  useEffect(() => {
    if (!refreshMs) return
    const t = setInterval(() => { void load() }, refreshMs)
    return () => clearInterval(t)
  }, [load, refreshMs])

  const upsert = useCallback((seat: SeatSummary) => {
    if (!seat) return
    seq.current++
    setSeats(list => {
      const cur = list ?? []
      // Keep the last known usage if a mutation response came back without it.
      return cur.some(s => s.id === seat.id)
        ? cur.map(s => (s.id === seat.id ? { ...seat, usage: seat.usage ?? s.usage } : s))
        : [...cur, seat]
    })
  }, [])
  const removeLocal = useCallback((id: string) => {
    seq.current++
    setSeats(list => (list ?? []).filter(s => s.id !== id))
  }, [])

  const byKind = useMemo(() => {
    const groups: Record<SeatKind, SeatSummary[]> = { claude: [], codex: [], grok: [], antigravity: [] }
    for (const s of seats ?? []) (groups[s.kind] ?? groups.claude).push(s)
    for (const k of Object.keys(groups) as SeatKind[]) groups[k].sort((a, b) => a.priority - b.priority)
    return groups
  }, [seats])

  return (
    <div className="space-y-6">
      {notice && (
        <div aria-live="polite">
          <Alert tone={notice.ok ? 'verify' : 'alarm'}>{notice.text}</Alert>
        </div>
      )}
      {loadError && <Alert tone="alarm" title="Could not load seats">{loadError}</Alert>}
      <ProvisioningBanner hint={provisioning} />

      {seats === null ? (
        <div className="space-y-3" data-testid="seats-loading">
          <Skeleton className="h-5 w-24" />
          <SeatSkeleton />
          <SeatSkeleton />
        </div>
      ) : (
        ENGINES.map(e => (
          <EngineSection
            key={e.kind}
            kind={e.kind}
            name={e.name}
            empty={e.empty}
            seats={byKind[e.kind]}
            onSeat={upsert}
            onRemoved={removeLocal}
            onNotice={setNotice}
            confirm={confirm}
          />
        ))
      )}
      {confirmDialog}
    </div>
  )
}

// ── Page ────────────────────────────────────────────────────────────────────
// Renamed from Settings → Seats to Settings → Models in the sprint 4b reorg
// (obj 900496, see docs/settings/SPRINT-4B-REORG.md): the subscription seat
// pool below is unchanged behavior, with BYOK provider keys, engine failover,
// and the model registry (moved from the Dashboard, not rebuilt) alongside it
// so "which model runs, on whose credentials" is one page.
export function SettingsSeats() {
  const [notice, setNotice] = useState<Notice>(null)
  return (
    <div className="space-y-6">
      <ModelsHelp />

      <SettingsSection
        title="Subscription seats"
        description="Subscriptions sessions run on. Each card uses the healthy seat with the lowest priority number for its engine; a seat that hits a limit cools down and the next one takes over."
      >
        <SeatPool />
      </SettingsSection>

      {notice && (
        <div aria-live="polite">
          <Alert tone={notice.ok ? 'verify' : 'alarm'}>{notice.text}</Alert>
        </div>
      )}

      <p className="border-t border-line-soft pt-4 text-xs text-fg-3">
        Connect only subscriptions you own and follow each provider's terms.
      </p>

      <ProviderKeysSection />

      <SeatRotationPanel />

      <FailoverPanel onNotice={setNotice} />

      <ModelsModule />

      <ReviewerModelPanel />
    </div>
  )
}
