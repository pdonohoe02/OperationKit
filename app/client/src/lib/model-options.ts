import type { ModelEngine, ModelRow } from '@operationkit/shared'

/* One model list, one format (obj 900863).

   Every model picker in the app (Settings → Models default/planner, the card
   create/edit modal, and each bot's "Default model" on the bot page) builds its
   options here from model-registry rows, so the choices and the way each one
   reads ("Claude Opus 5.5 (claude-opus-5-5)", grouped by provider) are the same
   everywhere. The rows themselves come from the server's model registry:
   GET /api/models (enabled rows), GET /api/models/all (admin, every row) and
   the bot list's `models` field (the same enabled rows). */

export const MODEL_ENGINE_GROUPS: { engine: ModelEngine; label: string }[] = [
  { engine: 'claude', label: 'Anthropic Models' },
  { engine: 'codex', label: 'OpenAI Models' },
  { engine: 'grok', label: 'xAI Models' },
  { engine: 'antigravity', label: 'Google Models (AI Ultra subscription)' },
]

/** The one way a model reads in every picker. */
export function modelOptionLabel(m: Pick<ModelRow, 'id' | 'label'>): string {
  return m.label && m.label !== m.id ? `${m.label} (${m.id})` : m.id
}

/** Registry rows grouped by provider, in the fixed provider order, empty groups dropped. */
export function modelOptionGroups(models: ModelRow[]): { engine: ModelEngine; label: string; rows: ModelRow[] }[] {
  return MODEL_ENGINE_GROUPS
    .map(g => ({ ...g, rows: models.filter(m => m.engine === g.engine) }))
    .filter(g => g.rows.length > 0)
}

/** Flat option list in display order (what a picker renders, minus any leading "default" entry). */
export function modelOptions(models: ModelRow[]): { value: string; label: string; engine: ModelEngine }[] {
  return modelOptionGroups(models).flatMap(g => g.rows.map(m => ({ value: m.id, label: modelOptionLabel(m), engine: m.engine })))
}

/** Bot chat providers (agent-chat ProviderId), kept structural so this file has no agent-chat import. */
type ChatProvider = 'claude' | 'anthropic' | 'openai' | 'xai' | 'gemini' | 'openai-compatible' | 'demo'

const ENGINE_PROVIDERS: Record<ModelEngine, ChatProvider[]> = {
  claude: ['claude', 'anthropic'],
  codex: ['openai'],
  grok: ['xai'],
  antigravity: ['gemini'],
}

/**
 * A bot sees the whole registry, so an admin can pick a model its current
 * provider cannot run (an xAI model on Claude, or Gemini 4 Neon on Claude).
 * Returns the provider the bot should switch to for that model, or null when
 * the current one already fits. An OpenAI-compatible endpoint can serve any
 * id, so it is never switched.
 */
export function providerForModel(engine: ModelEngine, current: ChatProvider): ChatProvider | null {
  if (current === 'openai-compatible') return null
  const fits = ENGINE_PROVIDERS[engine] ?? []
  if (fits.length === 0) return null
  return fits.includes(current) ? null : fits[0]
}

/** True when `provider` can serve a model belonging to `engine`. */
export function modelMatchesProvider(engine: ModelEngine, provider: ChatProvider): boolean {
  if (provider === 'openai-compatible') return true
  return (ENGINE_PROVIDERS[engine] ?? []).includes(provider)
}

const PROVIDER_ORDER: ChatProvider[] = ['claude', 'anthropic', 'openai', 'xai', 'gemini', 'openai-compatible', 'demo']
/** Seat-gated providers appear only when connected (same gate as Default model) or already saved on the bot. */
const SEAT_GATED_PROVIDERS = new Set<ChatProvider>(['gemini'])

/**
 * Build the AI provider dropdown options from the server's connected-providers
 * map + enabled model registry (obj 902680), so seat-gated providers like
 * Gemini appear whenever the Google AI seat is connected — matching Default
 * model — and a saved choice is never hidden if the seat later disconnects.
 */
export function chatProviderOptions(
  providers: Partial<Record<ChatProvider, boolean>> | undefined,
  models: ModelRow[] | undefined,
  selected?: ChatProvider | '' | null,
  fileDefault?: ChatProvider | null,
): { id: ChatProvider; connected: boolean; known: boolean }[] {
  const hasEngine = (engine: ModelEngine) => !!models?.some(m => m.engine === engine)
  const statusKnown = (id: ChatProvider): boolean => !!providers && typeof providers[id] === 'boolean'
  const connected = (id: ChatProvider): boolean => {
    if (providers && typeof providers[id] === 'boolean') return providers[id]!
    if (id === 'gemini') return hasEngine('antigravity')
    return false
  }
  return PROVIDER_ORDER
    .filter(id => !SEAT_GATED_PROVIDERS.has(id) || connected(id) || id === selected || id === fileDefault)
    .map(id => ({ id, connected: connected(id), known: statusKnown(id) || id === 'gemini' }))
}
