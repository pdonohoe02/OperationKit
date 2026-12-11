/**
 * How a worker or bot asks the person for a decision (obj 901059).
 *
 * One place for the wording, used by the worker prompt (prompt-builder.ts),
 * the job-disposition block, the High Agency wake brief and the chat bots'
 * `raise_decision` tool, so the required fields never drift apart.
 *
 * The recent questions the person had to ask on earlier decisions are appended
 * (`briefingFeedbackLines`) so the next briefing answers them up front.
 */
import { HUMAN_ONLY_ASKS } from '../lib/bot-chore-asks.js'
import { getDb } from '../db/index.js'
import { briefingFeedbackLines } from './decisions.js'
import { decisionRulesPromptLines } from './decision-raise-policy.js'
import { ASKABLE_KINDS_TEXT, DECISION_CAP_PER_BOT } from '@operationkit/shared'

/**
 * obj 902656 — what may be asked at all, in plain words. The server enforces
 * the same rule when a decision is raised (services/decision-raise-policy.ts):
 * an ask outside it is not put in front of the person, it comes back
 * `asked: false` with the default to take.
 */
export function decisionRaiseRules(owner: string): string[] {
  return [
    `**Only real calls go to ${owner}.** Ask ${owner} only about: ${ASKABLE_KINDS_TEXT}. For anything else, pick the sensible default yourself, write one line on the card ("I went with X because Y") and keep going.`,
    `**Never the same question twice.** Do not ask what is already waiting, or what ${owner} already answered: follow the saved answers below. Each bot may have only ${DECISION_CAP_PER_BOT} questions waiting per workspace; past that, decide by default (the safe path: no spending, sending, deploying, deleting or signing in for ${owner}) and log it.`,
    'If raising a decision comes back with `asked: false`, the person was NOT asked: do what its `instruction` says, write the one line, and do not raise it again.',
  ]
}

export const DECISION_BRIEFING_RULES = [
  'Keep the whole briefing under about 200 words. It must stand on its own: the person reads it on the card or in chat with nothing else open.',
  '- context: 2-3 sentences. Where we are, what the decision is for, and where it fits in the system.',
  '- question: the decision as ONE question.',
  '- options: 2-4. Each has a short label, 1-3 pros, 1-3 cons, and next = what happens right after if it is chosen.',
  '- recommended: the option key (A, B, C, D) you recommend, and recommended_why in one sentence.',
  '- secret_request (optional): if this decision needs a credential (API key, token, cookie, login), pass `{name, label?, instructions, scope?, kind?}` with plain-language steps on where to find it. The decision then renders an inline masked form right there.',
  'A request with no question or fewer than two options is refused. Do not also ask in prose: the card renders the briefing, a Q&A thread for questions, and the Approve/Deny buttons.',
]

/**
 * obj 901151 — the rule for STOPPING for the owner. A stop that needs the owner
 * is a decision with a briefing; a stop that only informs (an FYI) is not an
 * ask at all and finishes as `complete`, so it lands in the activity feed and
 * never in Needs you. A bare needs_review note is still accepted, but the
 * server then writes the briefing itself from the note and the session
 * summary (services/decision-autobrief.ts), or files it as an FYI.
 */
export function stopForOwnerRules(owner: string, how: 'disposition' | 'api'): string[] {
  const raise = how === 'disposition'
    ? 'record `needs_review` WITH a `decision` object (the briefing)'
    : 'raise a decision with the briefing (POST /api/decisions, or `raise_decision` in chat)'
  return [
    ...decisionRaiseRules(owner),
    `**Stopping for ${owner}.** Whenever you stop because ${owner} has to choose something (approve a send, spend, merge or deploy; pick between approaches; unblock you), you MUST ${raise}: where things stand, what is being decided, 2-4 options with pros and cons, and your recommendation. Never stop for ${owner} with a plain note.`,
    `**An FYI is not an ask.** If there is nothing for ${owner} to decide (what you did, things to keep an eye on, checks for later), do not ask: put it in your report and finish as \`complete\`. It goes to the activity feed, not to Needs you.`,
    `**A chore is not an ask (obj 902197).** Never stop for ${owner} to update a branch, wait for or re-run checks, resolve a conflict, open a PR or press Merge: do it yourself, or file a follow-up card, and report. A decision is only for ${HUMAN_ONLY_ASKS.join('; ')}.`,
    'A bare `needs_review` note with no briefing is turned into one automatically from your summary (or filed as an FYI), which is always worse than writing the briefing yourself.',
  ]
}

/** Example payload, as JSON text, for prompts. */
export const DECISION_EXAMPLE = JSON.stringify({
  context: 'The weekly outreach batch is drafted: 40 leads, reviewed against the ICP. Sending is the last step before replies start landing in the inbox.',
  question: 'Should we send the 40-lead batch today?',
  options: [
    { key: 'A', label: 'Send today', pros: ['Replies land before the weekend'], cons: ['No second review of subject lines'], next: 'I send the batch and report the bounce rate in an hour.' },
    { key: 'B', label: 'Hold for a subject-line test', pros: ['Better open rate likely'], cons: ['Pushes replies to Monday'], next: 'I draft 2 subject lines for you to pick tomorrow.' },
  ],
  recommended: 'A',
  recommended_why: 'The lines already match last month’s best performer.',
})

function feedback(workspace: string | null, owner: string): string[] {
  let lines: string[] = []
  try {
    lines = briefingFeedbackLines(getDb(), workspace, owner)
  } catch {
    lines = []
  }
  // obj 902656: the workspace's saved answers ("apply this to similar ones").
  try {
    const saved = decisionRulesPromptLines(getDb(), workspace)
    if (saved.length) lines = [...lines, ...saved]
  } catch {
    /* no saved answers */
  }
  return lines
}

/** The worker-prompt block: how to raise a decision from a card session. */
export function buildDecisionRequestBlock(p: { objectiveId: number; workspace: string | null; owner: string; isJob: boolean }): string[] {
  const fb = feedback(p.workspace, p.owner)
  return [
    '',
    `## Asking ${p.owner} for a decision`,
    '',
    `When you need ${p.owner} to choose between options before you can go on, raise ONE decision with a short briefing. It shows at the top of this card and in ${p.owner}'s bot chat; ${p.owner} can ask you questions in its thread before choosing, and the choice comes back to you as a follow-up message naming the option.`,
    ...DECISION_BRIEFING_RULES,
    '',
    '```bash',
    p.isJob
      ? `# This is a job: put the briefing in the needs_review disposition (see Jobs Disposition below).`
      : `curl -s -X POST http://localhost:3002/api/decisions -H "X-CC-Session-Token: $CC_SESSION_TOKEN" -H 'Content-Type: application/json' \\\n  -d '${DECISION_EXAMPLE.replace(/'/g, "’")}'`,
    '```',
    p.isJob ? '' : 'A 400 lists exactly what is missing; fix it and send again. Then stop and wait: do not act on any option until the answer arrives.',
    ...stopForOwnerRules(p.owner, p.isJob ? 'disposition' : 'api'),
    ...(fb.length ? ['', ...fb] : []),
  ].filter(l => l !== '')
}

/** One-paragraph version for bot system prompts / tool descriptions. */
export function decisionBriefingSummary(): string {
  return `Ask the person only about: ${ASKABLE_KINDS_TEXT}. Anything else: pick the sensible default, say in one line what you went with and why, and keep going; never ask what is already waiting or was already answered (follow the saved answers), and only ${DECISION_CAP_PER_BOT} of your questions may wait per workspace. A raise_decision result with asked: false means the person was NOT asked: follow its note. ` + 'Raise a decision with raise_decision: context (2-3 sentences), ONE question, 2-4 options each with pros, cons and next, plus recommended + recommended_why (and optional secret_request: {name, label?, instructions} when a credential is needed, so an inline masked form appears right on the decision). Under about 200 words. Never ask for a decision in prose only. Clicking an option never runs a deploy or merge: those run only when the person types the word in this chat, so a deploy / merge option says so in its next ("You type deploy in this chat and I run it."); one that promises "I deploy" is refused.'
}

export function decisionFeedbackForPrompt(workspace: string | null, owner: string): string[] {
  return feedback(workspace, owner)
}
