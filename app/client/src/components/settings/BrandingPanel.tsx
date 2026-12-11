import { useEffect, useId, useState } from 'react'
import type { CSSProperties, ReactNode } from 'react'
import { Card, CardBody } from '../ui/Card'
import { Button } from '../ui/Button'
import { CopyButton } from '../ui/CopyButton'
import { Alert, Checkbox, Field, Input, NavItem, SettingsSection, StatusChip, useConfirm } from '../ui'
import type { Branding, BrandTokens } from '../../hooks/useBranding'
import { invalidateBranding, brandTokenVars, DEFAULT_BRAND_NAME } from '../../hooks/useBranding'
import { deriveAccent } from '@operationkit/shared'
import { BrandLogo } from '../BrandLogo'
import { useAuth } from '../../context/AuthContext'

/**
 * Copy-paste prompt for "read my website and set up branding" (docs/branding.md).
 * obj 902599: it is written for the in-app setup bot ({brand} Dev), which reads
 * the site, shows a preview and applies it once an admin confirms. A coding
 * agent pointed at the repo can follow it too (it writes config/branding.json
 * and the logo files).
 */
export function brandingAgentPrompt(websiteUrl: string): string {
  const url = websiteUrl.trim() || '<your company website URL>'
  return `Here is my company website: ${url}. Read the brand name, colors and logo from it and set up this install's branding (name, accent color, logo files). Show me a preview first and apply it once I confirm.`
}

/** The built-in setup bot's chat (agent-chat builtin operation-kit-dev). */
export const SETUP_BOT_CHAT_PATH = '/chat/operation-kit-dev'

/* obj 900750: the accent is the ONE brand lever. Its hover / pressed /
   text-on-accent shades are derived from it automatically (shared/brand-color)
   unless an admin pins one; the semantic status colours are not brand colours
   and live under "Advanced". */
type DerivedKey = 'accentHover' | 'accentPress' | 'accentFg'
const DERIVED_FIELDS: Array<{ key: DerivedKey; label: string; from: 'hover' | 'press' | 'fg' }> = [
  { key: 'accentHover', label: 'Hover', from: 'hover' },
  { key: 'accentPress', label: 'Pressed', from: 'press' },
  { key: 'accentFg', label: 'Text on accent', from: 'fg' },
]
const SEMANTIC_FIELDS: Array<{ key: keyof BrandTokens; label: string }> = [
  { key: 'verify', label: 'Success (light)' },
  { key: 'verifyOnDark', label: 'Success (dark)' },
  { key: 'caution', label: 'Danger (light)' },
  { key: 'cautionOnDark', label: 'Danger (dark)' },
]
const isHex = (v: string) => /^#[0-9a-fA-F]{6}$/.test(v)

/**
 * Save payload (obj 900750). Sends only what the admin actually decided, so a
 * Save never freezes the shipped defaults into config/branding.json:
 * - derived shades: a pinned shade is sent as its value; an "Auto" one as ''
 *   (cleared → derived server-side from the accent);
 * - the accent and the semantic status colours: sent only when they differ
 *   from what the server returned on load (`saved`). Omitted keys leave the
 *   file untouched (the server merges).
 * Env-locked fields are never sent.
 */
export function brandingSavePayload(
  t: BrandTokens,
  saved: BrandTokens | null,
  pinned: ReadonlySet<string>,
  locked: ReadonlySet<string>,
): Record<string, string> {
  const out: Record<string, string> = {}
  const changed = (k: keyof BrandTokens) => !saved || t[k].trim().toLowerCase() !== saved[k].trim().toLowerCase()
  if (!locked.has('accent') && changed('accent')) out.accent = t.accent
  for (const f of DERIVED_FIELDS) {
    if (locked.has(f.key)) continue
    out[f.key] = pinned.has(f.key) ? t[f.key] : ''
  }
  for (const f of SEMANTIC_FIELDS) {
    if (!locked.has(f.key) && changed(f.key)) out[f.key] = t[f.key]
  }
  return out
}

// The logo kit (obj 902309, Calm layout obj 902315, Figma 36:4246): one mark,
// four ways. Each row is one orientation with its light-ground file and, where
// the kit has one, a dark-ground file. BrandLogo's pickLogo chooses per theme
// and falls back (stacked → horizontal → mark → monogram) when a file is missing.
type LogoSlot = 'wordmark' | 'wordmark-dark' | 'icon' | 'icon-dark' | 'stacked' | 'stacked-dark' | 'favicon'
export const LOGO_ROWS: Array<{
  key: string
  label: string
  help: string
  variants: Array<{ slot: LogoSlot; label: string; ground: 'light' | 'dark' }>
}> = [
  {
    key: 'horizontal',
    label: 'Horizontal logo',
    help: 'SVG or PNG, light and dark versions. Shown in the sidebar.',
    variants: [
      { slot: 'wordmark', label: 'Horizontal logo (light)', ground: 'light' },
      { slot: 'wordmark-dark', label: 'Horizontal logo (dark)', ground: 'dark' },
    ],
  },
  {
    key: 'stacked',
    label: 'Stacked logo',
    help: 'Used on sign-in and empty states. Falls back to the horizontal logo.',
    variants: [
      { slot: 'stacked', label: 'Stacked logo (light)', ground: 'light' },
      { slot: 'stacked-dark', label: 'Stacked logo (dark)', ground: 'dark' },
    ],
  },
  {
    key: 'mark',
    label: 'Mark',
    help: 'Square, at least 512 by 512. Also the phone home-screen icon: use a PNG there, iPhone ignores an SVG.',
    variants: [
      { slot: 'icon', label: 'Mark (light)', ground: 'light' },
      { slot: 'icon-dark', label: 'Mark (dark)', ground: 'dark' },
    ],
  },
  {
    key: 'favicon',
    label: 'Favicon',
    help: 'The browser tab icon (.ico, .svg or .png). Falls back to the mark.',
    variants: [{ slot: 'favicon', label: 'Favicon', ground: 'light' }],
  },
]

function HexInput({ value, onChange, disabled, label }: { value: string; onChange: (v: string) => void; disabled?: boolean; label: string }) {
  const auto = useId()
  const id = `hex${auto.replace(/:/g, '')}`
  return (
    <div className="flex flex-wrap items-center gap-2 text-body-sm text-secondary">
      <label htmlFor={id} className="w-36 shrink-0">{label}</label>
      <input
        type="color"
        aria-label={`${label} picker`}
        value={/^#[0-9a-fA-F]{6}$/.test(value) ? value : '#000000'}
        onChange={e => onChange(e.target.value)}
        disabled={disabled}
        className="h-9 w-9 shrink-0 cursor-pointer rounded-md border border-line-strong bg-field p-0.5 outline-none focus-visible:ring-2 focus-visible:ring-accent-focus disabled:cursor-not-allowed disabled:opacity-50"
      />
      <Input
        id={id}
        value={value}
        onChange={e => onChange(e.target.value)}
        disabled={disabled}
        className="w-28 px-2 font-mono"
      />
    </div>
  )
}

/**
 * Settings > Branding panel (obj 900494). Admin-only. Sets the install's brand
 * name, accent/status palette and logos (wordmark/icon/favicon), with a live
 * preview and the copy-paste "set this up for me" agent prompt. Standalone and
 * exported so the settings-reorg card (Sprint 4b) can mount it — this
 * component does not touch settings navigation itself.
 */
export function BrandingPanel() {
  const { user } = useAuth()
  const isAdmin = user?.role === 'admin'

  const [branding, setBranding] = useState<Branding | null>(null)
  const [name, setName] = useState('')
  const [tokens, setTokens] = useState<BrandTokens | null>(null)
  // Derived shades the admin pinned by hand; the rest follow the accent.
  const [pinned, setPinned] = useState<Set<string>>(new Set())
  const [poweredBy, setPoweredBy] = useState(false)
  const [websiteUrl, setWebsiteUrl] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [uploading, setUploading] = useState<string | null>(null)
  const { confirm, confirmDialog } = useConfirm()

  useEffect(() => {
    let cancelled = false
    fetch('/api/branding', { credentials: 'include' })
      .then(r => r.json())
      .then((b: Branding) => {
        if (cancelled) return
        setBranding(b)
        setName(b.name)
        setTokens(b.tokens)
        setPinned(new Set(b.explicit_token_fields ?? []))
        setPoweredBy(!!b.powered_by)
      })
      .catch(err => !cancelled && setError(err instanceof Error ? err.message : 'Could not load branding'))
    return () => { cancelled = true }
  }, [])

  if (!isAdmin) {
    return (
      <Card>
        <CardBody>
          <p className="text-body-sm text-secondary">Only an admin can view or change branding.</p>
        </CardBody>
      </Card>
    )
  }

  const locked = new Set(branding?.env_locked_fields ?? [])

  function setToken(key: keyof BrandTokens, value: string) {
    setTokens(t => (t ? { ...t, [key]: value } : t))
  }

  /** Changing the accent re-derives every shade that isn't pinned, so the
   * preview shows exactly what Save will produce. */
  function setAccent(value: string) {
    setTokens(t => {
      if (!t) return t
      const next = { ...t, accent: value }
      if (isHex(value)) {
        const d = deriveAccent(value)
        for (const f of DERIVED_FIELDS) if (!pinned.has(f.key)) next[f.key] = d[f.from]
      }
      return next
    })
  }

  function togglePinned(key: DerivedKey, pin: boolean) {
    setPinned(p => {
      const n = new Set(p)
      if (pin) n.add(key)
      else n.delete(key)
      return n
    })
    if (!pin && tokens && isHex(tokens.accent)) {
      const f = DERIVED_FIELDS.find(x => x.key === key)!
      setToken(key, deriveAccent(tokens.accent)[f.from])
    }
  }

  function payloadTokens(t: BrandTokens): Record<string, string> {
    return brandingSavePayload(t, branding?.tokens ?? null, pinned, locked)
  }

  async function save() {
    if (!tokens) return
    setSaving(true)
    setError('')
    setNotice('')
    try {
      const res = await fetch('/api/branding', {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, tokens: payloadTokens(tokens), powered_by: poweredBy }),
      })
      if (!res.ok) throw new Error((await res.json().catch(() => null))?.error || 'Save failed')
      const b: Branding = await res.json()
      setBranding(b)
      setTokens(b.tokens)
      setPinned(new Set(b.explicit_token_fields ?? []))
      void invalidateBranding(b) // live-apply name, logo, tokens and favicon everywhere — no reload
      setNotice('Saved.')
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Save failed')
    } finally {
      setSaving(false)
    }
  }

  async function reset() {
    setSaving(true)
    setError('')
    try {
      const res = await fetch('/api/branding/reset', { method: 'POST', credentials: 'include' })
      if (!res.ok) throw new Error('Reset failed')
      const b: Branding = await res.json()
      setBranding(b)
      setName(b.name)
      setTokens(b.tokens)
      setPinned(new Set(b.explicit_token_fields ?? []))
      setPoweredBy(!!b.powered_by)
      void invalidateBranding(b)
      setNotice('Reset to the default brand.')
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Reset failed')
    } finally {
      setSaving(false)
    }
  }

  async function uploadLogo(slot: string, file: File) {
    setUploading(slot)
    setError('')
    try {
      const form = new FormData()
      form.append('file', file)
      const res = await fetch(`/api/branding/upload/${slot}`, { method: 'POST', credentials: 'include', body: form })
      if (!res.ok) throw new Error((await res.json().catch(() => null))?.error || 'Upload failed')
      const b: Branding = await res.json()
      setBranding(b)
      void invalidateBranding(b) // header, sign-in, favicon pick the new file up immediately
      setNotice(`${slot} updated.`)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Upload failed')
    } finally {
      setUploading(null)
    }
  }

  async function clearLogo(slot: string) {
    setUploading(slot)
    try {
      const res = await fetch(`/api/branding/upload/${slot}`, { method: 'DELETE', credentials: 'include' })
      if (res.ok) {
        const b: Branding = await res.json()
        setBranding(b)
        void invalidateBranding(b)
      }
    } finally {
      setUploading(null)
    }
  }

  // Destructive actions ask first (polish F5): Reset wipes the name and every
  // colour; Clear removes an uploaded logo file.
  async function confirmReset() {
    const ok = await confirm({
      title: 'Reset branding to the default?',
      message: 'The product name, every color and the “Powered by” setting go back to the defaults. Uploaded logos are kept. This cannot be undone.',
      confirmLabel: 'Reset branding',
      danger: true,
    })
    if (ok) await reset()
  }

  async function confirmClearLogo(slot: string, label: string) {
    const ok = await confirm({
      title: `Clear the ${label.toLowerCase()}?`,
      message: 'The uploaded file is removed and the default is shown instead.',
      confirmLabel: 'Clear',
      danger: true,
    })
    if (ok) await clearLogo(slot)
  }

  const assetUrl: Record<LogoSlot, string | null> = {
    wordmark: branding?.wordmark_url ?? null,
    'wordmark-dark': branding?.wordmark_dark_url ?? null,
    icon: branding?.icon_url ?? null,
    'icon-dark': branding?.icon_dark_url ?? null,
    stacked: branding?.stacked_url ?? null,
    'stacked-dark': branding?.stacked_dark_url ?? null,
    favicon: branding?.favicon_url ?? null,
  }

  // Calm layout (obj 902315, Figma 36:4246): the form on the left in plain
  // sections split by grey lines, the live preview beside it (below it on a
  // phone). Save sits at the end of the form; Reset stays in its own danger
  // zone, away from Save (polish F5).
  return (
    <div className="flex flex-col gap-4" data-testid="branding-panel">
      {confirmDialog}
      {error && <Alert tone="alarm" title={error} />}
      {notice && !error && <Alert tone="verify" title={notice} />}

      <div className="grid items-start gap-8 lg:grid-cols-[minmax(0,1fr)_minmax(300px,380px)]">
        <div className="flex min-w-0 flex-col divide-y divide-line-default rounded-xl border border-line-default bg-raised">
          <BrandSection title="Product name" help="Shown in the sidebar, browser tab and emails.">
            <div className="flex max-w-sm flex-col gap-1">
              <Input
                id="branding-name"
                aria-label="Product name"
                value={name}
                onChange={e => setName(e.target.value)}
                disabled={locked.has('name')}
                maxLength={60}
              />
              {locked.has('name') && <span className="text-caption text-tertiary">Set via the OK_BRAND_NAME env var.</span>}
            </div>
            <Checkbox
              checked={poweredBy}
              onChange={e => setPoweredBy(e.target.checked)}
              disabled={locked.has('powered_by')}
              label="Show a small “Powered by” credit for the underlying platform on the sign-in page"
              description="Off by default — leave it off for a fully white-labeled install."
            />
          </BrandSection>

          <BrandSection title="Logos" help="One mark, four ways. Missing ones fall back to the next one, then to a monogram. SVG, PNG or ICO, 2 MB max.">
            <ul className="flex flex-col divide-y divide-line-default">
              {LOGO_ROWS.map(row => (
                <li key={row.key} className="flex flex-col gap-3 py-3 first:pt-0 last:pb-0 sm:flex-row sm:items-start" data-logo-row={row.key}>
                  <div className="min-w-0 sm:w-44 sm:shrink-0">
                    <div className="text-body-strong text-primary">{row.label}</div>
                    <div className="text-body-sm text-secondary">{row.help}</div>
                  </div>
                  <div className="flex min-w-0 flex-1 flex-wrap gap-3">
                    {row.variants.map(v => (
                      <LogoSlotTile
                        key={v.slot}
                        label={v.label}
                        ground={v.ground}
                        url={assetUrl[v.slot]}
                        busy={uploading === v.slot}
                        onUpload={file => void uploadLogo(v.slot, file)}
                        onClear={() => void confirmClearLogo(v.slot, v.label)}
                      />
                    ))}
                  </div>
                </li>
              ))}
            </ul>
          </BrandSection>

          {tokens && (
            <BrandSection
              title="Accent colour"
              help="One colour drives buttons, links and highlights. Text on it flips to black or white so it stays readable."
            >
              <div className="flex items-center gap-2">
                <HexInput label="Accent color" value={tokens.accent} onChange={setAccent} disabled={locked.has('accent')} />
                {locked.has('accent') && <span className="text-caption text-tertiary">env-locked</span>}
              </div>
              <p className="text-caption text-tertiary">
                Pages, cards, navigation and text stay neutral in light and dark mode. “Needs you” stays orange and “Ready for review” stays violet whatever the accent.
              </p>
              <details className="group rounded-md border border-line-default bg-canvas px-3 py-2">
                <summary className="cursor-pointer select-none rounded py-1.5 text-label text-primary outline-none focus-visible:ring-2 focus-visible:ring-accent-focus">
                  Advanced colours
                  <span className="ml-2 font-normal text-tertiary">hover, pressed and text shades; status colours</span>
                </summary>
                <div className="mt-3 flex flex-col gap-2 pb-1">
                  {DERIVED_FIELDS.map(f => {
                    const auto = !pinned.has(f.key) && !locked.has(f.key)
                    return (
                      <div key={f.key} className="flex flex-wrap items-center gap-2">
                        <HexInput
                          label={f.label}
                          value={tokens[f.key]}
                          onChange={v => { if (auto) togglePinned(f.key, true); setToken(f.key, v) }}
                          disabled={locked.has(f.key)}
                        />
                        {locked.has(f.key) ? (
                          <span className="text-caption text-tertiary">env-locked</span>
                        ) : (
                          <Checkbox
                            checked={auto}
                            onChange={e => togglePinned(f.key, !e.target.checked)}
                            aria-label={`${f.label}: auto from accent`}
                            label={<span className="text-caption text-secondary">Auto (from accent)</span>}
                          />
                        )}
                      </div>
                    )
                  })}
                  <p className="mt-2 text-caption text-tertiary">Status colours are semantic, not brand; most installs never change these.</p>
                  {SEMANTIC_FIELDS.map(f => (
                    <div key={f.key} className="flex items-center gap-2">
                      <HexInput label={f.label} value={tokens[f.key]} onChange={v => setToken(f.key, v)} disabled={locked.has(f.key)} />
                      {locked.has(f.key) && <span className="text-caption text-tertiary">env-locked</span>}
                    </div>
                  ))}
                </div>
              </details>
            </BrandSection>
          )}

          {/* Phone (obj 902317, Figma 38:707): Save stays on screen while the form scrolls. Settings
              scrolls the document (lib/routes PAGE_SCROLL_PREFIXES), so on the phone it sits just
              above the fixed bottom tabs (3.5rem + the home-indicator inset). */}
          <div data-testid="branding-save-bar" className="sticky bottom-[calc(3.5rem+env(safe-area-inset-bottom))] z-10 flex flex-wrap items-center gap-3 rounded-b-xl bg-raised px-5 py-3 sm:static sm:py-4">
            <Button variant="primary" onClick={save} loading={saving} className="w-full sm:w-auto">Save branding</Button>
            <span className="hidden text-caption text-tertiary sm:inline">Applies everywhere at once; no reload.</span>
          </div>
        </div>

        {tokens && branding && <LivePreview tokens={tokens} name={name} branding={branding} />}
      </div>

      <section className="rounded-xl border border-line-default bg-raised px-5 py-4" aria-labelledby="branding-agent-title">
        <h3 id="branding-agent-title" className="text-heading text-primary">Set this up from your website</h3>
        <p className="mt-0.5 text-body-sm text-secondary">
          Paste this into the <a className="text-accent underline" href={SETUP_BOT_CHAT_PATH}>{branding?.name ?? DEFAULT_BRAND_NAME} Dev</a> bot: it reads your website, shows you a preview of the name, colours and logos, and applies them once you confirm.
        </p>
        <div className="mt-3 flex flex-col gap-3">
          <Field label="Company website" id="branding-website" className="max-w-sm">
            <Input
              type="url"
              placeholder="https://acme.com"
              value={websiteUrl}
              onChange={e => setWebsiteUrl(e.target.value)}
            />
          </Field>
          <div className="flex items-start gap-2">
            <pre className="flex-1 whitespace-pre-wrap rounded-md border border-line-default bg-inset p-3 font-mono text-mono text-primary">
              {brandingAgentPrompt(websiteUrl)}
            </pre>
            <CopyButton size="sm" value={brandingAgentPrompt(websiteUrl)} />
          </div>
          <p className="text-caption text-tertiary">
            Prefer a coding agent? Paste the same prompt into Claude Code (or any coding agent) pointed at this repo: it writes
            config/branding.json and the logo files. Full reference: docs/branding.md. Using a custom domain? See docs/custom-domain.md.
          </p>
        </div>
      </section>

      {/* Danger zone — kept away from Save (polish F5). */}
      <SettingsSection
        title="Reset branding"
        danger
        description="Puts the product name, every color and the “Powered by” setting back to the defaults. Uploaded logos are kept."
        actions={<Button size="sm" variant="danger" onClick={() => void confirmReset()} disabled={saving}>Reset to default</Button>}
      />
    </div>
  )
}

/** One form section in the Calm layout: a heading, one help line, then the controls. */
function BrandSection({ title, help, children }: { title: string; help: string; children: ReactNode }) {
  const id = `branding-${title.toLowerCase().replace(/[^a-z]+/g, '-')}`
  return (
    <section aria-labelledby={id} className="flex flex-col gap-3 px-5 py-4">
      <div>
        <h3 id={id} className="text-heading text-primary">{title}</h3>
        <p className="text-body-sm text-secondary">{help}</p>
      </div>
      {children}
    </section>
  )
}

/**
 * One logo file: a preview on the ground it is drawn for (a fixed light or
 * dark tile, whatever the page theme), Upload / Replace, and Clear once set.
 */
function LogoSlotTile({
  label,
  ground,
  url,
  busy,
  onUpload,
  onClear,
}: {
  label: string
  ground: 'light' | 'dark'
  url: string | null
  busy: boolean
  onUpload: (file: File) => void
  onClear: () => void
}) {
  return (
    <div className="flex items-center gap-2" data-logo-slot={label}>
      {/* The tile is a fixed light / dark ground, so it paints that theme's own tokens. */}
      <div className={ground === 'dark' ? 'theme-scope-dark rounded-md' : 'theme-scope-light rounded-md'}>
        <div className="flex h-12 w-24 shrink-0 items-center justify-center rounded-md border border-line-default bg-canvas">
          {url
            ? <img src={url} alt="" className="max-h-10 max-w-20 object-contain" />
            : <span className="text-caption text-tertiary">{ground === 'dark' ? 'Dark · not set' : 'Not set'}</span>}
        </div>
      </div>
      <div className="flex flex-col items-start gap-1">
        <label className="shrink-0">
          <input
            type="file"
            accept=".svg,.png,.ico,image/svg+xml,image/png,image/x-icon"
            aria-label={`Upload ${label}`}
            className="peer sr-only"
            disabled={busy}
            onChange={e => {
              const file = e.target.files?.[0]
              if (file) onUpload(file)
              e.target.value = ''
            }}
          />
          <span className="inline-flex h-8 cursor-pointer items-center rounded-md border border-line-strong bg-raised px-3 text-label text-primary transition-colors duration-fast hover:bg-hover peer-focus-visible:ring-2 peer-focus-visible:ring-accent-focus">
            {busy ? 'Uploading…' : url ? 'Replace' : 'Upload'}
          </span>
        </label>
        {url && (
          <Button size="sm" variant="ghost" onClick={onClear} disabled={busy} aria-label={`Clear ${label}`}>
            Clear
          </Button>
        )}
      </div>
    </div>
  )
}

/** Scoped live preview — applies the DRAFT tokens only to these frames via
 * inline CSS custom properties, so editing doesn't repaint the whole app
 * until Save. Shown on a light and a dark ground at once (obj 902315), so an
 * admin sees the one accent work in both themes before saving. */
function LivePreview({ tokens, name, branding }: { tokens: BrandTokens; name: string; branding: Branding }) {
  // Same variables applyBrandTokens sets on <html>, scoped to this subtree.
  // `.brand-scope` (index.css) re-declares the tokens DERIVED from them
  // (--accent-text, --accent-line, --accent-tint, --focus-ring, the status
  // colours) on the wrapper itself: a custom property resolves where it is
  // declared, so the :root versions would keep showing the SAVED accent.
  const safe = isHex(tokens.accent) ? tokens : { ...tokens, accent: branding.tokens.accent }
  const style = brandTokenVars(safe) as CSSProperties
  const draft: Branding = { ...branding, name: name || branding.name, tokens }
  return (
    <section aria-labelledby="branding-preview-title" className="flex flex-col gap-3 lg:sticky lg:top-4">
      <div>
        <h3 id="branding-preview-title" className="text-heading text-primary">Live preview</h3>
        <p className="text-body-sm text-secondary">Updates as you edit, before you save.</p>
      </div>
      {(['light', 'dark'] as const).map(theme => (
        <div key={theme} className={theme === 'dark' ? 'theme-scope-dark rounded-xl' : 'theme-scope-light rounded-xl'}>
          {/* A picture of the brand, not controls (obj 900807): inert, so the
              sample "Approve" is not a second real primary on the page and
              cannot take focus or clicks. */}
          <div style={style} className="brand-scope flex overflow-hidden rounded-xl border border-line-default bg-canvas" inert data-brand-preview={theme}>
            <div className="flex w-44 shrink-0 flex-col gap-1 border-r border-line-default bg-sidebar p-2.5">
              <div className="mb-1.5 min-w-0 overflow-hidden px-1 [&_img]:max-w-full"><BrandLogo branding={draft} theme={theme} size="sm" /></div>
              <NavItem label="Needs you" icon="needs-you" count={3} countTone="needs" selected />
              <NavItem label="Loops" icon="loops" />
              <NavItem label="Bots" icon="bots" />
            </div>
            <div className="flex min-w-0 flex-1 flex-col gap-2.5 p-3">
              <p className="text-caption uppercase tracking-eyebrow text-tertiary">{theme === 'dark' ? 'Dark' : 'Light'}</p>
              <p className="text-body-strong text-primary">Approve the pricing change?</p>
              <div className="flex flex-wrap items-center gap-1.5">
                <StatusChip tone="needs" size="sm" />
                <StatusChip tone="review" size="sm" />
                <StatusChip tone="working" size="sm" />
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <Button variant="primary" size="sm">Approve</Button>
                <a href="#preview" onClick={e => e.preventDefault()} className="text-label text-accent-text hover:underline">A link</a>
              </div>
            </div>
          </div>
        </div>
      ))}
    </section>
  )
}
