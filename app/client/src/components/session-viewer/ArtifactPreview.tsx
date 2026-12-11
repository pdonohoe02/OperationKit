import { useEffect, useState } from 'react'
import { api } from '../../lib/api'
import { renderMarkdown } from '../../lib/markdown'

/* ARTIFACT.md, read in place (obj 902832). The card's deliverable statement is
   served by the existing GET /objectives/:id/artifacts[/file] routes (text is
   redacted server-side); this only shows it, so a person can verify a card
   without opening another page. */

export const ARTIFACT_FILE = 'ARTIFACT.md'

interface ArtifactList { entries: Array<{ path: string; kind: string }> }
interface ArtifactFile { content: string; truncated: boolean }

/** True once the card is known to have an ARTIFACT.md. Re-asked when `refreshKey` changes. */
export function useHasArtifact(objectiveId: number, refreshKey: string): boolean {
  const [has, setHas] = useState(false)
  useEffect(() => {
    let live = true
    api.get<ArtifactList>(`/objectives/${objectiveId}/artifacts`)
      .then(r => { if (live) setHas((r?.entries ?? []).some(e => e.path === ARTIFACT_FILE && e.kind === 'text')) })
      .catch(() => { if (live) setHas(false) })
    return () => { live = false }
  }, [objectiveId, refreshKey])
  return has
}

export function ArtifactPreview({ objectiveId, refreshKey }: { objectiveId: number; refreshKey: string }) {
  const [file, setFile] = useState<ArtifactFile | null>(null)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    let live = true
    setError(null)
    api.get<ArtifactFile>(`/objectives/${objectiveId}/artifacts/file?path=${encodeURIComponent(ARTIFACT_FILE)}`)
      .then(r => { if (live) setFile(r) })
      .catch(e => { if (live) setError(e instanceof Error ? e.message : 'Could not load ARTIFACT.md') })
    return () => { live = false }
  }, [objectiveId, refreshKey])
  if (error) return <p role="alert" className="text-xs text-danger" data-testid="artifact-preview-error">{error}</p>
  if (!file) return <p className="text-xs text-fg-3" aria-busy="true">Loading ARTIFACT.md…</p>
  return (
    <div data-testid="artifact-preview">
      <div
        className="max-h-[60vh] overflow-y-auto rounded-lg bg-surface-0/50 px-3 py-2 text-sm leading-relaxed text-fg-1 [overflow-wrap:anywhere]"
        dangerouslySetInnerHTML={{ __html: renderMarkdown(file.content) }}
      />
      {file.truncated && <p className="mt-1 text-xs text-fg-3">Showing the first part of the file.</p>}
    </div>
  )
}
