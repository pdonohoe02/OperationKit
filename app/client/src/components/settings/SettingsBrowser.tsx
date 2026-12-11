/**
 * Settings → Browser (admin, obj 902618): the browser that reviewer sessions,
 * design arenas and chat bots use, in its own container (ok-card-browser).
 *
 * Shows whether it is set up and running (GET /api/admin/card-browser: a quick
 * handshake that launches nothing) and the LAST smoke test, a real check that
 * opens a page in it and reads the title. "Check now" runs that test
 * (POST /api/admin/card-browser/check). The server also runs it after each
 * start and every 30 minutes, and install/verify.sh runs it on every install
 * and update.
 */
import { useEffect, useState } from 'react'
import { api, ApiError } from '../../lib/api'
import { Button } from '../ui/Button'
import { Alert } from '../ui/Alert'
import { SectionHeader } from '../ui/SettingsSection'

export interface CardBrowserCheckView {
  ok: boolean
  at: string
  url: string
  final_url: string | null
  title: string | null
  error: string | null
  ms: number
}

export interface CardBrowserStatusView {
  configured: boolean
  endpoints: { review: string | null; chat: string | null }
  running: boolean | null
  running_error: string | null
  last_check: CardBrowserCheckView | null
  pins: { playwright: string; playwright_mcp: string; chromium: string }
  saved_logins?: { at: string; results: Array<{ endpoint: string; result: string; cookies: number | null; detail: string | null }> } | null
  hint: string | null
}

function when(iso: string): string {
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString()
}

export function SettingsBrowser() {
  const [data, setData] = useState<CardBrowserStatusView | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  async function reload() {
    try {
      setData(await api.get<CardBrowserStatusView>('/admin/card-browser'))
      setError('')
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load the browser status')
    }
  }
  useEffect(() => { void reload() }, [])

  async function checkNow() {
    setBusy(true)
    setError('')
    try {
      const r = await api.post<{ status: CardBrowserStatusView }>('/admin/card-browser/check', undefined, { timeoutMs: 70_000 })
      setData(r.status)
    } catch (err) {
      const body = err instanceof ApiError ? (err.body as { status?: CardBrowserStatusView } | null) : null
      if (body?.status) setData(body.status)
      else setError(err instanceof Error ? err.message : 'The check could not run')
    } finally {
      setBusy(false)
    }
  }

  const last = data?.last_check ?? null
  const state = !data ? null : !data.configured ? 'Not set up' : data.running ? 'Running' : 'Not running'

  return (
    <div className="space-y-6">
      {error && <Alert tone="alarm" title={error} />}

      <section className="rounded-lg border border-line bg-surface-1 p-5" aria-labelledby="card-browser-heading">
        <SectionHeader
          headingId="card-browser-heading"
          className="mb-4"
          title="Browser"
          description="A real, sandboxed Chromium that AI reviews, design arenas and chat bots use to open pages and take screenshots. Every install starts it; nothing to set up."
        />
        {data && (
          <dl data-testid="card-browser-status" className="grid max-w-prose grid-cols-[max-content_1fr] gap-x-4 gap-y-1 text-sm">
            <dt className="text-fg-2">Status</dt>
            <dd data-testid="card-browser-state" data-running={data.running ? '1' : '0'} className={data.running ? 'font-medium text-success' : 'font-medium text-danger'}>
              {state}
            </dd>
            <dt className="text-fg-2">Last check</dt>
            <dd data-testid="card-browser-last-check">
              {last ? (
                <>
                  <span className={last.ok ? 'text-success' : 'text-danger'}>{last.ok ? 'Passed' : 'Failed'}</span>
                  {' · '}{when(last.at)}
                  <div className="text-fg-2">
                    {last.ok
                      ? <>Opened {last.url} and read its title “{last.title}” in {Math.round(last.ms / 100) / 10}s</>
                      : <>Could not open {last.url}: {last.error}</>}
                  </div>
                </>
              ) : 'Not checked yet'}
            </dd>
            <dt className="text-fg-2">Version</dt>
            <dd className="text-fg-1">Chromium {data.pins.chromium} · Playwright {data.pins.playwright}</dd>
            <dt className="text-fg-2">Saved logins</dt>
            <dd data-testid="card-browser-saved-logins" className="text-fg-1">{savedLoginsText(data.saved_logins)}</dd>
          </dl>
        )}
        {data?.hint && <Alert className="mt-3" tone="alarm" title={data.hint} />}
        <div className="mt-4 flex items-center gap-3">
          <Button variant="primary" size="sm" onClick={() => void checkNow()} loading={busy} disabled={busy || !data?.configured}>
            Check now
          </Button>
          <span className="text-xs text-fg-3">Opens a page in the browser and reads its title.</span>
        </div>
      </section>

      <section className="rounded-lg border border-line bg-surface-1 p-5" aria-labelledby="card-browser-use-heading">
        <SectionHeader headingId="card-browser-use-heading" className="mb-4" title="Who uses it" />
        <ul className="max-w-prose list-disc space-y-1 pl-5 text-sm leading-relaxed text-fg-1">
          <li>AI reviews and design arenas get the browser tools automatically.</li>
          <li>Each card also gets its own sandboxed browser inside the card&apos;s sandbox.</li>
          <li>The built-in chat bots have the screenshot tool on by default; other bots get it from their tool list (<code>card_browser</code>).</li>
          <li>
            AI reviews open this install&apos;s own site and the sites added under <code>BROWSER_ALLOWED_ORIGINS</code> in the
            server&apos;s client.conf. Chat bots may also open any public page (<code>BROWSER_BOTS_PUBLIC_WEB=&quot;off&quot;</code> turns
            that off). Private addresses and cloud metadata are always refused.
          </li>
          <li>
            Each session starts clean. Saved logins, if the operator adds any, live in the app&apos;s data folder
            (<code>card-browser/review</code> and <code>card-browser/chat</code>), are handed to the browser when it starts, and survive
            restarts and updates.
          </li>
        </ul>
      </section>
    </div>
  )
}

/** One line for the saved logins row: cookie counts per endpoint, never a value. */
export function savedLoginsText(s: CardBrowserStatusView['saved_logins']): string {
  if (!s || !s.results.length) return 'Not handed to the browser yet'
  const parts = s.results.map((r) => {
    const who = r.endpoint === 'chat' ? 'chat bots' : 'AI reviews'
    if (r.result === 'error') return `${who}: browser did not answer`
    if (r.result === 'skipped') return `${who}: not used${r.detail ? ` (${r.detail})` : ''}`
    return `${who}: ${r.cookies ?? 0} cookie${r.cookies === 1 ? '' : 's'}`
  })
  return parts.join(' · ')
}
