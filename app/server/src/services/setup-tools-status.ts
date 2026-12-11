/**
 * Setup → Tools health check (obj 902599).
 *
 * A fresh install's built-in chat bots must be able to do the basic things out
 * of the box: read a public web page, search the web, and (for the setup bot)
 * read and apply branding after an admin confirms. This module reports, for each
 * built-in bot, which of those tools it has right now (its file + any bot-page
 * override), what a one-click "Turn on" would add (tools that need no key), and
 * which key web search still needs, by NAME only. It is read by the Setup page
 * (`GET /api/admin/setup-status`) and the setup bot's `setup_status` tool, so
 * both say the same thing.
 *
 * "Turn on" never overrides an admin's choice silently: it is a click, it only
 * ADDS the missing tools to the bot's own bot-page tool list (an install whose
 * bot has no override already gets them from the shipped file).
 */
import { builtinsEnabled, loadChatAgents, type ChatAgent } from './agent-chat/agent-defs.js'
import { allBotConfigs, applyBotConfig, getBotConfig, setBotConfig } from './agent-chat/bot-config.js'
import { effectiveTools } from './agent-chat/tool-types.js'
import { webSearchStatus } from './agent-chat/web-tools.js'
import { getDb } from '../db/index.js'
import { recordSettingChange } from '../lib/setting-changes.js'

/** The setup bot: the one built-in that gets the admin setup tools by default. */
export const SETUP_BOT_SLUG = 'operation-kit-dev'

/** Tools every built-in bot ships with, and that need no key to work. */
export const BUILTIN_WEB_TOOLS = ['web_fetch', 'web_search'] as const

/** The keys any one of which switches web search on (Settings → Secrets), in the order they are tried. */
export const WEB_SEARCH_KEYS = ['TAVILY_API_KEY', 'BRAVE_SEARCH_API_KEY', 'FIRECRAWL_API_KEY', 'EXA_API_KEY', 'SERPER_API_KEY', 'SEARXNG_URL'] as const

/**
 * The browser tool (obj 902618): a real, sandboxed browser in the card-browser
 * container that a fresh install starts with no setup. Every built-in bot ships
 * it in its file; `all` never grants it, so it is listed by name.
 */
export const BUILTIN_BROWSER_TOOL = 'card_browser'

/** The tools a built-in bot should have on a healthy install. */
export function expectedToolsFor(slug: string): string[] {
  const base = [...BUILTIN_WEB_TOOLS, BUILTIN_BROWSER_TOOL]
  return slug === SETUP_BOT_SLUG ? [...base, 'setup'] : base
}

export interface BotToolsHealth {
  slug: string
  name: string
  web_fetch: boolean
  web_search: boolean
  /** The sandboxed browser (screenshots), obj 902618. */
  card_browser: boolean
  /** null = not expected on this bot. */
  setup: boolean | null
  /** Connectors and integrations the bot lists (email, calendar, mcp); informational. */
  connectors: string[]
  /** An admin set this bot's tools on its bot page. */
  overridden: boolean
  /** What "Turn on" adds: expected tools it is missing (none needs a key). */
  missing: string[]
}

export interface ToolsHealth {
  bots: BotToolsHealth[]
  web_search: { available: boolean; backends: string[]; keys: readonly string[] }
  /** Every built-in bot has every keyless tool it should have. */
  done: boolean
}

function builtinBots(env: NodeJS.ProcessEnv): ChatAgent[] {
  if (!builtinsEnabled(env)) return []
  const loaded = loadChatAgents({ env, includeBuiltins: true })
  let configs = new Map<string, ReturnType<typeof getBotConfig>>()
  try { configs = allBotConfigs() } catch { /* no table yet: every bot is its file */ }
  return loaded.agents.filter(a => a.source === 'builtin').map(a => applyBotConfig(a, configs.get(a.slug)))
}

export function toolsHealth(env: NodeJS.ProcessEnv = process.env): ToolsHealth {
  const bots = builtinBots(env).map((a): BotToolsHealth => {
    const have = new Set(effectiveTools(a))
    const expected = expectedToolsFor(a.slug)
    return {
      slug: a.slug,
      name: a.name,
      web_fetch: have.has('web_fetch'),
      web_search: have.has('web_search'),
      card_browser: have.has(BUILTIN_BROWSER_TOOL),
      setup: expected.includes('setup') ? have.has('setup') : null,
      connectors: ['email', 'calendar', 'mcp'].filter(t => have.has(t)),
      overridden: !!a.config,
      missing: expected.filter(t => !have.has(t)),
    }
  })
  const search = webSearchStatus(env)
  return {
    bots,
    web_search: { available: search.available, backends: search.backends, keys: WEB_SEARCH_KEYS },
    done: bots.every(b => b.missing.length === 0),
  }
}

export class ToolsHealthError extends Error {
  readonly status = 404
}

/**
 * "Turn on" for one built-in bot: add its missing keyless tools to its bot-page
 * tool list. A bot with no override already has them from its file; one with an
 * admin's list keeps every tool on it and gains only the missing ones.
 */
export function turnOnBuiltinTools(slug: string, actor: string, env: NodeJS.ProcessEnv = process.env): BotToolsHealth {
  const bot = builtinBots(env).find(b => b.slug === slug)
  if (!bot) throw new ToolsHealthError(`No built-in bot called "${slug}".`)
  const before = toolsHealth(env).bots.find(b => b.slug === slug)!
  if (before.missing.length) {
    const cfg = getBotConfig(slug)
    const base = cfg?.tools ?? bot.file_defaults?.tools ?? bot.tools
    const next = [...new Set([...base.filter(t => t !== 'all' && t !== '*'), ...before.missing])]
    setBotConfig(slug, { tools: next }, actor)
    try {
      recordSettingChange(getDb(), { key: `bot_tools:${slug}`, oldValue: JSON.stringify(cfg?.tools ?? null), newValue: JSON.stringify(next), actor, via: 'POST /api/admin/setup/tools/enable', reason: `Setup → Tools: turned on ${before.missing.join(', ')}` })
    } catch { /* the change itself stands */ }
  }
  return toolsHealth(env).bots.find(b => b.slug === slug)!
}
