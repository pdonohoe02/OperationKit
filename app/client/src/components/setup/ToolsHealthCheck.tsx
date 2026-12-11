/**
 * Setup → Tools health check (obj 902599). For each built-in chat bot: is web
 * page reading on, web search (and does it have a search key), the setup and
 * branding tools, and which connectors it lists. Anything off that needs no key
 * gets a one-click **Turn on**; web search without a key names the keys to add
 * in Settings → Secrets (names only). Data: GET /api/admin/setup-status `tools`.
 */
import { useState } from 'react'
import { CheckCircle2, CircleAlert } from 'lucide-react'
import { Link } from 'react-router-dom'
import { Button, cn } from '../ui'
import type { BotToolsHealth, SetupStatus, ToolsHealth } from '../../lib/email'

const SECRETS_PATH = '/settings/secrets'

function Item({ on, label, hint }: { on: boolean; label: string; hint?: string }) {
  const Icon = on ? CheckCircle2 : CircleAlert
  return (
    <li className="flex items-center gap-1.5 text-sm" data-on={on ? '1' : '0'}>
      <Icon aria-hidden="true" className={cn('h-4 w-4 shrink-0', on ? 'text-success' : 'text-warning')} />
      <span className={on ? 'text-fg-1' : 'text-fg-0'}>{label}</span>
      <span className="sr-only">{on ? '(on)' : '(off)'}</span>
      {hint && <span className="text-xs text-fg-3">{hint}</span>}
    </li>
  )
}

function BotRow({ bot, search, onTurnOn }: { bot: BotToolsHealth; search: ToolsHealth['web_search']; onTurnOn: (slug: string) => Promise<void> }) {
  const [busy, setBusy] = useState(false)
  const searchHint = !bot.web_search ? undefined : search.available ? `using ${search.backends.join(', ')}` : 'needs a search key (below)'
  return (
    <div className="rounded-md border border-line p-3" data-testid={`tools-bot-${bot.slug}`}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-sm font-medium text-fg-0">{bot.name}</span>
        {bot.missing.length > 0 && (
          <Button
            size="sm"
            loading={busy}
            onClick={async () => {
              setBusy(true)
              try { await onTurnOn(bot.slug) } finally { setBusy(false) }
            }}
          >
            Turn on
          </Button>
        )}
      </div>
      <ul className="mt-2 grid gap-1 sm:grid-cols-2">
        <Item on={bot.web_fetch} label="Read web pages" />
        <Item on={bot.web_search && search.available} label="Web search" hint={searchHint} />
        <Item on={bot.card_browser} label="Browser (screenshots)" />
        {bot.setup !== null && <Item on={bot.setup} label="Setup and branding tools (admins)" />}
        <Item on={bot.connectors.length > 0} label="Connectors" hint={bot.connectors.length ? bot.connectors.join(', ') : 'none (optional)'} />
      </ul>
      {bot.overridden && bot.missing.length > 0 && (
        <p className="mt-2 text-xs text-fg-3">This bot&apos;s tools were set on its settings page; Turn on adds only the missing ones and keeps the rest.</p>
      )}
    </div>
  )
}

export function ToolsHealthCheck({ tools, onChange, enable }: {
  tools: ToolsHealth
  onChange: (s: SetupStatus) => void
  enable: (slug: string) => Promise<SetupStatus>
}) {
  const [error, setError] = useState<string | null>(null)
  const turnOn = async (slug: string) => {
    setError(null)
    try {
      onChange(await enable(slug))
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not turn the tools on')
    }
  }
  return (
    <div className="space-y-2" data-testid="tools-health">
      {tools.bots.length === 0 && <p className="text-xs text-fg-3">No built-in bots on this install.</p>}
      {tools.bots.map(b => <BotRow key={b.slug} bot={b} search={tools.web_search} onTurnOn={turnOn} />)}
      {!tools.web_search.available && (
        <p className="text-xs text-fg-2" data-testid="web-search-keys">
          Web search needs one search key. Add any one of these in{' '}
          <Link to={SECRETS_PATH} className="text-accent underline">Settings → Secrets</Link>:{' '}
          {tools.web_search.keys.map((k, i) => (
            <span key={k}>
              <code className="font-mono">{k}</code>{i < tools.web_search.keys.length - 1 ? ', ' : ''}
            </span>
          ))}
          . Reading web pages works without one.
        </p>
      )}
      {error && <p role="alert" className="text-sm text-danger">{error}</p>}
    </div>
  )
}
