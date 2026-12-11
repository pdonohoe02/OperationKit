/**
 * What an UNSTICK wake may never do (obj 902669).
 *
 * An unstick wake is the loop's owner (or fallback) bot woken because the loop is
 * stuck, by the sweep or by a person pressing Unstick. It is the bot, never the
 * person: pressing Unstick approves nothing. So in that turn the tools that carry
 * out an approval are refused outright, whatever grant, switch or Full access the
 * bot has in an ordinary chat: merging a pull request, deploying, and the operator
 * tools around them. A bot has no tool that answers a decision or that closes,
 * drops or reopens a loop at all (those are a person in the browser), and the
 * tests in `services/loops/unstick-wake-walls.test.ts` hold all of it in place.
 *
 * Pure: no DB, no imports. `runChatTool` (services/agent-chat/tools.ts) calls
 * `unstickWakeToolRefusal` first when `ctx.cardWake.unstick` is set.
 */

/** Chat tools that merge, deploy, migrate or change production: refused in an unstick wake. */
export const UNSTICK_WAKE_REFUSED_TOOLS: ReadonlySet<string> = new Set([
  // merges
  'merge_approved_pr', 'dev_merge_pr', 'dev_merge_repo_pr',
  // deploys (a deploy is also how a database migration reaches production)
  'dev_deploy', 'deploy_on_owner_word',
  // the operator tools around them
  'dev_close_card', 'dev_refresh_pr_ci', 'cloudflare_access', 'cloudflare_dns', 'cloudflare_run',
])

/** Names a bot tool must never have in an unstick wake: answering a decision, ending a loop. */
export const UNSTICK_WAKE_FORBIDDEN_TOOL_RE = /^(answer_decision|decide_decision|approve_decision|close_loop|drop_loop|reopen_loop|send_back_loop)$/

export function unstickWakeToolRefusal(fnName: string): string | null {
  if (UNSTICK_WAKE_REFUSED_TOOLS.has(fnName) || UNSTICK_WAKE_FORBIDDEN_TOOL_RE.test(fnName)) {
    return `"${fnName}" is not available in an unstick wake. Being woken to unstick a loop approves nothing: no merge, deploy, migration or decision, and it cannot close or drop the loop. If the loop needs one of those, raise a decision on the loop and end the wake.`
  }
  return null
}

/** The rules of an unstick wake, one line each (rendered by `cardWakeRules`). */
export function unstickWakeRuleLines(p: { ref: string; person: string }): string[] {
  return [
    `This is an UNSTICK wake: loop ${p.ref} is stuck and you were woken to get it across the finish line. Read its goal, cards, open decisions and the stuck reason below, then check the real state of each card and pull request before you act.`,
    'End this wake with exactly ONE of these four: (1) complete_loop, when the goal is met, with a summary and one outcome line per part of the goal with its evidence (card numbers, PR links); (2) file the next card with loop_id (or restart a linked card), when work is left; (3) raise a decision on the loop, only for a real owner decision (money, legal, product direction, a credential only they hold, an irreversible action, a deploy they approve); (4) handoff_loop to a bot better placed to finish it.',
    'Your final answer is the ONE loop update: say which of the four you did and why, in a few plain lines. A wake that ends with none of the four leaves the loop stuck, and it is then passed to another bot.',
    `This wake is you, never ${p.person}: it cannot approve a merge, a deploy, a migration or a decision, and you cannot close, drop or reopen the loop. Merge and deploy tools are refused in this turn; if the loop needs one of those, that is outcome (3).`,
  ]
}
