// The bot chat's panels and their URLs (obj 902441). Pure, so the URL rules
// and the chip text are tested without rendering.
//
// Since obj 902441 a bot's page is ONE conversation. Its header is the only
// control strip; everything else is a panel you open from it:
//   - Work  (?view=loops | work | activity): the bot's loops, runs (cards) and
//           High Agency activity. A drawer from 1280px, a full-screen sheet
//           with Back below that (the Feed's drill-in pattern, obj 902414).
//   - Settings (?view=setup; ?view=settings is an alias): the bot's settings, from the ⋯ menu.
//   - a side thread (?thread=<id>, or ?thread=card-wakes for the bot's pinned
//           "Card wakes" thread): the thread pane.
// The two tab rows (Chat / Loops / Runs / Setup, and Main / Card wakes / side
// threads) are gone. Their old links still land in the right place:
// legacyBotChatParams() rewrites them to the canonical params above.

/** Which view of a bot's page is open. `chat` = no panel. */
export type BotView = 'chat' | 'work' | 'activity' | 'loops' | 'setup'
export const BOT_VIEWS: readonly BotView[] = ['chat', 'work', 'activity', 'loops', 'setup']

/** The three tabs of the Work panel (`work` is shown as "Runs"). */
export type WorkView = 'loops' | 'work' | 'activity'
export const WORK_VIEWS: readonly WorkView[] = ['loops', 'work', 'activity']
export const isWorkView = (v: BotView): v is WorkView => (WORK_VIEWS as readonly string[]).includes(v)

/** The server's title for a bot's pinned card-wake thread (card-wakes.ts CARD_WAKES_THREAD_TITLE). */
export const CARD_WAKES_THREAD_TITLE = 'Card wakes'
/** `?thread=card-wakes`: the bot's Card wakes thread, whatever its id is for this person. */
export const CARD_WAKES_THREAD_PARAM = 'card-wakes'

export const VIEW_PARAM = 'view'
export const THREAD_PARAM = 'thread'
/** obj 902802: the open reply thread's PARENT MESSAGE id, so Back and reload keep it open. */
export const REPLY_PARAM = 'reply'

/** What `?thread=` asks for: a side thread id, the Card wakes thread, or nothing. */
export type ThreadSelection = number | typeof CARD_WAKES_THREAD_PARAM | null

const LEGACY_TAB: Record<string, { view?: BotView; thread?: string; drop?: true }> = {
  chat: { drop: true },
  main: { drop: true },
  loops: { view: 'loops' },
  runs: { view: 'work' },
  work: { view: 'work' },
  cards: { view: 'work' },
  activity: { view: 'activity' },
  setup: { view: 'setup' },
  settings: { view: 'setup' },
  'card-wakes': { thread: CARD_WAKES_THREAD_PARAM },
  card_wakes: { thread: CARD_WAKES_THREAD_PARAM },
  cardwakes: { thread: CARD_WAKES_THREAD_PARAM },
  wakes: { thread: CARD_WAKES_THREAD_PARAM },
}

const positiveId = (v: string | null): number | null => {
  if (!v || !/^\d+$/.test(v.trim())) return null
  const n = Number(v)
  return Number.isSafeInteger(n) && n > 0 ? n : null
}

/**
 * Old bot-page links, rewritten to the canonical params. Returns null when the
 * params are already canonical (nothing to do).
 *   ?tab=loops → ?view=loops      ?tab=runs → ?view=work      ?tab=setup → ?view=setup
 *   ?tab=activity → ?view=activity                             ?tab=chat → (nothing)
 *   ?tab=card-wakes, ?card_wakes=1, ?view=card-wakes → ?thread=card-wakes
 *   ?tab=<side thread id>, ?thread_id=<id>, ?lane=<id> → ?thread=<id>
 *   ?view=runs → ?view=work       ?view=chat → (nothing)
 * Every other param (?prompt=, ?bot_thread=, …) is kept as it is.
 */
export function legacyBotChatParams(params: URLSearchParams): URLSearchParams | null {
  const next = new URLSearchParams(params)
  let changed = false
  const setThread = (t: string) => {
    if (!next.get(THREAD_PARAM)) next.set(THREAD_PARAM, t)
  }
  const tab = next.get('tab')
  if (tab !== null) {
    next.delete('tab')
    changed = true
    const key = tab.trim().toLowerCase()
    const hit = LEGACY_TAB[key]
    const id = positiveId(key)
    if (hit?.view && !next.get(VIEW_PARAM)) next.set(VIEW_PARAM, hit.view)
    else if (hit?.thread) setThread(hit.thread)
    else if (id) setThread(String(id))
  }
  for (const alias of ['thread_id', 'lane']) {
    const v = next.get(alias)
    if (v === null) continue
    next.delete(alias)
    changed = true
    const id = positiveId(v)
    if (id) setThread(String(id))
  }
  const wakes = next.get('card_wakes')
  if (wakes !== null) {
    next.delete('card_wakes')
    changed = true
    if (wakes !== '0' && wakes !== 'false') setThread(CARD_WAKES_THREAD_PARAM)
  }
  const view = next.get(VIEW_PARAM)
  if (view !== null) {
    const key = view.trim().toLowerCase()
    if (key === 'runs' || key === 'cards') {
      next.set(VIEW_PARAM, 'work')
      changed = true
    } else if (key === 'chat' || key === 'main') {
      next.delete(VIEW_PARAM)
      changed = true
    } else if (LEGACY_TAB[key]?.thread) {
      next.delete(VIEW_PARAM)
      setThread(CARD_WAKES_THREAD_PARAM)
      changed = true
    } else if (key === 'settings') {
      next.set(VIEW_PARAM, 'setup')
      changed = true
    }
  }
  const thread = next.get(THREAD_PARAM)
  if (thread !== null && thread.trim().toLowerCase() !== thread) {
    next.set(THREAD_PARAM, thread.trim().toLowerCase())
    changed = true
  }
  return changed ? next : null
}

/** The open view, from canonical params (an unknown value = the chat). */
export function botViewFromParams(params: URLSearchParams): BotView {
  const v = params.get(VIEW_PARAM)
  return BOT_VIEWS.includes(v as BotView) ? (v as BotView) : 'chat'
}

/** The side thread `?thread=` names, from canonical params. */
export function threadFromParams(params: URLSearchParams): ThreadSelection {
  const v = params.get(THREAD_PARAM)
  if (v === null) return null
  if (v.trim().toLowerCase() === CARD_WAKES_THREAD_PARAM) return CARD_WAKES_THREAD_PARAM
  return positiveId(v)
}

/** The open reply thread's parent message id from `?reply=`, from canonical params. */
export function replyFromParams(params: URLSearchParams): number | null {
  return positiveId(params.get(REPLY_PARAM))
}

/** The bot's pinned Card wakes thread among its side threads, if it has one. */
export function findCardWakesThread<T extends { id: number; title: string; pinned?: boolean }>(threads: readonly T[]): T | null {
  const hits = threads.filter(t => t.title === CARD_WAKES_THREAD_TITLE)
  return hits.find(t => t.pinned) ?? hits[0] ?? null
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`

/**
 * The header's Work chip: "4 loops · 6 runs" from the live counts. Loops are
 * named only while loops are on (`loops` defined); "Work" until a count is known.
 */
export function workChipLabel(loops: number | undefined, runs: number | undefined): string {
  const parts: string[] = []
  if (typeof loops === 'number') parts.push(plural(loops, 'loop', 'loops'))
  if (typeof runs === 'number') parts.push(plural(runs, 'run', 'runs'))
  return parts.length ? parts.join(' · ') : 'Work'
}

/** The Needs-you chip's words. */
export function needsYouChipLabel(n: number): string {
  return `${n} need${n === 1 ? 's' : ''} you`
}
