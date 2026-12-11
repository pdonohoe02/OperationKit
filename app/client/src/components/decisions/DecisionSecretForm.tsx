/**
 * Inline masked secret entry form + retrieval instructions on a decision (obj 902688).
 *
 * Renders ONLY when `decision.secret_needs` is non-empty (ordinary decisions
 * render nothing at all). Submits straight to POST /api/decisions/:id/secret,
 * which writes into the EXISTING encrypted secrets store (Settings → Secrets):
 * AES-256-GCM at rest, write-only, never shown again, never logged, never put
 * in any card or chat transcript. Values live only in local input state until
 * submit and are cleared immediately once the server accepts them.
 */
import { useEffect, useState } from 'react'
import { KeyRound, Lock, ShieldCheck } from 'lucide-react'
import type { DecisionSecretNeedView, DecisionView, SecretRequestScope } from '@operationkit/shared'
import { api } from '../../lib/api'
import { errText } from '../../lib/format'
import { Badge, Button, cn } from '../ui'
import { scopeSummary } from '../session-viewer/ChatSecretRequest'
import { MaskedSecretInput, SecretEntryInputs, SecretScopePicker, secretEntryComplete } from '../session-viewer/SecretFields'
import { LinkedText } from './DecisionLinks'

interface SaveSecretResponse {
  decision: DecisionView
  name: string
  saved: string[]
  scope: string
  tail: string | null
}

interface LocalSaved {
  need: DecisionSecretNeedView
  savedNames: string[]
  scope: string
  tail: string | null
}

function savedWhere(savedScope: string | null | undefined, workspace: string): string {
  const s = savedScope ?? ''
  if (s === 'global') return scopeSummary('global', workspace)
  if (s.startsWith('workspace_user:')) return scopeSummary('workspace_user', workspace)
  return scopeSummary('workspace', workspace)
}

function DecisionSecretRow({
  decisionId,
  workspace,
  need,
  localSaved,
  compact,
  onSaved,
}: {
  decisionId: number
  workspace: string
  need: DecisionSecretNeedView
  localSaved?: LocalSaved
  compact?: boolean
  onSaved: (res: SaveSecretResponse, need: DecisionSecretNeedView) => void
}) {
  const [value, setValue] = useState('')
  const [values, setValues] = useState<Record<string, string>>({})
  const [scope, setScope] = useState<SecretRequestScope>(need.scope ?? 'workspace')
  const [showScope, setShowScope] = useState(false)
  const [replacing, setReplacing] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const login = need.kind === 'login' && need.fields.length > 0
  const isSaved = (!!need.saved || !!localSaved) && !replacing
  const isReplace = replacing || !!need.saved || !!localSaved || need.existing.length > 0
  const canSave = (login ? secretEntryComplete(need.fields, values) : !!value.trim()) && !saving
  const idPrefix = `decision-secret-${decisionId}-${need.name}`
  const displayTail = localSaved?.tail ?? need.tail ?? null
  const displayScope = localSaved?.scope ?? need.saved_scope ?? null
  const displayNames = localSaved?.savedNames ?? need.store_names

  async function submit() {
    if (!canSave) return
    setSaving(true)
    setError(null)
    try {
      const payload = login
        ? { name: need.name, values, scope }
        : { name: need.name, value, scope }
      const r = await api.post<SaveSecretResponse>(`/decisions/${decisionId}/secret`, payload)
      // Drop plaintext immediately on acceptance — never keep it in state.
      setValue('')
      setValues({})
      setReplacing(false)
      onSaved(r, need)
    } catch (err) {
      setError(errText(err))
    } finally {
      setSaving(false)
    }
  }

  return (
    <div
      data-testid="decision-secret-card"
      data-secret-name={need.name}
      data-saved={isSaved ? '1' : '0'}
      className={cn(
        'rounded-lg border border-status-human/30 bg-surface-2',
        compact ? 'space-y-2 px-3 py-2.5' : 'space-y-2.5 px-3.5 py-3',
      )}
    >
      <div className="flex flex-wrap items-start gap-2">
        {isSaved ? (
          <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-success" aria-hidden="true" />
        ) : (
          <KeyRound className="mt-0.5 h-4 w-4 shrink-0 text-status-human" aria-hidden="true" />
        )}
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-sm font-semibold text-fg-0">
              {need.label && need.label !== need.name ? need.label : need.name}
            </span>
            <code
              data-testid="decision-secret-name"
              className="rounded border border-line bg-surface-1 px-1.5 py-0.5 font-mono text-xs text-fg-1"
            >
              {need.name}
            </code>
            <Badge tone={isSaved ? 'verify' : 'accent'}>
              {isSaved ? 'Saved' : 'Required secret'}
            </Badge>
          </div>
          {need.instructions && (
            <p
              data-testid="decision-secret-instructions"
              className="whitespace-pre-wrap break-words text-sm leading-relaxed text-fg-1"
            >
              <LinkedText text={need.instructions} />
            </p>
          )}
        </div>
      </div>

      {isSaved ? (
        <div className="space-y-2">
          <p role="status" data-testid="decision-secret-saved" className="text-sm text-fg-1">
            Saved <span className="font-mono font-semibold text-fg-0">{need.kind === 'login' ? need.name : displayNames[0] ?? need.name}</span>
            {displayTail ? <span className="ml-1 font-mono text-fg-2">{displayTail}</span> : null}
            {need.kind === 'login' ? <span className="text-fg-2"> ({displayNames.length} fields)</span> : null}
            {' '}to {savedWhere(displayScope, workspace)}. Encrypted and hidden for good — never shown again.
          </p>
          <div>
            <Button type="button" size="sm" variant="secondary" onClick={() => setReplacing(true)}>
              Replace
            </Button>
          </div>
        </div>
      ) : (
        <form
          data-testid="decision-secret-form"
          className="space-y-2"
          onSubmit={e => {
            e.preventDefault()
            void submit()
          }}
        >
          {need.existing.length > 0 && !replacing && (
            <p className="text-xs text-warning">
              <span className="font-mono">{need.name}</span> already has a saved value — saving here replaces it (previous versions stay in Settings → Secrets).
            </p>
          )}
          {login ? (
            <SecretEntryInputs
              idPrefix={idPrefix}
              fields={need.fields}
              values={values}
              onChange={(k, v) => setValues(prev => ({ ...prev, [k]: v }))}
              disabled={saving}
            />
          ) : (
            <div className="flex flex-col gap-2 sm:flex-row">
              <div className="min-w-0 flex-1">
                <label htmlFor={`${idPrefix}-value`} className="sr-only">
                  Secret value for {need.name}
                </label>
                <MaskedSecretInput
                  id={`${idPrefix}-value`}
                  value={value}
                  onChange={setValue}
                  disabled={saving}
                  label={need.name}
                  placeholder={`Paste ${need.name}`}
                />
              </div>
              <div className="flex shrink-0 gap-1.5">
                {replacing && (
                  <Button type="button" size="md" variant="ghost" onClick={() => { setReplacing(false); setValue(''); setValues({}); setError(null) }} disabled={saving}>
                    Cancel
                  </Button>
                )}
                <Button type="submit" size="md" variant="primary" loading={saving} disabled={!canSave}>
                  {isReplace ? 'Replace' : 'Save secret'}
                </Button>
              </div>
            </div>
          )}
          {login && (
            <div className="flex flex-wrap justify-end gap-1.5">
              {replacing && (
                <Button type="button" size="md" variant="ghost" onClick={() => { setReplacing(false); setValues({}); setError(null) }} disabled={saving}>
                  Cancel
                </Button>
              )}
              <Button type="submit" size="md" variant="primary" loading={saving} disabled={!canSave}>
                {isReplace ? 'Replace' : 'Save secret'}
              </Button>
            </div>
          )}
          {showScope ? (
            <SecretScopePicker
              id={`${idPrefix}-scope`}
              value={scope}
              onChange={setScope}
              workspace={workspace}
              disabled={saving}
            />
          ) : (
            <div className="flex items-start gap-1.5 text-xs text-fg-2">
              <Lock className="mt-0.5 h-3 w-3 shrink-0" aria-hidden="true" />
              <span>
                Saves to <span className="font-medium text-fg-1">{scopeSummary(scope, workspace)}</span>. Encrypted, write-only — never shown again, never logged or put in chat.{' '}
                <button
                  type="button"
                  onClick={() => setShowScope(true)}
                  disabled={saving}
                  className="font-medium text-accent hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
                >
                  Change
                </button>
              </span>
            </div>
          )}
          {error && (
            <p role="alert" className="text-xs text-danger">
              {error}
            </p>
          )}
        </form>
      )}
    </div>
  )
}

/**
 * Renders inline masked secret forms for every required secret on `decision`.
 * Returns null when the decision requires no secret (ordinary decisions are
 * completely unchanged).
 */
export function DecisionSecretSection({
  decision,
  onDecisionChange,
  compact = false,
  className,
}: {
  decision: DecisionView
  onDecisionChange?: (d: DecisionView) => void
  compact?: boolean
  className?: string
}) {
  // Keep recently-saved card-sourced secrets visible as a green confirmation
  // after `objectives.needs_secret` clears them on the server.
  const [savedHere, setSavedHere] = useState<Record<string, LocalSaved>>({})

  useEffect(() => {
    setSavedHere({})
  }, [decision.id])

  const serverNeeds = decision.secret_needs ?? []
  const byName = new Map<string, DecisionSecretNeedView>()
  for (const n of serverNeeds) byName.set(n.name, n)
  for (const [name, s] of Object.entries(savedHere)) {
    if (!byName.has(name)) {
      byName.set(name, { ...s.need, saved: true, tail: s.tail, saved_scope: s.scope })
    }
  }
  const list = [...byName.values()]
  if (list.length === 0) return null

  return (
    <section
      data-testid="decision-secret-section"
      aria-label="Required secret"
      className={cn('flex flex-col gap-2', className)}
    >
      {list.map(need => (
        <DecisionSecretRow
          key={need.name}
          decisionId={decision.id}
          workspace={decision.workspace}
          need={need}
          localSaved={savedHere[need.name]}
          compact={compact}
          onSaved={(res, orig) => {
            setSavedHere(prev => ({
              ...prev,
              [need.name]: { need: orig, savedNames: res.saved, scope: res.scope, tail: res.tail },
            }))
            if (res.decision) onDecisionChange?.(res.decision)
          }}
        />
      ))}
    </section>
  )
}
