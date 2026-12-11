import type { BotView, ThreadSelection } from './bot-chat-panels'
import type { ChatAgentInfo } from './types'

export const OPEN_CARD = new Set(['planning', 'queue', 'working', 'ai_review'])

export function suggestionsFor(a: ChatAgentInfo): string[] {
  // The server's resolved About (obj 900747): the file's own prompts, else ones
  // generated from the bot's instructions and tools.
  if (a.about?.example_prompts?.length) return a.about.example_prompts
  // A bot file that lists its own example prompts (obj 900672) knows best.
  if (a.example_prompts?.length) return a.example_prompts
  const has = (t: string) => a.tools.includes(t)
  // The demo knows its made-up people; a real agent gets generic openers.
  if (a.source === 'demo') {
    return [
      ...(has('email') ? ["What's in my inbox?", 'Reply to Priya'] : []),
      ...(has('calendar') ? ['Move the meeting with Priya to Friday'] : []),
      ...(has('create_objective') ? ['Prepare a website quote for Elena'] : []),
    ].slice(0, 4)
  }
  return [
    ...(has('email') ? ['What needs a reply today?'] : []),
    ...(has('calendar') ? ["What's on my calendar this week?"] : []),
    ...(has('search') ? ['What do my notes say about this week?'] : []),
    ...(has('create_objective') ? ['Put a task on the board for the team'] : []),
  ].slice(0, 3)
}

/**
 * The Bots page fills the viewport; only its inner lists scroll (obj 901252).
 * Root and every scroller below it are `relative`, and root clips with
 * `overflow-clip` (not a scroll container that focus()/scrollIntoView() moves).
 */
export const CHAT_PAGE_ROOT_CLASS = 'relative flex h-full min-h-0 overflow-clip bg-surface-0'

/** Wide screens (obj 902375): the bot list hidden beside an open chat, one per browser. */
export const BOT_LIST_COLLAPSED_KEY = 'cc-bot-list-collapsed'

export function readBotListCollapsed(): boolean {
  try {
    return window.localStorage.getItem(BOT_LIST_COLLAPSED_KEY) === '1'
  } catch {
    return false
  }
}

const MODEL_WORDS: Record<string, string> = { gpt: 'GPT', ai: 'AI', llama: 'Llama', o1: 'o1', o3: 'o3', o4: 'o4' }

/**
 * A friendly model name for display: "claude-opus-5-5" → "Claude Opus 5.5",
 * "claude-sonnet-4-20250514" → "Claude Sonnet 4". The raw id stays in a tooltip.
 */
export function friendlyModelName(id: string): string {
  const parts = id.replace(/[-_]\d{8}$/, '').split(/[-_/\s]+/).filter(Boolean)
  const out: string[] = []
  for (const p of parts) {
    const prev = out[out.length - 1]
    if (/^\d+$/.test(p) && prev && /^\d+(\.\d+)*$/.test(prev)) {
      out[out.length - 1] = `${prev}.${p}`
    } else {
      const lower = p.toLowerCase()
      out.push(MODEL_WORDS[lower] ?? (/^[a-z]/.test(p) ? p.charAt(0).toUpperCase() + p.slice(1) : p))
    }
  }
  return out.join(' ') || id
}

/** What the page asks the URL for: open a panel / side thread, or close it (null). */
export type PanelRequest = { view?: BotView; thread?: ThreadSelection } | null

/** The thread pane: a drawer from 1280px, the whole bot page with Back below it. */
export const THREAD_PANE_CLASS = 'absolute inset-0 z-20 xl:static xl:z-auto xl:w-[400px] xl:shrink-0 xl:border-l xl:border-line'

/** How many bots the page warms at idle once the list is on screen (obj 900865). */
export const IDLE_PREFETCH_BOTS = 6

/** Tallest the chat composer grows before it scrolls inside (matches `max-h-60`). */
export const COMPOSER_MAX_PX = 240
/** On a phone: N lines of 24px text plus the box's padding (20px) and border (2px) (obj 901376). */
export const composerPhoneMax = (lines: number) => lines * 24 + 22
/** A list this close to its end counts as "at the newest message". */
export const STICK_TO_END_PX = 48
/** While a bot-to-bot reply is awaited: re-read the lane this often, at most this many times (~5 min). */
export const BOT_REPLY_POLL_MS = 5000
/** obj 900949: while the bot works through a lane on its own (a queue), re-read the lane this often. */
export const TURN_POLL_MS = 2000
/** obj 901392: how often a lane with a follow-up waiting is re-read. */
export const FOLLOWUP_POLL_MS = 10_000
/** obj 902646: after the server says a bot message landed, wait this long (several land together) before re-reading the main chat for thread activity. */
export const THREAD_ACTIVITY_PUSH_DEBOUNCE_MS = 400
/** obj 902646: the backstop for that push while the chat is open and visible. */
export const THREAD_ACTIVITY_POLL_MS = 30_000
export const BOT_REPLY_MAX_POLLS = 60
export const BOT_REPLY_WINDOW_MS = 15 * 60_000
/** How long a touch is held on a message before its action menu opens (shorter than OS ~500ms callout). */
export const LONG_PRESS_MS = 450
/** Maximum finger drift (px) allowed during a long-press before cancelling as a scroll. */
export const LONG_PRESS_MOVE_PX = 10

/** A server timestamp (SQLite 'YYYY-MM-DD HH:MM:SS' UTC or ISO) as epoch ms; 0 if unreadable. */
export function sentAt(iso: string): number {
  const t = new Date(iso.includes('T') ? iso : `${iso.replace(' ', 'T')}Z`).getTime()
  return Number.isNaN(t) ? 0 : t
}
