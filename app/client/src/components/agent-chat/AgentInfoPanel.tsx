import { useEffect, useState } from 'react'
import { readCache, writeCache } from './chat-cache'
import { api } from '../../lib/api'
import { Button, SkeletonText, cn } from '../ui'
import { AgentAvatar } from './ChatItems'
import type { ChatAgentInfo } from './types'
import { toolReachFor } from '../../../../shared/bot-tools'

/* The "i" panel on a bot's conversation (obj 900672): what this bot is for, how
   to use it, example prompts to start from, and what it can actually reach.

   The words come from the bot's own agent file (`how_to_use`,
   `example_prompts`), so a bot an install adds gets a real panel without a
   client change. A file that has neither still gets a useful panel: a generic
   explanation plus prompts derived from the tools it lists.

   obj 900747 adds two things:
   - the About text is now the server's resolved `about`: the file's own words
     where it has them, and text GENERATED from the bot's instructions, tools
     and reach for the rest — refreshed whenever the bot is created or changed,
     so a new bot's panel is filled in immediately and stays accurate;
   - an "Instructions" section showing the bot's system prompt READ-ONLY. It is
     fetched when the panel opens (GET /agent-chat/agents/:slug), rendered as
     plain text in a <pre>, and there is deliberately no way to edit it here. */

/**
 * Plain-language lines for what a bot can reach, from the shared tool list
 * (app/shared/bot-tools.ts, obj 900966) so every tool has a line.
 */
export function reachLines(a: ChatAgentInfo): string[] {
  // effective_tools is what the bot can really call (after the bot page's
  // overrides and "All tools"); older servers send only the file's list.
  const tools = a.effective_tools ?? a.tools
  return toolReachFor(tools).map(r => r.reach(a.knowledge_folders.join(', ')))
}

/** Where the bot's instructions are changed — said plainly, since they cannot be changed here. */
function instructionsHome(a: ChatAgentInfo): string {
  if (a.source === 'builtin') return 'They ship with the app; an install can replace them with its own agent file.'
  if (a.source === 'demo') return 'This is the built-in demo agent.'
  return 'An admin changes them by editing the agent’s file.'
}

const POLL_MS = 4000
const MAX_POLLS = 15

/**
 * The bot's full definition (instructions + fresh About), fetched when the
 * panel opens. While a generated About is still being written it re-reads a
 * few times, so the panel updates without a reload.
 */
function useAgentDetail(slug: string, onLoaded?: (a: ChatAgentInfo) => void) {
  // obj 900865: a bot whose info was opened before paints it at once, then refreshes.
  const cacheKey = `agent-detail:${slug}`
  const [detail, setDetail] = useState<ChatAgentInfo | null>(() => readCache<ChatAgentInfo>(cacheKey) ?? null)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let polls = 0
    const load = async () => {
      try {
        const r = await api.get<{ agent?: ChatAgentInfo }>(`/agent-chat/agents/${encodeURIComponent(slug)}`)
        if (cancelled) return
        if (r?.agent && r.agent.slug === slug) {
          writeCache(cacheKey, r.agent)
          setDetail(r.agent)
          setError(null)
          onLoaded?.(r.agent)
          if (r.agent.about?.pending && ++polls < MAX_POLLS) timer = setTimeout(() => void load(), POLL_MS)
        } else {
          setError('Could not load this agent’s instructions.')
        }
      } catch (e) {
        if (!cancelled) setError(e instanceof Error ? e.message : 'Could not load this agent’s instructions.')
      }
    }
    void load()
    return () => {
      cancelled = true
      if (timer) clearTimeout(timer)
    }
    // onLoaded is a fresh closure on every parent render; the fetch is per bot.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [slug])
  return { detail, error }
}

const GENERIC_HOW_TO =
  'Write to this agent the way you would message a colleague. It keeps one ongoing conversation with you, so you can pick up where you left off.\n\n' +
  '- Be specific about what you want and what "done" looks like.\n' +
  '- Never paste a password or API key. Store it in Settings → Secrets and refer to it by name.'

type Block = { kind: 'p'; text: string } | { kind: 'ul'; items: string[] }

/** Paragraphs split on blank lines; consecutive "- " lines become one bullet list. No HTML is ever produced from the text. */
export function howToBlocks(raw: string): Block[] {
  const out: Block[] = []
  for (const chunk of raw.replace(/\r\n?/g, '\n').split(/\n\s*\n/)) {
    const lines = chunk.split('\n').map(l => l.trim()).filter(Boolean)
    let para: string[] = []
    let list: string[] = []
    const flushPara = () => { if (para.length) out.push({ kind: 'p', text: para.join(' ') }); para = [] }
    const flushList = () => { if (list.length) out.push({ kind: 'ul', items: list }); list = [] }
    for (const l of lines) {
      if (/^[-*•]\s+/.test(l)) {
        flushPara()
        list.push(l.replace(/^[-*•]\s+/, ''))
      } else {
        flushList()
        para.push(l)
      }
    }
    flushPara()
    flushList()
  }
  return out
}

export function AgentInfoPanel({
  agent,
  prompts,
  onUsePrompt,
  onClose,
  onLoaded,
  id,
}: {
  agent: ChatAgentInfo
  /** Example prompts to offer (the file's own, or ones derived from its tools). */
  prompts: string[]
  /** Puts the prompt in the message box for the person to edit and send. */
  onUsePrompt: (text: string) => void
  onClose: () => void
  /** The full definition arrived (fresh About included) — lets the page update its copy of the bot. */
  onLoaded?: (a: ChatAgentInfo) => void
  id: string
}) {
  const { detail, error } = useAgentDetail(agent.slug, onLoaded)
  const about = detail?.about ?? agent.about
  const description = about?.description || agent.description
  const custom = (about?.how_to_use ?? agent.how_to_use ?? '').trim()
  const blocks = howToBlocks(custom || GENERIC_HOW_TO)
  const reach = reachLines(detail ?? agent)
  const instructions = (detail?.instructions ?? detail?.system_prompt ?? '').trim()
  const generated = about && about.generated_by !== null
  return (
    <section
      id={id}
      aria-label={`About ${agent.name}`}
      className="max-h-[55vh] overflow-y-auto border-b border-line bg-surface-1 px-3 py-4 sm:px-6"
    >
      <div className="mx-auto max-w-[760px] space-y-4">
        <div className="flex items-start gap-3">
          <AgentAvatar agent={agent} />
          <div className="min-w-0 flex-1">
            <h3 className="font-display text-lg font-semibold text-fg-0">About {agent.name}</h3>
            {description && <p className="mt-0.5 text-sm leading-relaxed text-fg-2">{description}</p>}
          </div>
          <Button variant="ghost" size="sm" onClick={onClose} className="min-h-[44px] sm:min-h-0">Close</Button>
        </div>

        <div>
          <h4 className="mb-1.5 text-xs font-semibold uppercase tracking-eyebrow text-fg-3">How to use</h4>
          <div className="space-y-2 text-base leading-relaxed text-fg-1">
            {blocks.map((b, i) =>
              b.kind === 'p' ? (
                <p key={i}>{b.text}</p>
              ) : (
                <ul key={i} className="list-disc space-y-1 pl-5">
                  {b.items.map((it, j) => <li key={j}>{it}</li>)}
                </ul>
              ),
            )}
          </div>
        </div>

        {prompts.length > 0 && (
          <div>
            <h4 className="mb-1.5 text-xs font-semibold uppercase tracking-eyebrow text-fg-3">Example prompts</h4>
            <p className="mb-2 text-xs text-fg-2">Pick one to put it in the message box. You can edit it before you send.</p>
            <ul className="flex flex-wrap gap-2" aria-label="Example prompts">
              {prompts.map(p => (
                <li key={p}>
                  <button
                    type="button"
                    onClick={() => onUsePrompt(p)}
                    className={cn(
                      'min-h-[40px] rounded-full border border-line bg-surface-0 px-3.5 text-left text-sm text-fg-1 transition-all duration-fast',
                      'hover:-translate-y-px hover:border-line-strong hover:text-fg-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/50',
                    )}
                  >
                    {p}
                  </button>
                </li>
              ))}
            </ul>
          </div>
        )}

        <div>
          <h4 className="mb-1.5 text-xs font-semibold uppercase tracking-eyebrow text-fg-3">What it can reach</h4>
          {reach.length ? (
            <ul className="list-disc space-y-1 pl-5 text-sm text-fg-1">
              {reach.map(r => <li key={r}>{r}</li>)}
            </ul>
          ) : (
            <p className="text-sm text-fg-1">Only this conversation — it has no tools, so it answers from its instructions.</p>
          )}
        </div>

        <div>
          <div className="mb-1.5 flex flex-wrap items-baseline gap-x-2">
            <h4 id={`${id}-instructions`} className="text-xs font-semibold uppercase tracking-eyebrow text-fg-3">Instructions</h4>
            <span className="text-xs text-fg-3">Read-only</span>
          </div>
          <p className="mb-2 text-xs text-fg-2">
            What {agent.name} is told before every conversation (its system prompt). {instructionsHome(agent)}
          </p>
          {instructions ? (
            <pre
              aria-labelledby={`${id}-instructions`}
              aria-readonly="true"
              tabIndex={0}
              data-testid="agent-instructions"
              className="max-h-72 overflow-y-auto whitespace-pre-wrap break-words rounded-md border border-line bg-surface-0 p-3 font-mono text-sm leading-relaxed text-fg-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/50"
            >
              {instructions}
            </pre>
          ) : error ? (
            <p className="text-sm text-fg-2">{error}</p>
          ) : detail ? (
            <p className="text-sm text-fg-2">This agent has no instructions to show.</p>
          ) : (
            <SkeletonText lines={3} />
          )}
        </div>

        {generated && (
          <p className="text-xs text-fg-3" data-testid="about-generated-note">
            {about.pending
              ? 'Parts of this About were written from the agent’s instructions and tools. An updated version is being written now.'
              : 'Parts of this About were written automatically from the agent’s instructions and tools, and are rewritten whenever the agent changes.'}
          </p>
        )}
      </div>
    </section>
  )
}
