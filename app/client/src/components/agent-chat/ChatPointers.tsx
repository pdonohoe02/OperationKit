import { Link } from 'react-router-dom'
import { parseLoopId } from '@operationkit/shared'
import { ChatMessage as CalmMessage } from '../ui/ChatMessage'
import { useDecision } from '../decisions/DecisionBriefing'
import { NEEDS_YOU_ROUTE, loopRoute, needsYouDecisionRoute } from '../../lib/routes'
import type { ChatMessage } from './types'

/* ─────────────────────────────────────────────────────────
   One-line pointers in the bot chat (obj 902315, Figma 35:300).

   Decisions are NOT in the chat (Operator, comment 1): each one lives on its
   loop in Needs you, where it opens as a pop-up. The thread only says where
   it went: "One decision was sent to your Needs you tab: approve the
   pricing change. Open it there to answer." Answering happens there, never
   here, so this line has no buttons.

   A loop the bot started shows as a quiet system line:
   "Loop started · Pricing page refresh · Fri 9:14 AM".
   ───────────────────────────────────────────────────────── */

/** "Approve the pricing change?" → "approve the pricing change" (for the pointer sentence). */
export function pointerSubject(question: string | null | undefined): string {
  const q = (question ?? '').trim().replace(/[?.!\s]+$/, '')
  if (!q) return ''
  // Keep a leading acronym or name ("PR 998", "Q4 recap") as written.
  return /^[A-Z][a-z]/.test(q) ? q[0].toLowerCase() + q.slice(1) : q
}

/** The pointer sentence for a decision's state. Plain words, no ids. */
export function decisionPointerText(state: 'open' | 'decided' | 'withdrawn' | null, subject: string): string {
  const what = subject ? `: ${subject}` : ''
  if (state === 'decided') return `A decision went to your Needs you tab${what}. You answered it there.`
  if (state === 'withdrawn') return `A decision went to your Needs you tab${what}. It is no longer needed.`
  return `One decision was sent to your Needs you tab${what}. Open it there to answer.`
}

/** Opens the decision itself when its id is known (obj 902375), else the Needs you list. */
function OpenNeedsYou({ id }: { id: number | null }) {
  return (
    <Link
      to={id != null ? needsYouDecisionRoute(id) : NEEDS_YOU_ROUTE}
      className="shrink-0 font-medium underline underline-offset-2 hover:no-underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-focus"
    >
      Open
    </Link>
  )
}

/**
 * The pointer for a decision record. Loads it by id only to name it (the
 * question) and to say whether it is still open; nothing here can answer it.
 */
export function DecisionPointer({ id, fallbackSubject }: { id: number | null; fallbackSubject?: string }) {
  const { decision } = useDecision(id)
  const state = decision?.state ?? (id == null ? 'open' : null)
  const subject = pointerSubject(decision?.briefing.question) || pointerSubject(fallbackSubject)
  const open = state === 'open' || state === null
  return (
    <div data-testid="decision-pointer" data-state={state ?? 'loading'}>
      <CalmMessage role="system" tone={open ? 'needs' : 'neutral'} action={open ? <OpenNeedsYou id={id} /> : undefined}>
        {decisionPointerText(state, subject)}
      </CalmMessage>
    </div>
  )
}

/** A start_loop tool row that started a loop: "Started loop L-12: <title>". */
const STARTED_LOOP = /^Started loop (L-\d+): (.+)$/

export function loopStartedOf(m: Pick<ChatMessage, 'role' | 'tool_name' | 'content' | 'meta'>): { id: number; title: string } | null {
  if (m.role !== 'tool' || m.tool_name !== 'start_loop' || m.meta?.ok === false) return null
  const hit = STARTED_LOOP.exec((m.content ?? '').trim())
  if (!hit) return null
  const id = parseLoopId(hit[1])
  return id ? { id, title: hit[2].trim() } : null
}

/** "Fri 9:14 AM" in the viewer's own time. Accepts SQLite `YYYY-MM-DD HH:MM:SS` (UTC). */
export function weekdayTime(iso: string): string {
  const d = new Date(iso.includes('T') ? iso : `${iso.replace(' ', 'T')}Z`)
  if (Number.isNaN(d.getTime())) return ''
  return `${d.toLocaleDateString([], { weekday: 'short' })} ${d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`
}

export function LoopStartedLine({ loop, at }: { loop: { id: number; title: string }; at: string }) {
  const when = weekdayTime(at)
  return (
    <div data-testid="loop-started-line">
      <CalmMessage role="system">
        Loop started ·{' '}
        <Link
          to={loopRoute(loop.id)}
          className="text-primary underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-focus"
        >
          {loop.title}
        </Link>
        {when && ` · ${when}`}
      </CalmMessage>
    </div>
  )
}

const DECISION_ANSWERED_KINDS = new Set(['decision_delivered', 'decision_chat_action'])

/**
 * obj 902785: a short one-line acknowledgment posted when a decision is answered
 * renders as a quiet system line instead of a full bot bubble ("Answered by unknown").
 * Existing multi-line echo rows in old conversations keep their original rendering.
 */
export function isDecisionAnsweredNote(m: Pick<ChatMessage, 'role' | 'content' | 'meta'>): boolean {
  return (
    m.role === 'assistant' &&
    typeof m.meta?.kind === 'string' &&
    DECISION_ANSWERED_KINDS.has(m.meta.kind) &&
    !m.content.includes('\n')
  )
}

export function DecisionAnsweredLine({ m }: { m: Pick<ChatMessage, 'content' | 'meta' | 'created_at'> }) {
  const when = weekdayTime(m.created_at)
  return (
    <div data-testid="decision-answered-line" data-kind={m.meta?.kind}>
      <CalmMessage role="system">
        {m.content}
        {when && ` · ${when}`}
      </CalmMessage>
    </div>
  )
}
