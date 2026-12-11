/**
 * obj 902617 — a bot's `request_secret` ask, rendered inline under its tool line
 * in the bot chat (web and the iPhone app, which shows this same page).
 *
 * Pending: the bot's label and help text, a masked token field or a small login
 * form (each sensitive field with a show/hide eye), Save and Cancel. Save posts
 * the values straight to POST /api/agent-chat/secret-requests/:id/save, which
 * writes them into the encrypted secrets store; the values live only in this
 * component's state until then and are cleared the moment the server accepts
 * them. Nothing here ever puts a value into the chat, and the server never
 * sends one back.
 *
 * Saved: "Saved NAME ••••abcd to <workspace> secrets", with Replace (the same
 * form again; the store keeps a version history) and Delete. A name that
 * already holds a value says Replace from the start.
 */
import { useCallback, useEffect, useState } from 'react'
import { KeyRound, Lock, ShieldCheck } from 'lucide-react'
import type { ChatSecretRequestView, SecretRequestScope } from '@operationkit/shared'
import { api } from '../../lib/api'
import { errText } from '../../lib/format'
import { SECRET_NAME_PATTERN, toSecretName } from '../../lib/secretDetect'
import { Button } from '../ui'
import { scopeSummary } from '../session-viewer/ChatSecretRequest'
import { SecretEntryInputs, SecretScopePicker, secretEntryComplete } from '../session-viewer/SecretFields'

export function ChatSecretRequestCard({ id }: { id: number }) {
  const [view, setView] = useState<ChatSecretRequestView | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const load = useCallback(async () => {
    try {
      const r = await api.get<{ request: ChatSecretRequestView }>(`/agent-chat/secret-requests/${id}`)
      setView(r.request)
    } catch (err) {
      setLoadError(errText(err))
    }
  }, [id])
  useEffect(() => { void load() }, [load])
  if (loadError) return <p className="text-xs text-fg-2">This secret form could not be loaded ({loadError}).</p>
  if (!view) return null
  return <ChatSecretRequestPanel view={view} onChange={setView} />
}

export function ChatSecretRequestPanel({ view, onChange }: { view: ChatSecretRequestView; onChange: (v: ChatSecretRequestView) => void }) {
  const [replacing, setReplacing] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  async function act(path: string, method: 'post' | 'del') {
    setBusy(true)
    setError(null)
    try {
      const r = method === 'post' ? await api.post<{ request: ChatSecretRequestView }>(path) : await api.del<{ request: ChatSecretRequestView }>(path)
      onChange(r.request)
    } catch (err) {
      setError(errText(err))
    } finally {
      setBusy(false)
    }
  }

  const heading = (
    <div className="flex items-start gap-2">
      <KeyRound className="mt-0.5 h-4 w-4 shrink-0 text-status-human" aria-hidden />
      <div className="min-w-0 space-y-0.5">
        <div className="text-sm font-semibold text-fg-0">{view.label}</div>
        {view.description && <p className="text-sm leading-relaxed text-fg-1">{view.description}</p>}
      </div>
    </div>
  )

  let body
  if (view.status === 'cancelled') {
    body = <p className="text-sm text-fg-2">Closed without saving <span className="font-mono">{view.name}</span>.</p>
  } else if (view.status === 'removed') {
    body = <p className="text-sm text-fg-2"><span className="font-mono">{view.name}</span> was deleted from the secrets store.</p>
  } else if (view.status === 'saved' && !replacing) {
    body = (
      <div className="space-y-2">
        <div role="status" className="flex items-start gap-2 text-sm text-fg-1" data-testid="chat-secret-saved">
          <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-success" aria-hidden />
          <span>
            Saved <span className="font-mono font-semibold text-fg-0">{view.kind === 'login' ? view.name : view.store_names[0] ?? view.name}</span>
            {view.tail ? <span className="ml-1 font-mono text-fg-2">{view.tail}</span> : null}
            {view.kind === 'login' && <span className="text-fg-2"> ({view.store_names.length} fields)</span>}
            {' '}to {savedWhere(view)}. The value is hidden for good; the agent only gets the name.
          </span>
        </div>
        <div className="flex flex-wrap gap-1.5">
          <Button size="sm" variant="secondary" onClick={() => setReplacing(true)} disabled={busy}>Replace</Button>
          <Button size="sm" variant="ghost" onClick={() => void act(`/agent-chat/secret-requests/${view.id}/secret`, 'del')} loading={busy}>Delete</Button>
        </div>
      </div>
    )
  } else {
    body = (
      <SecretEntryForm
        view={view}
        replace={view.status === 'saved' || view.existing.length > 0}
        onSaved={v => { setReplacing(false); onChange(v) }}
        onCancel={view.status === 'saved' ? () => setReplacing(false) : () => void act(`/agent-chat/secret-requests/${view.id}/cancel`, 'post')}
        busyOutside={busy}
      />
    )
  }

  return (
    <section
      aria-label={`Secure form: ${view.label}`}
      className="w-full space-y-2.5 rounded-lg border border-status-human/30 bg-surface-2 px-4 py-3"
      style={{ maxWidth: 'min(100%, 64ch)' }}
      data-testid="chat-secret-request"
    >
      {heading}
      {body}
      {error && <div className="text-xs text-flag-blocked" role="alert">{error}</div>}
    </section>
  )
}

function savedWhere(view: ChatSecretRequestView): string {
  const s = view.saved_scope ?? ''
  if (s === 'global') return scopeSummary('global', view.workspace)
  if (s.startsWith('workspace_user:')) return scopeSummary('workspace_user', view.workspace)
  return scopeSummary('workspace', view.workspace)
}

function SecretEntryForm({ view, replace, onSaved, onCancel, busyOutside }: {
  view: ChatSecretRequestView
  replace: boolean
  onSaved: (v: ChatSecretRequestView) => void
  onCancel: () => void
  busyOutside: boolean
}) {
  const [values, setValues] = useState<Record<string, string>>({})
  const [name, setName] = useState(view.name)
  const [scope, setScope] = useState<SecretRequestScope>('workspace')
  const [showScope, setShowScope] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const renamable = view.origin === 'pasted'
  const nameOk = SECRET_NAME_PATTERN.test(name)
  const canSave = nameOk && secretEntryComplete(view.fields, values) && !saving && !busyOutside
  const idPrefix = `chat-secret-${view.id}`

  async function save() {
    if (!canSave) return
    setSaving(true)
    setError(null)
    try {
      const r = await api.post<{ request: ChatSecretRequestView }>(`/agent-chat/secret-requests/${view.id}/save`, {
        values,
        scope,
        ...(renamable && name !== view.name ? { name } : {}),
      })
      setValues({})
      onSaved(r.request)
    } catch (err) {
      // Server errors never carry a value; show them as-is.
      setError(errText(err))
    } finally {
      setSaving(false)
    }
  }

  return (
    <form className="space-y-2" onSubmit={e => { e.preventDefault(); void save() }} data-testid="chat-secret-form">
      {renamable ? (
        <div className="space-y-1">
          <label htmlFor={`${idPrefix}-name`} className="block text-xs font-medium text-fg-1">Save as</label>
          <input
            id={`${idPrefix}-name`}
            value={name}
            onChange={e => setName(toSecretName(e.target.value))}
            autoComplete="off"
            spellCheck={false}
            aria-invalid={!nameOk}
            disabled={saving}
            className="min-h-[44px] w-full rounded-md border border-line bg-surface-1 px-3 py-2 font-mono text-lg text-fg-0 focus:border-accent focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 sm:min-h-[36px] sm:text-sm"
          />
        </div>
      ) : (
        <p className="text-xs text-fg-2">
          Saves as <span className="font-mono text-fg-1">{view.kind === 'login' ? `${view.name}_…` : view.name}</span>
          {replace && <span className="font-medium text-warning"> · replaces the saved value</span>}
        </p>
      )}
      <SecretEntryInputs
        idPrefix={idPrefix}
        fields={view.fields}
        values={values}
        onChange={(k, v) => setValues(prev => ({ ...prev, [k]: v }))}
        disabled={saving}
      />
      <div className="flex flex-wrap justify-end gap-1.5">
        <Button type="button" size="md" variant="ghost" onClick={onCancel} disabled={saving || busyOutside}>Cancel</Button>
        <Button type="submit" size="md" variant="primary" loading={saving} disabled={!canSave}>{replace ? 'Replace' : 'Save'}</Button>
      </div>
      {showScope ? (
        <SecretScopePicker id={`${idPrefix}-scope`} value={scope} onChange={setScope} workspace={view.workspace} disabled={saving} />
      ) : (
        <div className="flex flex-wrap items-center gap-x-1.5 text-xs text-fg-2">
          <Lock className="h-3 w-3 shrink-0" aria-hidden />
          <span>Saves to <span className="font-medium text-fg-1">{scopeSummary(scope, view.workspace)}</span>. Encrypted, write-only; never shown in chat or to the agent.</span>
          <button type="button" onClick={() => setShowScope(true)} disabled={saving} className="font-medium text-accent hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/40">
            Change
          </button>
        </div>
      )}
      {error && <div className="text-xs text-flag-blocked" role="alert">{error}</div>}
    </form>
  )
}
