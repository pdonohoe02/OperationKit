/**
 * Host wiring for "Completed (FYI)" (obj 902832): the per-card "shipped
 * nothing" check `completeLoop` asks for, read from the real transcripts.
 */
import type Database from 'better-sqlite3'
import { cardShippedNothing } from '../readonly-auto-close.js'
import { hostReadOnlyAutoCloseDeps } from '../readonly-auto-close-host.js'

export function hostCardShippedNothing(db: Database.Database): (cardId: number) => boolean {
  return cardId => cardShippedNothing(db, cardId, hostReadOnlyAutoCloseDeps)
}

/** What the owner bot is told after a completion, by where the loop landed. */
export function completionNote(ref: string, state: string): string {
  return state === 'closed'
    ? `${ref} is completed as FYI: it is archived in the Feed and nobody has to close it. A person can still reopen it.`
    : `${ref} is now waiting for a person to review and close it. You cannot close it yourself.`
}
