/**
 * Who gets Google mode `search_and_read_only` (obj 902821): Gmail query search
 * and thread read, and nothing else. Builds on the drafts-only bot packs
 * (bot-session-scope.ts) and sits beside the per-service read toggle
 * (bot-google-read.ts, obj 902662).
 *
 * A card gets the mode only when ALL of these hold; anything else leaves the
 * card exactly as it was (its pack's mode):
 *
 *   bot        every scoped bot on the card has `gmailSearchRead: true` on its
 *              pack. That flag is a code constant, so a grant row can never
 *              name a bot the code does not already allow.
 *   connection the card's pack mode is `drafts_only` — the grant narrows a
 *              connection the owner already authorised for that bot; it never
 *              opens Google to a bot that had none.
 *   grant      an explicit grant names that bot, the card's workspace and ONE
 *              mailbox address (no wildcards).
 *   mailbox    the card owner's connected Google address IS that mailbox. The
 *              broker only ever reads the card owner's own connection, so a
 *              card owned by anyone else never matches.
 *
 * Grants are data, not code, so no mailbox address lives in the repository:
 *   settings row  `google_search_read_grants`
 *   or env        `CC_GOOGLE_SEARCH_READ_GRANTS`
 * each a JSON array of `{ "bot": "<slug>", "workspace": "<slug>", "mailbox": "<address>" }`.
 * Unset, empty or malformed means no grant (fail closed). No table, no migration.
 *
 * While a grant applies, that bot's cards in that workspace have NO draft tool:
 * the mode is read-only by design. Removing the grant restores `drafts_only`.
 */
import type Database from 'better-sqlite3'
import { packFor, type BotScope } from './bot-session-scope.js'

export const SEARCH_READ_SETTING = 'google_search_read_grants'
export const SEARCH_READ_ENV = 'CC_GOOGLE_SEARCH_READ_GRANTS'

export interface SearchReadGrant {
  bot: string
  workspace: string
  mailbox: string
}

const SLUG = /^[a-z0-9][a-z0-9_-]{0,63}$/
const MAILBOX = /^[^\s@<>*,;]+@[^\s@<>*,;]+\.[^\s@<>*,;]+$/

function norm(v: unknown): string {
  return typeof v === 'string' ? v.trim().toLowerCase() : ''
}

/** Parse one grants value. Anything that is not a clean `{bot, workspace, mailbox}` entry is dropped. */
export function parseSearchReadGrants(raw: string | null | undefined): SearchReadGrant[] {
  if (!raw || !raw.trim()) return []
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return []
  }
  if (!Array.isArray(parsed)) return []
  const out: SearchReadGrant[] = []
  for (const g of parsed) {
    if (!g || typeof g !== 'object') continue
    const bot = norm((g as Record<string, unknown>).bot)
    const workspace = norm((g as Record<string, unknown>).workspace)
    const mailbox = norm((g as Record<string, unknown>).mailbox)
    if (!SLUG.test(bot) || !SLUG.test(workspace) || !MAILBOX.test(mailbox)) continue
    out.push({ bot, workspace, mailbox })
  }
  return out
}

/** Every configured grant (settings row and env). Never throws. */
export function searchReadGrants(db: Database.Database, env: NodeJS.ProcessEnv = process.env): SearchReadGrant[] {
  let fromDb: SearchReadGrant[] = []
  try {
    const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(SEARCH_READ_SETTING) as { value: string } | undefined
    fromDb = parseSearchReadGrants(row?.value)
  } catch {
    fromDb = []
  }
  return [...fromDb, ...parseSearchReadGrants(env[SEARCH_READ_ENV])]
}

/**
 * True when this card's Google mode is `search_and_read_only`: see the rules at
 * the top of this file. `email` is the card owner's connected Google address.
 */
export function searchReadModeApplies(
  db: Database.Database,
  scope: BotScope | null,
  workspace: string | null | undefined,
  email: string | null | undefined,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (!scope || scope.google !== 'drafts_only' || scope.slugs.length === 0) return false
  const ws = norm(workspace)
  const mailbox = norm(email)
  if (!ws || !MAILBOX.test(mailbox)) return false
  if (!scope.slugs.every(s => packFor(s)?.gmailSearchRead === true)) return false
  const grants = searchReadGrants(db, env)
  if (!grants.length) return false
  return scope.slugs.every(s => grants.some(g => g.bot === s.toLowerCase() && g.workspace === ws && g.mailbox === mailbox))
}
