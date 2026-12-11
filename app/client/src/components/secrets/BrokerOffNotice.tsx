/**
 * Amber notice shown while the secrets broker (`settings.session_secret_access`)
 * is off (obj 902603). Bot access can be set per secret either way, but card
 * workers reach it only with their session token, and the broker refuses every
 * token while the switch is off (401 `broker_disabled`). Without this notice an
 * admin saved Bot access, the card got a bare 401, and nobody knew why.
 *
 * `onTurnOn` is the admin toggle; without it the notice links to the section
 * that holds the switch.
 */
import { useState } from 'react'
import { Alert, Button } from '../ui'
import { AGENT_ENV_ACCESS_ANCHOR, SECRETS_BROKER_ON_BUTTON } from '@operationkit/shared'

export const BROKER_OFF_TITLE = "Cards can't use bot access until the secrets broker is on"

export function BrokerOffNotice({ onTurnOn, className }: { onTurnOn?: () => Promise<void>; className?: string }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  async function turnOn() {
    if (!onTurnOn) return
    setBusy(true)
    setError('')
    try {
      await onTurnOn()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not turn the secrets broker on')
    } finally {
      setBusy(false)
    }
  }

  return (
    <Alert
      tone="amber"
      title={BROKER_OFF_TITLE}
      className={className}
      data-testid="broker-off-notice"
      action={onTurnOn ? (
        <Button type="button" size="sm" variant="secondary" loading={busy} onClick={() => void turnOn()} data-testid="broker-turn-on">
          {SECRETS_BROKER_ON_BUTTON}
        </Button>
      ) : undefined}
    >
      Cards use bot access through the secrets broker, which is off on this install
      (<span className="font-mono">session_secret_access</span>), so their requests are refused.
      {!onTurnOn && <> Turn it on under <a className="underline" href={`/settings/secrets?view=shared#${AGENT_ENV_ACCESS_ANCHOR}`}>Agent env access</a>.</>}
      {error && <span className="mt-1 block text-danger">{error}</span>}
    </Alert>
  )
}
