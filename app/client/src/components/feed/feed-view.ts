import type { LoopDisplayStatus } from '@operationkit/shared'
import type { ChipTone } from '../ui'
import { ago } from '../agent-chat/BotLiveStatus'
import type { FeedGroup, PagedFeedItem, PinnedFeedItem } from './feed-api'

/* Pure view rules for the Feed page (obj 902316). No React, so tests read them
   directly. Operator's colours: Needs you is ORANGE (sig-needs), Ready for review is
   VIOLET (sig-review); working rides the accent; closed is calm. */

export const FEED_CHIP: Record<LoopDisplayStatus, { tone: ChipTone; label: string }> = {
  needs_you: { tone: 'needs', label: 'Needs you' },
  review: { tone: 'review', label: 'Ready for review' },
  working: { tone: 'working', label: 'Working' },
  stuck: { tone: 'bad', label: 'Stuck' },
  closed: { tone: 'ok', label: 'Closed' },
  dropped: { tone: 'neutral', label: 'Dropped' },
}

/** The heading over each part of the paged list. */
export const FEED_GROUP_LABEL: Record<FeedGroup, string> = {
  active: 'Open',
  review: 'Ready to close',
  closed: 'Closed',
}

/** "1 card", "3 cards", "No cards yet". */
export function cardsText(total: number): string {
  if (total <= 0) return 'No cards yet'
  return `${total} card${total === 1 ? '' : 's'}`
}

function firstLine(text: string | null | undefined, max = 60): string | null {
  const line = (text ?? '').split('\n').map(s => s.trim()).find(Boolean)
  if (!line) return null
  return line.length > max ? `${line.slice(0, max - 1)}…` : line
}

/** When the loop was last worked on (what the list is sorted by). */
export function lastWorkedAt(l: Pick<PagedFeedItem, 'last_activity_at' | 'created_at'>): string {
  return l.last_activity_at ?? l.created_at
}

/** What happened last, in a few words: "marked it complete", "waiting on you", "last: opened PR #998". */
export function lastActionText(l: Pick<PagedFeedItem, 'display_status' | 'latest_update' | 'stuck_reason'> & Partial<Pick<PagedFeedItem, 'needs_person_reason'>>): string | null {
  switch (l.display_status) {
    case 'review': return 'marked it complete'
    // obj 902669: no bot could get it moving, so it waits on a person.
    case 'needs_you': return l.needs_person_reason ? 'the bots could not unstick it' : 'waiting on you'
    case 'stuck': return l.stuck_reason ? `stuck: ${firstLine(l.stuck_reason, 50)}` : 'stuck'
    case 'closed': return 'closed'
    case 'dropped': return 'dropped'
    default: {
      const update = firstLine(l.latest_update?.body)
      return update ? `last: ${update}` : null
    }
  }
}

/**
 * obj 902432: "1 card bots handling" — a hiccup the bots are sorting out (the
 * reviewer could not check it, a review retry, the owner bot's own review). It
 * is shown on the row so it is visible without asking anyone; it never makes
 * the row read Needs you. Null when there is none.
 */
export function botsHandlingText(c: Partial<Pick<PagedFeedItem['card_counts'], 'bots_handling'>> | null | undefined): string | null {
  const n = c?.bots_handling ?? 0
  return n > 0 ? `${n} card${n === 1 ? '' : 's'} bots handling` : null
}

/** One row's meta line: bot · cards · bots handling · last action · time (parts joined by the row). */
export function feedMeta(l: PagedFeedItem, botName: string, now = Date.now()): string[] {
  return [botName, cardsText(l.card_counts.total), botsHandlingText(l.card_counts), lastActionText(l), ago(lastWorkedAt(l), now)].filter((x): x is string => !!x)
}

/** A pinned loop's ask, in words. */
export function pinnedAsk(l: Pick<PinnedFeedItem, 'decision' | 'open_decisions'>): string {
  if (l.decision) return l.decision.question
  return l.open_decisions === 1 ? 'A decision is waiting on a card you cannot open' : `${l.open_decisions} decisions are waiting on cards you cannot open`
}

/** The pinned section's heading count text: "3 loops need a decision". */
export function pinnedSummary(total: number): string {
  return total === 1 ? '1 loop needs a decision' : `${total} loops need a decision`
}

/**
 * obj 902669: the line under a Feed row that can be unstuck, beside its Unstick
 * button. A Stuck loop says why it is stuck (and that its bot was already
 * woken, when it was); a loop no bot could take says why it needs a person.
 * Null = the row gets no Unstick strip.
 */
export function unstickNote(l: Pick<PagedFeedItem, 'state' | 'display_status' | 'stuck_reason'> & Partial<Pick<PagedFeedItem, 'can_unstick' | 'needs_person_reason' | 'unstick_stage'>>, botName: string): string | null {
  if (!l.can_unstick || l.state !== 'open') return null
  if (l.needs_person_reason) return `Needs you: ${l.needs_person_reason}`
  if (l.display_status !== 'stuck') return null
  const why = l.stuck_reason ? `Stuck: ${l.stuck_reason}.` : 'Stuck.'
  return l.unstick_stage === 'owner' || l.unstick_stage === 'fallback' ? `${why} ${botName} was woken to unstick it.` : why
}

/**
 * obj 902670: the line over the Feed for decisions on the Needs you badge that
 * no loop row shows: "1 decision is not on an open loop". Null at zero (no line).
 */
export function outsideDecisionsText(count: number): string | null {
  if (!(count > 0)) return null
  return count === 1 ? '1 decision is not on an open loop' : `${count} decisions are not on an open loop`
}

/**
 * obj 902670: a pinned row shows its newest decision; when the loop holds more
 * that this person can answer, the meta line says how many ("3 decisions"), so
 * the rows plus the "not on an open loop" line add up to the Needs you badge.
 * Null at one or none.
 */
export function rowDecisionsText(openDecisions: number): string | null {
  return openDecisions > 1 ? `${openDecisions} decisions` : null
}
