/**
 * obj 902617 — the bot chat's "this looks like a key" guard. Runs in the
 * browser BEFORE a message is sent: a pasted token (sk-, ghp_, xox…, AKIA, a
 * long random string) gets a one-line offer to save it securely instead. Save
 * posts the value to POST /api/agent-chat/agents/:slug/secret-requests (the
 * encrypted store) and swaps it in the draft for `[REDACTED:NAME]`, so the
 * value is never sent as a message. The server redacts anything that slips
 * through anyway (redactChatPaste in the messages route).
 */
import { useMemo, useState } from 'react'
import { KeyRound } from 'lucide-react'
import { api } from '../../lib/api'
import { errText } from '../../lib/format'
import { detectSecrets, redactValue, SECRET_NAME_PATTERN, toSecretName } from '../../lib/secretDetect'
import { Button } from '../ui'

export function PasteSecretGuard({ slug, threadId, text, onChangeText }: {
  slug: string
  threadId: number | null
  text: string
  onChangeText: (next: string) => void
}) {
  const [dismissed, setDismissed] = useState<Set<string>>(new Set())
  const [open, setOpen] = useState(false)
  const [name, setName] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [savedNote, setSavedNote] = useState<string | null>(null)
  const candidate = useMemo(() => detectSecrets(text).find(c => !dismissed.has(c.value)) ?? null, [text, dismissed])

  if (!candidate) {
    return savedNote ? (
      <div role="status" className="mb-2 rounded-md bg-success/10 px-3 py-1.5 text-xs text-success">{savedNote}</div>
    ) : null
  }

  const startSave = () => {
    setName(candidate.suggestedName || 'PASTED_SECRET')
    setError(null)
    setOpen(true)
  }

  async function save() {
    if (!candidate || !SECRET_NAME_PATTERN.test(name)) return
    setSaving(true)
    setError(null)
    try {
      await api.post(`/agent-chat/agents/${encodeURIComponent(slug)}/secret-requests`, { name, value: candidate.value, ...(threadId ? { thread_id: threadId } : {}) })
      onChangeText(redactValue(text, candidate.value, name))
      setSavedNote(`Saved ${name} securely. Your message keeps [REDACTED:${name}] in its place.`)
      setOpen(false)
    } catch (err) {
      setError(errText(err))
    } finally {
      setSaving(false)
    }
  }

  return (
    <div role="alert" className="cc-pop-in mb-2 space-y-2 rounded-md border border-status-human/30 bg-status-human/5 px-3 py-2" data-testid="paste-secret-guard">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex items-start gap-2 text-sm text-fg-1">
          <KeyRound className="mt-0.5 h-3.5 w-3.5 shrink-0 text-status-human" aria-hidden />
          <span>This looks like a key. Save it securely instead of sending it? The agent will only get its name.</span>
        </div>
        {!open && (
          <div className="flex shrink-0 gap-1.5">
            <Button size="sm" variant="ghost" className="min-h-[44px] sm:min-h-0" onClick={() => setDismissed(d => new Set(d).add(candidate.value))}>Not a key</Button>
            <Button size="sm" variant="primary" className="min-h-[44px] sm:min-h-0" onClick={startSave}>Save securely</Button>
          </div>
        )}
      </div>
      {open && (
        <form className="flex flex-col gap-1.5 sm:flex-row sm:items-center" onSubmit={e => { e.preventDefault(); void save() }}>
          <label htmlFor={`paste-secret-${slug}`} className="text-xs font-medium text-fg-1">Save as</label>
          <input
            id={`paste-secret-${slug}`}
            value={name}
            onChange={e => setName(toSecretName(e.target.value))}
            autoComplete="off"
            spellCheck={false}
            aria-invalid={!SECRET_NAME_PATTERN.test(name)}
            disabled={saving}
            className="min-h-[44px] flex-1 rounded-md border border-line bg-surface-1 px-3 py-1.5 font-mono text-lg text-fg-0 focus:border-accent focus:outline-none sm:min-h-[32px] sm:text-sm"
          />
          <div className="flex gap-1.5">
            <Button type="button" size="sm" variant="ghost" onClick={() => setOpen(false)} disabled={saving}>Cancel</Button>
            <Button type="submit" size="sm" variant="primary" loading={saving} disabled={!SECRET_NAME_PATTERN.test(name)}>Save</Button>
          </div>
        </form>
      )}
      {error && <div className="text-xs text-flag-blocked">{error}</div>}
    </div>
  )
}
