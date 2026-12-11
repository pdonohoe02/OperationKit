/**
 * Settings → Secrets → Shared → Agent env access (obj 902603). Global admin only.
 *
 * In `enforce` mode a card session's environment holds only the secret NAMES
 * on this allow list (per agent profile, per skill, or `*` for every agent).
 * Before this section the list could only be edited with a CLI or a console
 * POST, while the worker prompt told people to "use Settings → Secrets" — a
 * client's card sat blocked for an hour on that. The prompt and the broker's
 * 401 now name this exact section and its buttons (`AGENT_ENV_ACCESS_LOCATION`
 * in shared/types-secrets.ts).
 *
 * It shows the mode, the allow list (add / remove through the existing
 * /secrets/env-policy routes), the denied-env telemetry as one-click "Allow"
 * suggestions, and the secrets broker switch. Names and counts only: no value
 * is ever fetched, held or rendered here.
 */
import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react'
import { Trash2 } from 'lucide-react'
import { Alert, Badge, Button, Field, IconButton, Input, SettingsSection } from '../ui'
import { Select } from '../ui/Select'
import {
  AGENT_ENV_ACCESS_ADD_BUTTON,
  AGENT_ENV_ACCESS_ANCHOR,
  SECRETS_BROKER_ON_BUTTON,
  type EnvPolicyAllowlistEntry,
  type EnvPolicyResponse,
} from '@operationkit/shared'
import {
  addAllowEntry,
  envSuggestions,
  loadEnvPolicy,
  removeAllowEntry,
  type AllowInput,
  type AllowSubjectType,
} from './envPolicy'

interface Props {
  /** session_secret_access; null = unknown (older server or not loaded). */
  brokerEnabled: boolean | null
  onSetBroker: (enabled: boolean) => Promise<void>
}

const entryKey = (e: { subjectType: string; subject: string; key: string }) => `${e.subjectType}:${e.subject}:${e.key}`

export function AgentEnvAccessSection({ brokerEnabled, onSetBroker }: Props) {
  const [policy, setPolicy] = useState<EnvPolicyResponse | null>(null)
  const [loadError, setLoadError] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState<string | null>(null)
  const [brokerBusy, setBrokerBusy] = useState(false)
  const [subjectType, setSubjectType] = useState<AllowSubjectType>('agent')
  const [subject, setSubject] = useState('')
  const [key, setKey] = useState('')

  const reload = useCallback(async () => {
    try {
      setPolicy(await loadEnvPolicy())
      setLoadError('')
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : 'Could not load the agent env allow list')
    }
  }, [])
  useEffect(() => { void reload() }, [reload])

  const allowlist: EnvPolicyAllowlistEntry[] = useMemo(() => (Array.isArray(policy?.allowlist) ? policy!.allowlist : []), [policy])
  const suggestions = useMemo(() => envSuggestions(policy?.report?.rows, allowlist), [policy, allowlist])
  const sinceDays = policy?.report?.sinceDays ?? 30

  async function allow(input: AllowInput, busyKey: string) {
    setBusy(busyKey)
    setError('')
    try {
      const r = await addAllowEntry(input)
      if (Array.isArray(r?.allowlist)) setPolicy(p => (p ? { ...p, allowlist: r.allowlist } : p))
      else await reload()
      return true
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not add the entry')
      return false
    } finally {
      setBusy(null)
    }
  }

  async function remove(e: EnvPolicyAllowlistEntry) {
    const k = entryKey(e)
    setBusy(`rm:${k}`)
    setError('')
    try {
      const r = await removeAllowEntry({ subjectType: e.subjectType, subject: e.subject, key: e.key })
      if (Array.isArray(r?.allowlist)) setPolicy(p => (p ? { ...p, allowlist: r.allowlist } : p))
      else await reload()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not remove the entry')
    } finally {
      setBusy(null)
    }
  }

  async function submit(ev: FormEvent) {
    ev.preventDefault()
    const s = subject.trim()
    const k = key.trim()
    if (!s || !k) {
      setError('Enter who may hold it (an agent slug, a skill, or * for every agent) and the secret NAME.')
      return
    }
    if (await allow({ subjectType, subject: s, key: k }, 'form')) {
      setKey('')
    }
  }

  async function setBroker(enabled: boolean) {
    setBrokerBusy(true)
    setError('')
    try {
      await onSetBroker(enabled)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not change the secrets broker')
    } finally {
      setBrokerBusy(false)
    }
  }

  const mode = policy?.mode
  return (
    <SettingsSection
      id={AGENT_ENV_ACCESS_ANCHOR}
      level={3}
      title="Agent env access"
      description={
        mode === 'enforce'
          ? 'Enforce mode: a card session only gets the secret names allowed here for its agent or skills. Everything else is withheld.'
          : 'Migration mode: card sessions get every secret in their workspace today. Names allowed here are what they keep once enforce mode is on.'
      }
      actions={mode ? <Badge tone={mode === 'enforce' ? 'amber' : 'neutral'}>{mode === 'enforce' ? 'Enforce' : 'Migration'}</Badge> : undefined}
      className="mb-4 rounded-lg border border-line p-4"
    >
      <div data-testid="agent-env-access">
        {loadError && <Alert tone="alarm" title={loadError} className="mb-3" data-testid="env-access-load-error" />}
        {error && <Alert tone="alarm" title={error} className="mb-3" data-testid="env-access-error" />}

        {/* Secrets broker switch: the other half of "a card can't reach a secret". */}
        <div className="mb-4 flex flex-wrap items-center justify-between gap-2 rounded-md border border-line bg-surface px-3 py-2" data-testid="broker-switch">
          <div className="min-w-0 text-sm">
            <span className="font-medium text-fg-1">Secrets broker</span>{' '}
            <span className="text-fg-2">
              {brokerEnabled === null ? 'status unknown' : brokerEnabled ? 'on — cards can use bot access and request secrets' : 'off — cards cannot use bot access or request secrets'}
            </span>
          </div>
          {brokerEnabled !== null && (
            <Button
              type="button"
              size="sm"
              variant={brokerEnabled ? 'ghost' : 'secondary'}
              loading={brokerBusy}
              onClick={() => void setBroker(!brokerEnabled)}
              data-testid="broker-toggle"
            >
              {brokerEnabled ? 'Turn secrets broker off' : SECRETS_BROKER_ON_BUTTON}
            </Button>
          )}
        </div>

        {suggestions.length > 0 && (
          <div className="mb-4">
            <h4 className="mb-1 text-sm font-medium text-fg-1">Asked for but not allowed</h4>
            <ul className="divide-y divide-line" data-testid="env-suggestions">
              {suggestions.map(s => {
                const k = `sg:agent:${s.agent}:${s.key}`
                return (
                  <li key={k} className="flex flex-wrap items-center justify-between gap-2 py-2">
                    <span className="min-w-0 text-sm text-fg-2">
                      agent <span className="font-mono text-fg-1">{s.agent}</span> asked for{' '}
                      <span className="font-mono text-fg-1">{s.key}</span> {s.uses} {s.uses === 1 ? 'time' : 'times'} in {sinceDays} days
                      {s.withheldSessions > 0 && <> · withheld in {s.withheldSessions} {s.withheldSessions === 1 ? 'session' : 'sessions'}</>}
                    </span>
                    <Button
                      type="button"
                      size="sm"
                      variant="secondary"
                      loading={busy === k}
                      onClick={() => void allow({ subjectType: 'agent', subject: s.agent, key: s.key }, k)}
                      aria-label={`Allow ${s.key} for agent ${s.agent}`}
                    >
                      {AGENT_ENV_ACCESS_ADD_BUTTON}
                    </Button>
                  </li>
                )
              })}
            </ul>
          </div>
        )}

        <h4 className="mb-1 text-sm font-medium text-fg-1">Allowed names</h4>
        {allowlist.length === 0 ? (
          <p className="mb-3 text-xs text-fg-3" data-testid="env-allowlist-empty">
            {policy ? 'Nothing allowed yet.' : loadError ? '' : 'Loading…'}
          </p>
        ) : (
          <ul className="mb-3 divide-y divide-line" data-testid="env-allowlist">
            {allowlist.map(e => {
              const k = entryKey(e)
              return (
                <li key={k} className="flex items-center justify-between gap-2 py-1.5" data-testid="env-allow-row">
                  <span className="min-w-0 text-sm">
                    <span className="font-mono font-medium text-fg-0">{e.key}</span>
                    <span className="ml-2 text-xs text-fg-2">
                      {e.subjectType === 'agent' ? (e.subject === '*' ? 'every agent' : `agent ${e.subject}`) : `skill ${e.subject}`}
                    </span>
                  </span>
                  <IconButton
                    label={`Remove ${e.key} for ${e.subjectType} ${e.subject}`}
                    onClick={() => void remove(e)}
                    disabled={busy === `rm:${k}`}
                    className="text-fg-3"
                  >
                    <Trash2 className="h-4 w-4" aria-hidden />
                  </IconButton>
                </li>
              )
            })}
          </ul>
        )}

        <form onSubmit={submit} className="flex flex-wrap items-end gap-2" data-testid="env-allow-form">
          <Field id="env-allow-type" label="For" className="w-28">
            <Select value={subjectType} onChange={v => setSubjectType(v === 'skill' ? 'skill' : 'agent')} aria-label="Subject type">
              <option value="agent">Agent</option>
              <option value="skill">Skill</option>
            </Select>
          </Field>
          <Field id="env-allow-subject" label={subjectType === 'agent' ? 'Agent slug (* = every agent)' : 'Skill'} className="min-w-[10rem] flex-1">
            <Input
              value={subject}
              onChange={e => setSubject(e.target.value)}
              placeholder={subjectType === 'agent' ? 'general' : 'skill-slug'}
              data-testid="env-allow-subject"
              autoComplete="off"
            />
          </Field>
          <Field id="env-allow-key" label="Secret name" className="min-w-[10rem] flex-1">
            <Input
              value={key}
              onChange={e => setKey(e.target.value)}
              placeholder="APIFY_API_TOKEN"
              className="font-mono"
              data-testid="env-allow-key"
              autoComplete="off"
              spellCheck={false}
            />
          </Field>
          <Button type="submit" variant="primary" loading={busy === 'form'} data-testid="env-allow-submit">
            {AGENT_ENV_ACCESS_ADD_BUTTON}
          </Button>
        </form>
        <p className="mt-2 text-xs text-fg-3">Names only. Values stay write-only; this list never shows or changes one.</p>
      </div>
    </SettingsSection>
  )
}
