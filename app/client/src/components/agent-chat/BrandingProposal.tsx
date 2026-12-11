/**
 * obj 902599: a branding preview the setup bot made from a website
 * (branding_from_website), rendered under its tool line in the bot chat: the
 * proposed name, colour swatches (pick another one), logo thumbnails, anything
 * not usable, env-locked fields, and an **Apply** button. Apply is the admin's
 * confirmation: POST /api/branding/proposals/:id/apply (admin, signed in in the
 * browser). Nothing changes before that click (or the admin's "yes" in chat).
 */
import { useCallback, useEffect, useState } from 'react'
import { Palette } from 'lucide-react'
import { api } from '../../lib/api'
import { errText } from '../../lib/format'
import { Badge, Button, cn } from '../ui'
import { invalidateBranding } from '../../hooks/useBranding'

export interface BrandingProposalLogo {
  slot: string
  ext: string
  bytes: number
  source: string
  source_url: string
  url: string
}

export interface BrandingProposalView {
  id: string
  url: string
  final_url: string
  status: 'pending' | 'applied'
  applied_at?: string
  applied?: { name: string | null; accent: string | null; logos: string[]; skipped_env_locked: string[]; skipped: string[] }
  name: string | null
  name_source: string | null
  accent: string | null
  colors: Array<{ hex: string; source: string }>
  logos: BrandingProposalLogo[]
  notes: string[]
  env_locked: string[]
  current: { name: string; accent: string; logos_set: string[] }
}

const SLOT_LABEL: Record<string, string> = {
  wordmark: 'Logo',
  icon: 'App icon',
  favicon: 'Favicon',
  'wordmark-dark': 'Logo (dark)',
  'icon-dark': 'App icon (dark)',
  stacked: 'Stacked logo',
  'stacked-dark': 'Stacked logo (dark)',
}

function host(url: string): string {
  try { return new URL(url).hostname } catch { return url }
}

export function BrandingProposalPanel({ view, onApplied }: { view: BrandingProposalView; onApplied: (v: BrandingProposalView) => void }) {
  const [accent, setAccent] = useState<string | null>(view.accent)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const applied = view.status === 'applied'
  const nameLocked = view.env_locked.includes('name')
  const accentLocked = view.env_locked.includes('accent')

  async function apply() {
    setBusy(true)
    setError(null)
    try {
      const r = await api.post<{ proposal: BrandingProposalView }>(`/branding/proposals/${view.id}/apply`, { accent: accent ?? '' })
      onApplied(r.proposal)
      void invalidateBranding()
    } catch (e) {
      setError(errText(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="max-w-xl space-y-3 rounded-lg border border-line bg-surface-1 p-3" data-testid="branding-proposal">
      <div className="flex items-center gap-2">
        <Palette aria-hidden="true" className="h-4 w-4 text-fg-2" />
        <span className="text-sm font-medium text-fg-0">Branding preview from {host(view.final_url)}</span>
        {applied ? <Badge tone="verify">Applied</Badge> : <Badge tone="neutral">Not saved yet</Badge>}
      </div>

      <dl className="grid grid-cols-[6rem_1fr] gap-x-3 gap-y-2 text-sm">
        <dt className="text-fg-3">Name</dt>
        <dd className="text-fg-0">
          {view.name ?? <span className="text-fg-3">none found (keeps {view.current.name})</span>}
          {nameLocked && <span className="ml-2 text-xs text-warning">set by the server (env-locked)</span>}
        </dd>

        <dt className="text-fg-3">Accent</dt>
        <dd>
          {view.colors.length === 0 ? (
            <span className="text-fg-3">no brand colour found (keeps {view.current.accent})</span>
          ) : (
            <div className="flex flex-wrap items-center gap-1.5" role="radiogroup" aria-label="Accent colour">
              {view.colors.map(c => (
                <button
                  key={c.hex}
                  type="button"
                  role="radio"
                  aria-checked={accent === c.hex}
                  aria-label={`${c.hex} (${c.source})`}
                  title={`${c.hex}: ${c.source}`}
                  disabled={applied || busy || accentLocked}
                  onClick={() => setAccent(c.hex)}
                  className={cn('h-7 w-7 rounded-md border border-line', accent === c.hex && 'ring-2 ring-accent ring-offset-1 ring-offset-surface-1')}
                  style={{ backgroundColor: c.hex }}
                />
              ))}
              {accent && <span className="font-mono text-xs text-fg-2">{accent}</span>}
              {accentLocked && <span className="text-xs text-warning">set by the server (env-locked)</span>}
            </div>
          )}
        </dd>

        <dt className="text-fg-3">Logos</dt>
        <dd>
          {view.logos.length === 0 ? (
            <span className="text-fg-3">none found</span>
          ) : (
            <div className="flex flex-wrap gap-3">
              {view.logos.map(l => (
                <figure key={l.slot} className="flex flex-col items-center gap-1">
                  <img src={l.url} alt={`${SLOT_LABEL[l.slot] ?? l.slot} from ${host(l.source_url)}`} className="h-10 max-w-[8rem] rounded border border-line bg-surface-0 object-contain p-1" />
                  <figcaption className="text-xs text-fg-3">{SLOT_LABEL[l.slot] ?? l.slot} · {l.ext.toUpperCase()}</figcaption>
                </figure>
              ))}
            </div>
          )}
        </dd>
      </dl>

      {view.notes.length > 0 && (
        <ul className="list-disc space-y-0.5 pl-5 text-xs text-fg-3">
          {view.notes.map(n => <li key={n}>{n}</li>)}
        </ul>
      )}

      {applied ? (
        <p className="text-sm text-fg-2">
          Applied{view.applied?.skipped_env_locked.length ? `; left alone (set by the server): ${view.applied.skipped_env_locked.join(', ')}` : ''}. Reload to see it everywhere.
        </p>
      ) : (
        <div className="flex flex-wrap items-center gap-2">
          <Button size="sm" loading={busy} onClick={() => void apply()}>Apply branding</Button>
          <span className="text-xs text-fg-3">Or tell the bot what to change first.</span>
        </div>
      )}
      {error && <p role="alert" className="text-sm text-danger">{error}</p>}
    </div>
  )
}

/** A preview rendered inside the bot chat: loads it by id. */
export function ChatBrandingProposal({ id }: { id: string }) {
  const [view, setView] = useState<BrandingProposalView | null>(null)
  const [error, setError] = useState<string | null>(null)
  const load = useCallback(async () => {
    try {
      setView(await api.get<BrandingProposalView>(`/branding/proposals/${encodeURIComponent(id)}`))
      setError(null)
    } catch (e) {
      setError(errText(e))
    }
  }, [id])
  useEffect(() => { void load() }, [load])
  if (error) return <p role="alert" className="text-sm text-fg-3">Could not load the branding preview: {error}</p>
  if (!view) return <p className="text-sm text-fg-3">Loading the branding preview…</p>
  return <BrandingProposalPanel view={view} onApplied={setView} />
}
