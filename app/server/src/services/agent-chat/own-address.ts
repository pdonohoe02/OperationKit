/**
 * The reader's own connected address, put back on READ (obj 902641, 902648).
 *
 * The write scrubber masks every known secrets-store value in a stored chat row,
 * and a login email saved there (`EMAILGUARD_EMAIL`) can be the chatting
 * person's own connected Google address. The person then read
 * "[REDACTED:EMAILGUARD_EMAIL]" where their own address belonged.
 *
 * Every reader of ONE PERSON'S OWN chat text (the message list, the sidebar
 * preview, a reply thread's quoted parent) calls `unmaskOwn` with that person's
 * id. The rule itself is `restoreOwnAddresses` (secret-redaction.ts); nothing
 * here decides what may be restored. Stored rows are never changed. Do NOT call
 * this for text more than one person reads (decisions, loops, card text).
 */
import { getDb } from '../../db/index.js'
import { restoreOwnAddresses } from '../secret-redaction.js'

function ownAddressesOf(userId: number): string[] {
  try {
    const r = getDb()
      .prepare('SELECT u.email AS email, g.google_email AS google_email FROM users u LEFT JOIN user_google_connections g ON g.user_id = u.id WHERE u.id = ?')
      .get(userId) as { email: string | null; google_email: string | null } | undefined
    return [r?.google_email, r?.email].filter((x): x is string => !!x)
  } catch {
    return []
  }
}

/** `text` as its own person reads it: only a marker for THEIR address is put back. */
export function unmaskOwn(text: string, userId: unknown): string {
  if (!text.includes('[REDACTED:')) return text
  return restoreOwnAddresses(text, ownAddressesOf(Number(userId)))
}
