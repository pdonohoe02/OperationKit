/**
 * obj 719065 — the two inputs every in-chat secret form shares: a scope picker
 * (Workspace = the card's workspace, Everywhere, Workspace + me) and
 * a masked value field. Labels come from the Settings → Secrets vocabulary so
 * the chat and the settings page say the same thing.
 */
import { useState } from 'react'
import { Eye, EyeOff } from 'lucide-react'
import type { SecretEntryField, SecretRequestScope } from '@operationkit/shared'
import { SECRET_REQUEST_SCOPES } from '@operationkit/shared'
import { SCOPE_HINTS, SCOPE_LABELS } from '../secrets/scope'
import { RadioGroup } from '../ui/RadioGroup'

const SHORT_LABEL: Record<SecretRequestScope, string> = {
  workspace: SCOPE_LABELS.workspace,
  global: SCOPE_LABELS.global,
  workspace_user: 'Workspace + me',
}

export function SecretScopePicker({ id, value, onChange, workspace, disabled }: {
  id: string
  value: SecretRequestScope
  onChange: (v: SecretRequestScope) => void
  workspace: string
  disabled?: boolean
}) {
  return (
    <fieldset className="space-y-1.5" disabled={disabled}>
      <legend id={`${id}-legend`} className="mb-1 text-xs font-medium uppercase tracking-eyebrow text-fg-2">Save to</legend>
      {/* UI SDK radio (obj 900819): arrow keys move and check; the disabled
          fieldset disables the whole group. */}
      <RadioGroup
        variant="segment"
        labelledBy={`${id}-legend`}
        describedBy={`${id}-hint`}
        value={value}
        onChange={onChange}
        className="grid-cols-3"
        options={SECRET_REQUEST_SCOPES.map(s => ({ value: s, label: SHORT_LABEL[s] }))}
      />
      <p id={`${id}-hint`} className="text-xs leading-snug text-fg-2">
        {value === 'workspace' ? (
          <>Only the <span className="font-medium text-fg-1">{workspace}</span> workspace. {SCOPE_HINTS.workspace}</>
        ) : value === 'workspace_user' ? (
          <>Only you, only inside <span className="font-medium text-fg-1">{workspace}</span>.</>
        ) : (
          SCOPE_HINTS.global
        )}
      </p>
    </fieldset>
  )
}

/**
 * obj 902617: masked by default with a show/hide eye so the person can check
 * what they pasted. `sensitive={false}` (a login's URL or username) is plain
 * text. Never autocompleted, never spell-checked.
 */
export function MaskedSecretInput({ id, value, onChange, autoFocus, disabled, sensitive = true, placeholder, label }: {
  id: string
  value: string
  onChange: (v: string) => void
  autoFocus?: boolean
  disabled?: boolean
  sensitive?: boolean
  placeholder?: string
  /** What the eye button names, e.g. "password". */
  label?: string
}) {
  const [shown, setShown] = useState(false)
  const masked = sensitive && !shown
  return (
    <div className="relative">
      <input
        id={id}
        type={masked ? 'password' : 'text'}
        autoComplete="off"
        autoCorrect="off"
        autoCapitalize="off"
        spellCheck={false}
        data-lpignore="true"
        data-1p-ignore="true"
        autoFocus={autoFocus}
        disabled={disabled}
        value={value}
        onChange={e => onChange(e.target.value)}
        placeholder={placeholder ?? 'Paste the value'}
        className={`min-h-[44px] w-full rounded-md border border-line bg-surface-1 px-3 py-2 font-mono text-lg text-fg-0 placeholder:text-fg-3 transition-colors duration-base hover:border-line-strong focus:border-accent focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 disabled:opacity-50 sm:min-h-[36px] sm:text-sm${sensitive ? ' pr-11' : ''}`}
      />
      {sensitive && (
        <button
          type="button"
          onClick={() => setShown(v => !v)}
          disabled={disabled}
          aria-label={`${shown ? 'Hide' : 'Show'} ${label ?? 'value'}`}
          aria-pressed={shown}
          className="absolute inset-y-0 right-0 flex w-11 items-center justify-center rounded-r-md text-fg-2 hover:text-fg-0 focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 disabled:opacity-50"
        >
          {shown ? <EyeOff className="h-4 w-4" aria-hidden /> : <Eye className="h-4 w-4" aria-hidden />}
        </button>
      )}
    </div>
  )
}

/** One line of reassurance under every secret form. */
export function SecretPrivacyNote() {
  return (
    <p className="text-xs leading-snug text-fg-2">
      Goes straight to the encrypted secrets store. It never enters this chat, the transcript, logs or the model — the session is only told the name.
    </p>
  )
}

/**
 * obj 902617: the fields of one request_secret form. A token is one masked
 * field (key ''); a login is a small form, each field masked when sensitive.
 * Values live only in the parent's state until Save.
 */
export function SecretEntryInputs({ idPrefix, fields, values, onChange, disabled, autoFocus }: {
  idPrefix: string
  fields: SecretEntryField[]
  values: Record<string, string>
  onChange: (key: string, value: string) => void
  disabled?: boolean
  autoFocus?: boolean
}) {
  const single = fields.length === 1 && fields[0].key === ''
  return (
    <div className="space-y-2">
      {fields.map((f, i) => {
        const id = `${idPrefix}-${f.key || 'value'}`
        return (
          <div key={f.key || 'value'} className="space-y-1">
            <label htmlFor={id} className={single ? 'sr-only' : 'block text-xs font-medium text-fg-1'}>
              {f.label}{!single && f.optional ? <span className="font-normal text-fg-2"> (optional)</span> : null}
            </label>
            <MaskedSecretInput
              id={id}
              value={values[f.key] ?? ''}
              onChange={v => onChange(f.key, v)}
              disabled={disabled}
              autoFocus={autoFocus && i === 0}
              sensitive={f.sensitive}
              label={f.label.toLowerCase()}
              placeholder={single ? 'Paste the value' : f.sensitive ? '' : f.label}
            />
          </div>
        )
      })}
    </div>
  )
}

/** Every required field has something in it. */
export function secretEntryComplete(fields: SecretEntryField[], values: Record<string, string>): boolean {
  return fields.every(f => f.optional || !!values[f.key]?.trim()) && fields.some(f => !!values[f.key]?.trim())
}
