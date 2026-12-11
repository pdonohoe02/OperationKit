/**
 * Settings → Notifications (admin, obj 902604, client issue #7): phone alerts.
 *
 * Telegram alerts used to read their login from one file on the original
 * operator's machine, so other installs got none. The server now looks in the
 * install's own config (GET /api/admin/notifications): this screen shows whether
 * it found a login and WHERE, by name only (never a value or a path), how to set
 * one up, and a "Send test alert" button. It also explains the needs_agent
 * webhook, the generic option for any other phone or chat tool.
 */
import { useEffect, useState } from 'react'
import { api, ApiError } from '../../lib/api'
import { Button } from '../ui/Button'
import { Alert } from '../ui/Alert'
import { SectionHeader } from '../ui/SettingsSection'

export interface TelegramStatusView {
  configured: boolean
  source: 'env' | 'secrets' | 'env_file' | 'legacy_file' | null
  source_label: string | null
  chat_id_name: string | null
  env_file_set: boolean
  problems: string[]
}

export interface NotificationsResponse {
  telegram: TelegramStatusView
  needs_agent_webhook: { enabled_count: number }
}

export function SettingsNotifications() {
  const [data, setData] = useState<NotificationsResponse | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null)

  async function reload() {
    try {
      setData(await api.get<NotificationsResponse>('/admin/notifications'))
      setError('')
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load notification settings')
    }
  }
  useEffect(() => { void reload() }, [])

  async function sendTest() {
    setBusy(true)
    setResult(null)
    try {
      await api.post('/admin/notifications/telegram/test')
      setResult({ ok: true, text: 'Test alert sent. Check Telegram on your phone.' })
    } catch (err) {
      const body = err instanceof ApiError ? (err.body as { error?: string } | null) : null
      setResult({ ok: false, text: body?.error || (err instanceof Error ? err.message : 'The test alert failed') })
    } finally {
      setBusy(false)
      void reload()
    }
  }

  const tg = data?.telegram

  return (
    <div className="space-y-6">
      {error && <Alert tone="alarm" title={error} />}

      <section className="rounded-lg border border-line bg-surface-1 p-5" aria-labelledby="telegram-alerts-heading">
        <SectionHeader
          headingId="telegram-alerts-heading"
          className="mb-4"
          title="Telegram phone alerts"
          description="A message on your phone when a card needs a person: a review that ran out of tries, a paused card, a spend limit."
        />
        {tg && (
          <div data-testid="telegram-status" className="mb-4 text-sm text-fg-1">
            {tg.configured ? (
              <p>
                <strong>Set up.</strong> Login from: {tg.source_label}
                {tg.chat_id_name ? <> · chat id from {tg.chat_id_name}</> : null}
              </p>
            ) : (
              <>
                <p><strong>Not set up.</strong></p>
                <ul className="mt-1 list-disc pl-5 text-fg-2">
                  {tg.problems.map(p => <li key={p}>{p}</li>)}
                </ul>
              </>
            )}
          </div>
        )}
        <ol className="max-w-prose list-decimal space-y-1 pl-5 text-sm leading-relaxed text-fg-1">
          <li>In Telegram, talk to <strong>@BotFather</strong>, send <code>/newbot</code> and copy the bot token it gives you.</li>
          <li>Send your new bot any message, then get your chat id (for example from <strong>@userinfobot</strong>).</li>
          <li>
            Add two secrets in <strong>Settings → Secrets</strong> (Shared, all workspaces): <code>TELEGRAM_BOT_TOKEN</code> and{' '}
            <code>TELEGRAM_USER_ID</code> (or <code>TELEGRAM_CHAT_ID</code> for a group).
          </li>
          <li>Press <strong>Send test alert</strong> below.</li>
        </ol>
        <p className="mt-3 max-w-prose text-sm text-fg-2">
          The server also reads the same two names from its environment, or from a <code>KEY=value</code> file named by{' '}
          <code>OK_TELEGRAM_ENV_FILE</code>.
        </p>
        <div className="mt-4 flex items-center gap-3">
          <Button variant="primary" size="sm" onClick={() => void sendTest()} loading={busy} disabled={busy || !tg?.configured}>
            Send test alert
          </Button>
        </div>
        {result && <Alert className="mt-3" tone={result.ok ? 'verify' : 'alarm'} title={result.text} />}
      </section>

      <section className="rounded-lg border border-line bg-surface-1 p-5" aria-labelledby="needs-agent-webhook-heading">
        <SectionHeader
          headingId="needs-agent-webhook-heading"
          className="mb-4"
          title="Any other app: the needs_agent webhook"
          description="For Slack, Discord, a phone push service, or your own bot."
        />
        <p className="max-w-prose text-sm leading-relaxed text-fg-1">
          Make an agent key in <strong>Settings → API &amp; MCP</strong>, give it a webhook URL and tick the{' '}
          <code>needs_agent</code> event. The server then POSTs a small signed JSON event once each time a card needs someone
          (blocked, failed review, waiting on a decision or a secret). Point it at an automation tool (Zapier, n8n, Make) to
          forward it to any phone app.
        </p>
        {data && (
          <p data-testid="webhook-count" className="mt-3 text-sm text-fg-2">
            {data.needs_agent_webhook.enabled_count === 0
              ? 'No needs_agent webhook is set up yet.'
              : `${data.needs_agent_webhook.enabled_count} needs_agent webhook${data.needs_agent_webhook.enabled_count === 1 ? '' : 's'} set up.`}
          </p>
        )}
      </section>
    </div>
  )
}
