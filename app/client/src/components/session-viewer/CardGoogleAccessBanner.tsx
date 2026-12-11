/**
 * The card's ONE Google prompt (obj 902591): "Connect Google" when the card
 * owner has no usable connection, "Add Google permission" when the grant lacks
 * a scope a tool needs (e.g. Forms), or a pointer to Settings when the owner's
 * own "Who can use it" rule keeps Google off this card.
 *
 * The server records it when the session's Google tool is refused and clears it
 * once the owner's grant covers it (GET /api/objectives/:id/google-access), so
 * the worker never has to ask in chat again. The button runs the existing
 * consent flow, which always acts for the person who clicks; only the card
 * owner sees it.
 */
import { useCallback, useEffect, useState } from 'react'
import { api } from '../../lib/api'
import { Alert, Button } from '../ui'

export interface CardGoogleAccessPrompt {
  kind: 'connect' | 'add_permission' | 'access'
  reason: string
  text: string
  missing: string[]
  tool: string | null
  viewer_is_owner: boolean
  owner_name: string | null
  account: string | null
}

export const GOOGLE_CONNECTOR_SETTINGS = '/settings/connectors'

export function buttonLabel(p: CardGoogleAccessPrompt): string | null {
  if (!p.viewer_is_owner) return null
  if (p.kind === 'connect') return 'Connect Google'
  if (p.kind === 'add_permission') return 'Add Google permission'
  return 'Open Google settings'
}

export function CardGoogleAccessBanner({ objectiveId, refreshKey }: { objectiveId: number; refreshKey?: unknown }) {
  const [prompt, setPrompt] = useState<CardGoogleAccessPrompt | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const load = useCallback(async () => {
    try {
      const res = await api.get<{ prompt: CardGoogleAccessPrompt | null }>(`/objectives/${objectiveId}/google-access`)
      setPrompt(res?.prompt ?? null)
    } catch {
      setPrompt(null)
    }
  }, [objectiveId])

  useEffect(() => {
    void load()
  }, [load, refreshKey])

  if (!prompt) return null
  const label = buttonLabel(prompt)

  async function act() {
    if (!prompt) return
    if (prompt.kind === 'access') {
      window.location.assign(GOOGLE_CONNECTOR_SETTINGS)
      return
    }
    setBusy(true)
    setError(null)
    try {
      const res = await api.post<{ redirect_url?: string }>('/connectors/google-workspace/connect', { fields: {} })
      if (res && typeof res.redirect_url === 'string') window.location.assign(res.redirect_url)
      else setError('Google sign-in did not start. Try Settings → Connectors → Google Workspace.')
    } catch (err) {
      setError((err as Error).message || 'Google sign-in did not start.')
    } finally {
      setBusy(false)
    }
  }

  const title = prompt.kind === 'add_permission' ? 'Google permission needed' : prompt.kind === 'connect' ? 'Google is not connected' : 'Google is off for this card'
  return (
    <div className="mx-4 my-2" data-testid="card-google-access">
      <Alert
        tone="amber"
        title={title}
        action={label ? (
          <Button variant="primary" size="sm" loading={busy} onClick={() => void act()}>
            {label}
          </Button>
        ) : undefined}
      >
        <span>{prompt.text}</span>
        {!label && prompt.owner_name && (
          <span> Only {prompt.owner_name} can do this; ask them to open this card.</span>
        )}
        {error && <span className="block text-signal-alarm">{error}</span>}
      </Alert>
    </div>
  )
}
