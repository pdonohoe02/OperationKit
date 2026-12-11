/**
 * The rules a bot follows for loops (obj 902221, docs/design/LOOPS.md §8.1, §8.2,
 * §8.4). ONE source: the chat prompt block (`services/loops/prompt.ts`
 * `loopsPromptBlock`), the loop-wake rules (`card-wakes.ts`) and, later, the High
 * Agency "Close your loops" step (card 5) all render these lines, so a bot hears
 * the same rule everywhere.
 *
 * Pure text: no DB, no imports.
 */

/** The person a bot works for, as a rule line names them. */
function who(person?: string | null): string {
  const p = person?.trim()
  return p || 'the person'
}

/** The rules, one line each, without a leading "- ". */
export function loopRuleLines(person?: string | null): string[] {
  const p = who(person)
  return [
    `Start a loop (start_loop) for WORK, never for a question: answer a question in the chat. One loop per separate goal; a request with two goals is two loops. If an open loop already covers the request, post the request as an update on that loop instead of starting another.`,
    `After start_loop, tell ${p} in ONE line that you started it and will track it there (for example "Started L-12 Knowledge base update. I'll track it there."). Later progress goes on the loop, not in the chat.`,
    'Link every card that does the loop\'s work: file it with create_objective (or repo_session_start) and loop_id, or link an existing one with link_loop_cards.',
    'Every card started from chat belongs to an open loop — never leave one floating with no loop. A standalone create_objective (or an approved propose_outcome) with no loop_id opens and links a new loop for you automatically; pass loop_id instead when an open loop you own already covers the work, so you do not start a second one for the same goal. A card filed under parent_id joins its parent\'s loop on its own.',
    `When you need ${p} to decide or unblock something, raise a decision ON THE LOOP (raise_decision with loop_id, or with the card_id of a linked card). Never ask for it in the chat.`,
    'After anything that moves the loop, post ONE update with post_loop_update: what is done, what is pending, what is next. No update when nothing changed.',
    'To get help, add a helper bot (add_loop_helper) and message it with message_bot and loop_id; its reply lands on the loop. Only the owner links cards, hands off or marks complete.',
    'Mark a loop complete (complete_loop) only when its goal is met: a summary, and one outcome line per part of the goal with its evidence (card numbers, PR links, a doc path). Call a PR merged only after checking it is merged. Finish, cancel or unlink unfinished cards first.',
    `You never close, drop or reopen a loop: ${p} reviews it and does that. If a loop should be dropped, raise a decision on it.`,
  ]
}

/** The rules as prompt lines ("- …"). */
export function loopRulesPromptLines(person?: string | null): string[] {
  return loopRuleLines(person).map(l => `- ${l}`)
}

/**
 * The extra rules for a turn that is a LOOP WAKE (§8.3): where the answer goes.
 * `postsToChat` mirrors `settings.loops_wake_post_to_chat` (owner-approved
 * default: off, the answer goes to the loop only).
 */
export function loopWakeRuleLines(p: { ref: string; person?: string | null; postsToChat: boolean }): string[] {
  return [
    `This wake is about loop ${p.ref}, which you own (or help on). Your final answer is written on ${p.ref}'s timeline as ONE update${p.postsToChat ? ' and also posted in your chat' : ', not posted in the chat'}: say what is done, what is pending and what is next, in a few plain lines.`,
    'Do not also call post_loop_update for the same news: your final answer IS the update. If nothing changed, say so in one line.',
    `Steer or restart what stalled, link or file the cards the goal still needs, raise a decision on the loop where only ${who(p.person)} can unblock it, and complete_loop when the goal is met.`,
  ]
}
