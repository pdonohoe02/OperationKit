/**
 * Needs you is for real decisions only (obj 902432).
 *
 * Operator's rule, approved after card #902416: a person is asked only for a REAL
 * decision. Everything else a bot can sort out itself shows in Feed as "bots
 * handling", visible but never an ask.
 *
 *   Real decisions (never hidden):   money · legal · direction · a sign-in only
 *                                     the person can do · a destructive step ·
 *                                     a deploy
 *   Bots handling (never an ask):    the reviewer could not check the work, a
 *                                     review retry, the owner bot's own review of
 *                                     its card, a CI-cost / push-batch warning
 *
 * This file is the ONE rule for an ASK (a decision row's briefing text).
 * The card-side half (a review stage that waits on a person vs. one the bots
 * handle) is `reviewHandledByBots` in `bot-work.ts`, next to the review-stage
 * rule it builds on, and uses the kinds defined here. Every surface that says
 * "this needs you" reads one of the two: the Needs you stack and its count
 * (decision-queue.ts, through the `cc_person_ask` SQL function registered by
 * services/decisions.ts), the Feed's pinned loops and loop status, the Bots page
 * "Needs you" count and the attention brief.
 *
 * The direction of every tie is fixed so that a real decision is never dropped:
 *   1. any real-decision signal wins, even in text that also names a hiccup
 *      ("the reviewer could not verify it — and the fix needs a deploy");
 *   2. only then does a known hiccup marker make it "bots handling";
 *   3. an ask that names neither is a real decision (direction: a choice
 *      between approaches) — an unknown ask is shown, never guessed away.
 */

/** The six kinds of decision that belong in Needs you. */
export const REAL_DECISION_KINDS = ['money', 'legal', 'direction', 'sign_in', 'destructive', 'deploy'] as const
export type RealDecisionKind = (typeof REAL_DECISION_KINDS)[number]

export const REAL_DECISION_LABELS: Record<RealDecisionKind, string> = {
  money: 'Money',
  legal: 'Legal',
  direction: 'Direction',
  sign_in: 'A sign-in only you can do',
  destructive: 'A destructive step',
  deploy: 'A deploy',
}

/** What bots handle without asking. Shown in Feed as "bots handling". */
export const BOTS_HANDLING_KINDS = ['reviewer_unverifiable', 'review_retry', 'owner_bot_review', 'ci_cost_warning', 'briefing_pending'] as const
export type BotsHandlingKind = (typeof BOTS_HANDLING_KINDS)[number]

export const BOTS_HANDLING_LABELS: Record<BotsHandlingKind, string> = {
  reviewer_unverifiable: 'Reviewer could not check it; bots are retrying',
  review_retry: 'Review being retried by bots',
  owner_bot_review: 'Owner bot is reviewing it',
  ci_cost_warning: 'CI-cost note for the worker',
  briefing_pending: 'Owner bot is writing up its question',
}

export function isBotsHandlingKind(v: unknown): v is BotsHandlingKind {
  return typeof v === 'string' && (BOTS_HANDLING_KINDS as readonly string[]).includes(v)
}

/**
 * Real-decision signals in text, checked in this order (the first match names
 * the kind). Deliberately broad: a false "real" only means an ask stays in
 * Needs you, which is today's behaviour; a false "bots handling" would hide a
 * decision, which this card forbids.
 */
const REAL_PATTERNS: ReadonlyArray<[RealDecisionKind, RegExp]> = [
  ['deploy', /(?<!preview[ -])\bdeploy(?:s|ed|ing|ment|ments)?\b|\bgo(?:es)? live\b|\brelease to prod|\bprod(?:uction)? (?:database )?migration\b|\broll ?back\b|\b(?:dns|cloudflare)\b/i],
  ['destructive', /\b(?:delete|deletes|deleting|deletion|destroy|wipe|purge|truncate|irreversible|cannot be undone|can't be undone|permanently|force[- ]push|reset --hard|drop (?:the )?(?:table|database|data))\b|\b(?:email|e-mail|message|text) (?:a|the|every|all)? ?(?:customer|client|lead|prospect)s?\b|\bsend(?:s|ing)?\b[^.\n]{0,40}?\b(?:batch|emails?|sms|texts?|campaign|outreach|newsletter|invites?)\b|\boutreach\b/i],
  ['money', /\$\s?\d|\b\d+(?:\.\d+)? ?usd\b|\b(?:spend|spending|budget|invoice|invoices|billing|payment|payments|pay|paid|purchase|buy|subscription|subscribe|refund|pricing|price|prices|charge|charges|charged|card on file|plan upgrade|upgrade (?:the |our )?plan)\b/i],
  ['legal', /\b(?:legal|lawyer|attorney|contract|contracts|terms of service|gdpr|ccpa|hipaa|compliance|liability|licen[cs]e|licensing|nda|dpa|privacy policy|trademark|copyright)\b/i],
  ['sign_in', /\b(?:sign[- ]?in|log[- ]?in|login|password|passcode|2fa|mfa|two[- ]factor|oauth|credential|credentials|api key|re-?authenticate|reconnect|grant access)\b/i],
  ['direction', /\b(?:roadmap|priorit(?:y|ize|ise|ies)|product direction|what to build|which approach|which direction|change (?:of |in |the )?direction|direction change|pivot|strategy|drop the feature|scope)\b/i],
]

/**
 * Markers of a bot-side hiccup. Narrow on purpose: each names a specific
 * tooling or review state, never a generic word a real decision might use.
 */
const HICCUP_PATTERNS: ReadonlyArray<[BotsHandlingKind, RegExp]> = [
  ['ci_cost_warning', /\bci cost\b|\bpush[- ]batch\b|\bran `?git push`? \d+ times\b|\bpushed \d+ times\b|\bgate suite\b|\bbilled (?:ci |actions )?minutes\b/i],
  ['reviewer_unverifiable', /\breviewer[- ]unverifiable\b|\b(?:could not|couldn't|cannot|can't|unable to) (?:verify|check) (?:the work|the pr|the change|the tests?)\b|\breviewer (?:could not|couldn't|cannot|can't|was unable)\b|\bcommand not found\b|\b(?:vitest|tsc|test runner) (?:is |was )?(?:missing|not found|not installed|unavailable)\b|\bmissing (?:vitest|test runner|tooling)\b|\breviewer sandbox\b/i],
  ['review_retry', /\bre-?run (?:the )?(?:ai )?review\b|\bretry (?:the )?(?:ai )?review\b|\b(?:ai )?review (?:retry|retries)\b|\b(?:fresh|new) ai review\b|\bre-?review\b/i],
  ['owner_bot_review', /\bowner bot'?s? (?:own |independent )?review\b|\bindependent (?:owner[- ]bot )?review\b/i],
]

/** The real-decision kind this text names, or null. */
export function realDecisionKindInText(text: string | null | undefined): RealDecisionKind | null {
  const t = text ?? ''
  if (!t.trim()) return null
  for (const [kind, re] of REAL_PATTERNS) if (re.test(t)) return kind
  return null
}

/** The bot-side hiccup this text names, or null. */
export function hiccupKindInText(text: string | null | undefined): BotsHandlingKind | null {
  const t = text ?? ''
  if (!t.trim()) return null
  for (const [kind, re] of HICCUP_PATTERNS) if (re.test(t)) return kind
  return null
}

export type PersonAskVerdict =
  | { person: true; kind: RealDecisionKind; basis: 'named' | 'default' }
  | { person: false; kind: BotsHandlingKind; basis: 'named' }

/** The text of an ask, as stored on a decision row (options may be the raw JSON column). */
export interface PersonAskText {
  context?: string | null
  question?: string | null
  /** The options: an array of briefing options, or the stored JSON string. */
  options?: unknown
  recommended_why?: string | null
  /** A legacy note (job disposition needs_review with no briefing). */
  raw_note?: string | null
}

function optionsText(options: unknown): string {
  if (options == null) return ''
  if (typeof options === 'string') return options
  try {
    return JSON.stringify(options)
  } catch {
    return ''
  }
}

/**
 * Is this ask a real decision for the person (Needs you), or something the bots
 * handle (Feed)? See the file header for the tie-break order.
 */
export function classifyPersonAsk(a: PersonAskText): PersonAskVerdict {
  const text = [a.context, a.question, optionsText(a.options), a.recommended_why, a.raw_note].filter(Boolean).join('\n')
  const real = realDecisionKindInText(text)
  if (real) return { person: true, kind: real, basis: 'named' }
  const hiccup = hiccupKindInText(text)
  if (hiccup) return { person: false, kind: hiccup, basis: 'named' }
  return { person: true, kind: 'direction', basis: 'default' }
}

/**
 * obj 902452 — an open decision the person can ANSWER where it is shown: it has
 * a question and at least two options (a full briefing, not a flagged bare
 * note). Card #902433 sat in Needs you as "decision" with nothing to answer, so
 * Operator got only "Open card", and the card had no question either. Needs you
 * now lists only answerable asks; anything else is the owner bot's to brief
 * (`briefing_pending`) or to settle. SQL twin: `answerableDecisionSql` in
 * server services/decisions.ts.
 */
export interface AnswerableInput {
  state?: string | null
  incomplete?: boolean | number | null
  question?: string | null
  /** A briefing option array, or the stored JSON column. */
  options?: unknown
}

export function optionCount(options: unknown): number {
  let v = options
  if (typeof v === 'string') {
    try { v = JSON.parse(v) } catch { return 0 }
  }
  return Array.isArray(v) ? v.length : 0
}

export function isAnswerableDecision(d: AnswerableInput): boolean {
  if (d.state != null && d.state !== 'open') return false
  if (d.incomplete === true || Number(d.incomplete) > 0) return false
  if (!(d.question ?? '').trim()) return false
  return optionCount(d.options) >= 2
}

/** Shorthand: does this ask belong in Needs you? */
export function isPersonAsk(a: PersonAskText): boolean {
  return classifyPersonAsk(a).person
}
