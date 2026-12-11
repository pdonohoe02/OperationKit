/**
 * Earlier runs of a card, and why the last one stopped (obj 902605).
 *
 * A Rework or follow-up starts a new run; the live thread below keeps every run
 * concatenated, but a person looking for "what did run 1 do before it ran out of
 * memory" had nothing to pick it by. This bar:
 *   - says in one plain line why the last run stopped early, when it did
 *     ("Stopped: ran out of memory (cap 12g).") — the server records it
 *     (`objectives.last_end_sentence`);
 *   - lists the card's runs (`GET /api/objectives/:id/sessions`, each with its own
 *     end reason) and shows ONE earlier run's log read-only
 *     (`GET /api/objectives/:id/output?session_id=`, redacted like the thread).
 * One run and no early stop = renders nothing.
 */
import { useCallback, useEffect, useState } from 'react'
import type { SessionMessage } from '@operationkit/shared'
import { api } from '../../lib/api'

export interface CardRun {
  session_id: string
  started_at: string | null
  current: boolean
  end_reason: string | null
  end_sentence: string | null
}

const LIVE = ''

export function runLabel(run: CardRun, index: number): string {
  const when = run.started_at ? ` · ${run.started_at.replace('T', ' ').slice(0, 16)}` : ''
  const end = run.end_sentence ? ` · ${run.end_sentence.replace(/^Stopped:\s*/, 'stopped: ')}` : run.current ? ' · current' : ''
  return `Run ${index + 1}${when}${end}`.slice(0, 140)
}

function messageLine(m: SessionMessage): { who: string; text: string } | null {
  if (m.type === 'tool') return { who: 'tool', text: m.toolName ?? '' }
  if (m.type === 'user' && !m.text) return null
  const text = (m.text ?? '').trim()
  if (!text) return null
  return { who: m.type, text: text.length > 1200 ? `${text.slice(0, 1200)}…` : text }
}

export function RunPicker({
  objectiveId,
  working,
  lastEndSentence,
  refreshKey,
}: {
  objectiveId: number
  working: boolean
  lastEndSentence?: string | null
  refreshKey?: unknown
}) {
  const [runs, setRuns] = useState<CardRun[]>([])
  const [picked, setPicked] = useState<string>(LIVE)
  const [messages, setMessages] = useState<SessionMessage[] | null>(null)
  const [error, setError] = useState<string | null>(null)

  const load = useCallback(async () => {
    try {
      const res = await api.get<{ sessions: CardRun[] }>(`/objectives/${objectiveId}/sessions`)
      setRuns(Array.isArray(res?.sessions) ? res.sessions : [])
    } catch {
      setRuns([])
    }
  }, [objectiveId])

  useEffect(() => { void load() }, [load, refreshKey])

  useEffect(() => {
    if (picked === LIVE) { setMessages(null); return }
    let alive = true
    setError(null)
    api.get<{ messages: SessionMessage[] }>(`/objectives/${objectiveId}/output?session_id=${encodeURIComponent(picked)}&limit=200`)
      .then(res => { if (alive) setMessages(res?.messages ?? []) })
      .catch(err => { if (alive) { setMessages([]); setError((err as Error).message || 'Could not load that run.') } })
    return () => { alive = false }
  }, [objectiveId, picked])

  const showStop = !working && !!lastEndSentence
  if (runs.length <= 1 && !showStop) return null

  return (
    <div className="mx-4 my-2 space-y-2" data-testid="run-picker">
      {showStop && (
        <div className="rounded-md border border-warning/30 bg-warning/10 px-3 py-2 text-sm text-fg-1" data-testid="run-stop-reason">
          {lastEndSentence}
        </div>
      )}
      {runs.length > 1 && (
        <label className="flex items-center gap-2 text-sm text-fg-2">
          <span>Run</span>
          <select
            aria-label="Run"
            className="min-w-0 flex-1 rounded-md border border-border bg-bg-1 px-2 py-1 text-sm text-fg-1"
            value={picked}
            onChange={e => setPicked(e.target.value)}
          >
            <option value={LIVE}>All runs (live thread)</option>
            {runs.map((r, i) => (
              <option key={r.session_id} value={r.session_id}>{runLabel(r, i)}</option>
            ))}
          </select>
        </label>
      )}
      {picked !== LIVE && (
        <div className="max-h-96 overflow-y-auto rounded-md border border-border bg-bg-1 p-2 text-sm select-text" data-testid="run-log">
          {error && <div className="text-danger">{error}</div>}
          {messages === null && <div className="text-fg-3">Loading…</div>}
          {messages !== null && messages.length === 0 && !error && <div className="text-fg-3">This run has no log.</div>}
          {messages?.map((m, i) => {
            const line = messageLine(m)
            if (!line) return null
            return (
              <div key={i} className="border-b border-border/40 py-1 last:border-b-0">
                <span className="mr-2 font-mono text-xs text-fg-3">{line.who}</span>
                <span className="whitespace-pre-wrap break-words text-fg-1">{line.text}</span>
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}
