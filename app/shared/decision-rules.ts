/**
 * Decision rules: bots only ask a person real calls, never the same question
 * twice, and remember answers (obj 902656).
 *
 * Operator, 2026-12-08: "Decisions pile up so quickly and are repetitive ... I've
 * been going through decisions for 30 mins and the list is never ending." The
 * fix is a gate on RAISING a decision (server side, services/decision-raise-policy.ts),
 * not only words in a prompt. This file holds the pure rules both sides read.
 *
 * Before a decision reaches the person, in this order:
 *   1. merge     the same question is already open (same card or loop, or a
 *                near-identical question in the workspace) → no new ask, the
 *                existing one is returned.
 *   2. remembered a saved answer for this workspace matches → not asked; the
 *                worker follows the saved answer, and it is logged on the card.
 *   3. answered  the person answered the same question in the last
 *                `ANSWERED_RECENTLY_DAYS` → not asked; that answer is reused.
 *   4. gate      the ask names none of the real-decision kinds below → not
 *                asked; the worker takes its recommended option and keeps going
 *                ("I went with X because Y" on the card).
 *   5. cap       the bot already has `DECISION_CAP_PER_BOT` open asks in this
 *                workspace → not asked; the worker decides by default (the safe
 *                option for a money, legal, sign-in, destructive or deploy one).
 *
 * Nothing here answers a decision as the person: a decision that is not asked
 * is stored withdrawn with the reason, never `decided`.
 */
import { realDecisionKindInText, type RealDecisionKind } from './person-ask.js'
import { optionMentionsAccess } from './decision-access.js'

/** The kinds a worker or bot may ask a person about (the gate's allow list). */
export const ASKABLE_KINDS: readonly RealDecisionKind[] = ['money', 'legal', 'direction', 'sign_in', 'destructive', 'deploy']

/** Plain words for the prompt and the UI. */
export const ASKABLE_KINDS_TEXT =
  'spending money or a new cost; a legal or contract matter; a real change of direction or scope; a sign-in or access only the person can give; a destructive or irreversible step; deploying, or sending to outside people'

/** At most this many open asks per bot per workspace. */
export const DECISION_CAP_PER_BOT = 3

/** A question answered this recently is not asked again. */
export const ANSWERED_RECENTLY_DAYS = 30

/** Two questions are "the same" at or above this similarity. */
export const SAME_QUESTION_THRESHOLD = 0.7

/** Kinds whose answer is NOT saved as a standing rule unless the person ticks it. */
export const REMEMBER_OFF_BY_DEFAULT: readonly RealDecisionKind[] = ['money', 'legal']

/** Kinds a saved answer never settles on its own: the ask still reaches the person. */
export const NEVER_AUTO_APPLY: readonly RealDecisionKind[] = ['money', 'legal']

/** How a raise was settled, when it did not become a new open ask. */
export type RaisePolicyAction = 'merged' | 'remembered' | 'answered_before' | 'not_a_person_call' | 'over_cap'

export const RAISE_POLICY_TEXT: Record<RaisePolicyAction, string> = {
  merged: 'the same question is already waiting for an answer',
  remembered: 'a saved answer for this workspace covers it',
  answered_before: 'the same question was answered recently',
  not_a_person_call: 'it is not a call only a person can make',
  over_cap: `this bot already has ${DECISION_CAP_PER_BOT} questions waiting`,
}

/** The text of an ask, as the gate reads it. */
export interface AskTextInput {
  context?: string | null
  question?: string | null
  options?: unknown
  recommended_why?: string | null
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

/** Plain access words the gate reads as a sign-in / access call (on top of `realDecisionKindInText`). */
const ACCESS_WORDS = /\b(?:access|re-?connect(?:ed|ion)?|connect(?:ed|ion|s)?|permissions?)\b/i

/**
 * The real-decision kind an ask NAMES, or null when it names none. Unlike
 * `classifyPersonAsk`, an ask that names nothing is NOT a person call here:
 * that is the point of the gate.
 */
export function askableKind(a: AskTextInput): RealDecisionKind | null {
  const text = [a.context, a.question, optionsText(a.options), a.recommended_why].filter(Boolean).join('\n')
  const kind = realDecisionKindInText(text)
  if (kind && ASKABLE_KINDS.includes(kind)) return kind
  // Access is a sign-in call too: "Add Gmail read access, then re-run" names no
  // sign-in word, and an option that carries a Connect / Grant access action
  // (obj 902654) counts whatever its wording.
  if (Array.isArray(a.options) && a.options.some(o => o && typeof o === 'object' && optionMentionsAccess(o as { label: string; next: string }))) return 'sign_in'
  if (ACCESS_WORDS.test(text)) return 'sign_in'
  return null
}


/** Is the saved answer for this kind on by default? */
export function rememberByDefault(kind: RealDecisionKind | null): boolean {
  return !(kind && REMEMBER_OFF_BY_DEFAULT.includes(kind))
}

// ── question similarity (deterministic, no model) ────────────────────────────

const FILLER = new Set([
  'a', 'an', 'the', 'to', 'of', 'for', 'in', 'on', 'and', 'or', 'with', 'at', 'by', 'from', 'is', 'be', 'it', 'that', 'this',
  'should', 'shall', 'we', 'i', 'you', 'do', 'does', 'did', 'can', 'could', 'would', 'will', 'our', 'my', 'your', 'now',
  'please', 'ok', 'okay', 'go', 'ahead', 'want', 'us', 'me', 'are', 'was', 'what', 'which', 'how', 'whether',
])

function words(s: string): Set<string> {
  const out = new Set<string>()
  const norm = s.toLowerCase().replace(/[`'’"]/g, '').replace(/[^\p{L}\p{N}#]+/gu, ' ').trim()
  for (const raw of norm.split(' ')) {
    if (!raw || FILLER.has(raw)) continue
    out.add(raw.length > 3 && raw.endsWith('s') && !raw.endsWith('ss') ? raw.slice(0, -1) : raw)
  }
  return out
}

/**
 * 0..1: how alike two questions are. Equal after normalising = 1; otherwise
 * the share of words in common. Questions that differ in a NUMBER ("PR 12" /
 * "PR 13", "#901" / "#902") are different questions → 0.
 */
export function questionSimilarity(a: string, b: string): number {
  const wa = words(a)
  const wb = words(b)
  if (wa.size === 0 || wb.size === 0) return 0
  const hasDigit = (t: string) => /\p{N}/u.test(t)
  for (const t of wa) if (hasDigit(t) && !wb.has(t)) return 0
  for (const t of wb) if (hasDigit(t) && !wa.has(t)) return 0
  let common = 0
  for (const t of wa) if (wb.has(t)) common++
  const score = common / (wa.size + wb.size - common)
  // Very short questions only match when every word matches.
  if (Math.min(wa.size, wb.size) < 3 && score < 1) return 0
  return score
}

export function isSameQuestion(a: string, b: string): boolean {
  return questionSimilarity(a, b) >= SAME_QUESTION_THRESHOLD
}

// ── saved answers ("apply this to similar ones") ─────────────────────────────

export interface DecisionRuleView {
  id: number
  workspace: string
  /** The question this answer settles (matched by `isSameQuestion`). */
  question: string
  /** What workers do instead of asking, in plain words. */
  answer: string
  kind: RealDecisionKind | null
  source_decision_id: number | null
  created_by: string | null
  enabled: boolean
  /** How many asks it has settled since it was saved. */
  used_count: number
  last_used_at: string | null
  created_at: string
  updated_at: string
}

export const DECISION_RULE_LIMITS = { questionMax: 300, answerMax: 600 } as const

/** The worker-facing line for a saved answer. */
export function decisionRuleLine(r: Pick<DecisionRuleView, 'question' | 'answer' | 'id'>): string {
  return `- Q: ${r.question.trim()} → ${r.answer.trim()} (saved answer #${r.id})`
}

// ── grouping in Needs you ─────────────────────────────────────────────────────

/** The group a queued decision belongs to: its loop, else its card. */
export function decisionGroupKey(d: { objective_id: number | null; loop_id?: number | null }): string {
  if (d.loop_id != null) return `loop:${d.loop_id}`
  if (d.objective_id != null) return `card:${d.objective_id}`
  return 'none'
}

/** The marker on an answer held back so it is relayed together with the rest of its group. */
export const HELD_FOR_GROUP_PREFIX = 'Held: sent together with'
