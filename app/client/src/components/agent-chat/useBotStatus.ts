import type { BotStatusResponse } from '@operationkit/shared'
import { isBotStatusResponse, NEEDS_YOU_POLL_MS, useBotStatusStore } from '../decisions/needsYouStore'

/** How often the sidebar live lines re-read while the page is visible. */
export const BOT_STATUS_POLL_MS = NEEDS_YOU_POLL_MS

export { isBotStatusResponse }

/**
 * Every bot's live line + status dot and the "Needs you" count across bots
 * (obj 900947), from GET /api/agent-chat/bot-status. ADDITIVE like the rest of
 * the sidebar: if the read fails the rows render exactly as before.
 *
 * Since obj 902546 it reads the ONE Needs you store (needsYouStore.ts), the
 * same source as the top-nav badge: a decision answered in this tab leaves
 * every bot count at once, and the server's `decisions_changed` ping, a bot
 * chat post (`agent_chat_unread`), focus and a 30 s poll re-read it.
 */
export function useBotStatus(workspace?: string | null): { status: BotStatusResponse | null; refresh: () => Promise<void> } {
  return useBotStatusStore({ workspace, pollMs: BOT_STATUS_POLL_MS })
}
