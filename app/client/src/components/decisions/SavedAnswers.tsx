import { useCallback, useEffect, useState } from 'react'
import { ArrowRight, BookmarkCheck } from 'lucide-react'
import type { DecisionRuleView } from '@operationkit/shared'
import { api } from '../../lib/api'
import { Button } from '../ui'

/* Saved answers (obj 902656).

   When the person answers a decision with "Apply this to similar ones" ticked,
   the answer is saved for that workspace and bots follow it instead of asking
   the same question again. This is where those answers are seen and changed:
   edit the answer, switch one off, or delete it. Token classes only. */

export function SavedAnswers({ refreshKey = 0, workspace }: { refreshKey?: number; workspace?: string }) {
  const [rules, setRules] = useState<DecisionRuleView[] | null>(null)
  const [editing, setEditing] = useState<number | null>(null)
  const [draft, setDraft] = useState('')
  const [error, setError] = useState<string | null>(null)

  const load = useCallback(async () => {
    try {
      const path = workspace ? `/decisions/rules?workspace=${encodeURIComponent(workspace)}` : '/decisions/rules'
      const r = await api.get<{ rules: DecisionRuleView[] }>(path)
      setRules(r.rules)
    } catch {
      setRules([])
    }
  }, [workspace])
  useEffect(() => { void load() }, [load, refreshKey])

  const save = async (id: number, body: Partial<Pick<DecisionRuleView, 'answer' | 'enabled'>>) => {
    setError(null)
    try {
      const r = await api.put<{ rule: DecisionRuleView }>(`/decisions/rules/${id}`, body)
      setRules(prev => (prev ?? []).map(x => (x.id === id ? r.rule : x)))
      setEditing(null)
    } catch (e) {
      setError(e instanceof Error ? e.message : 'That did not save')
    }
  }
  const remove = async (id: number) => {
    setError(null)
    try {
      await api.del(`/decisions/rules/${id}`)
      setRules(prev => (prev ?? []).filter(x => x.id !== id))
    } catch (e) {
      setError(e instanceof Error ? e.message : 'That did not delete')
    }
  }

  if (!rules?.length) return null
  return (
    <section className="mb-8" aria-labelledby="saved-answers-title" data-testid="saved-answers">
      <h2 id="saved-answers-title" className="flex items-center gap-1.5 pb-1 text-heading text-primary">
        <BookmarkCheck className="h-4 w-4 text-tertiary" aria-hidden="true" /> Saved answers
      </h2>
      <p className="pb-2 text-caption text-tertiary">Bots follow these instead of asking you again. Edit or switch one off any time.</p>
      <ul className="divide-y divide-line-default border-y border-line-default">
        {rules.map(r => (
          <li key={r.id} data-testid="saved-answer" data-rule-id={r.id} className="px-1 py-2.5 sm:px-3">
            <div className="flex min-w-0 items-start gap-3">
              <div className="min-w-0 flex-1">
                <p className={`break-words text-sm ${r.enabled ? 'text-fg-0' : 'text-fg-3 line-through'}`}>{r.question}</p>
                {editing === r.id ? (
                  <div className="mt-1.5 flex flex-col gap-2">
                    <textarea
                      aria-label="Saved answer"
                      className="min-h-[60px] w-full rounded-md border border-line-default bg-surface-1 px-2 py-1.5 text-sm text-fg-0"
                      value={draft}
                      onChange={e => setDraft(e.target.value)}
                    />
                    <div className="flex gap-2">
                      <Button size="sm" variant="primary" disabled={!draft.trim()} onClick={() => void save(r.id, { answer: draft.trim() })}>Save</Button>
                      <Button size="sm" variant="ghost" onClick={() => setEditing(null)}>Cancel</Button>
                    </div>
                  </div>
                ) : (
                  <p className="mt-0.5 flex items-start gap-1 break-words text-xs text-fg-2"><ArrowRight aria-hidden className="mt-0.5 h-3 w-3 shrink-0" /><span>{r.answer}</span></p>
                )}
                <p className="mt-0.5 text-xs text-fg-3">
                  {r.workspace} · used {r.used_count} time{r.used_count === 1 ? '' : 's'}{r.created_by ? ` · saved by ${r.created_by}` : ''}
                </p>
              </div>
              {editing !== r.id && (
                <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 text-label">
                  <button type="button" className="text-secondary hover:text-primary" onClick={() => { setEditing(r.id); setDraft(r.answer) }}>Edit</button>
                  <button type="button" className="text-secondary hover:text-primary" onClick={() => void save(r.id, { enabled: !r.enabled })}>{r.enabled ? 'Switch off' : 'Switch on'}</button>
                  <button type="button" className="text-sig-bad-text hover:underline" onClick={() => void remove(r.id)}>Delete</button>
                </div>
              )}
            </div>
          </li>
        ))}
      </ul>
      {error && <p role="alert" className="mt-2 text-body-sm text-sig-bad-text">{error}</p>}
    </section>
  )
}
