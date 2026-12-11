import { useEffect, useId, useState } from 'react'
import { Link } from 'react-router-dom'
import { Check, Copy, Download, ExternalLink, FileText, Paperclip, Pencil, X } from 'lucide-react'
import { api } from '../lib/api'
import { relativeTime } from '../lib/time'
import type { TouchedFile } from '../lib/touchedFiles'
import { Badge, Button, IconButton, Modal } from '../components/ui'
import { copyText } from '../components/ui/CopyButton'

const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp'])
const TEXT_EXTS = new Set([
  '.txt', '.md', '.markdown', '.csv', '.tsv', '.json', '.yaml', '.yml',
  '.log', '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.py', '.sh',
  '.css', '.html', '.xml', '.sql', '.toml', '.ini', '.env',
])
const MAX_PREVIEW_CHARS = 60_000

function extOf(name: string): string {
  const i = name.lastIndexOf('.')
  return i >= 0 ? name.slice(i).toLowerCase() : ''
}

type PreviewState =
  | { kind: 'idle' }
  | { kind: 'loading' }
  | { kind: 'image'; url: string }
  | { kind: 'text'; text: string; truncated: boolean; kbPath?: string }
  | { kind: 'download'; url: string; note: string }
  | { kind: 'info'; note: string }

export function FilePreviewModal({
  objectiveId,
  file,
  onClose,
}: {
  objectiveId: number
  file: TouchedFile | null
  onClose: () => void
}) {
  const titleId = useId()
  const [state, setState] = useState<PreviewState>({ kind: 'idle' })
  const [copied, setCopied] = useState(false)

  useEffect(() => {
    if (!file) {
      setState({ kind: 'idle' })
      return
    }
    let cancelled = false
    const ext = extOf(file.name)

    if (file.kind === 'attachment') {
      const url = `/api/objectives/${objectiveId}/uploads/${encodeURIComponent(file.name)}`
      if (IMAGE_EXTS.has(ext)) {
        setState({ kind: 'image', url })
        return
      }
      if (TEXT_EXTS.has(ext)) {
        setState({ kind: 'loading' })
        fetch(url, { credentials: 'include' })
          .then(async res => {
            if (!res.ok) throw new Error(`HTTP ${res.status}`)
            const raw = await res.text()
            if (cancelled) return
            const truncated = raw.length > MAX_PREVIEW_CHARS
            setState({
              kind: 'text',
              text: truncated ? raw.slice(0, MAX_PREVIEW_CHARS) : raw,
              truncated,
            })
          })
          .catch(() => {
            if (!cancelled) {
              setState({
                kind: 'download',
                url: `${url}?download=1`,
                note: 'Preview is not available for this uploaded file. You can download it below.',
              })
            }
          })
        return () => { cancelled = true }
      }
      setState({
        kind: 'download',
        url: `${url}?download=1`,
        note: 'Download this uploaded attachment to view it locally.',
      })
      return
    }

    // Created / modified file from session intel: try KB docs/files endpoints first.
    if (ext === '.md' || ext === '.markdown') {
      setState({ kind: 'loading' })
      api.get<{ content?: string }>(`/docs/file?path=${encodeURIComponent(file.path)}`)
        .then(data => {
          if (cancelled) return
          if (typeof data?.content === 'string') {
            const truncated = data.content.length > MAX_PREVIEW_CHARS
            setState({
              kind: 'text',
              text: truncated ? data.content.slice(0, MAX_PREVIEW_CHARS) : data.content,
              truncated,
              kbPath: file.path,
            })
          } else {
            setState({
              kind: 'info',
              note: 'This file is outside Memory preview scope. Copy its path to open it in your repo or workspace.',
            })
          }
        })
        .catch(() => {
          if (!cancelled) {
            setState({
              kind: 'info',
              note: 'This file is outside Memory preview scope. Copy its path to open it in your repo or workspace.',
            })
          }
        })
      return () => { cancelled = true }
    }

    if (TEXT_EXTS.has(ext)) {
      setState({ kind: 'loading' })
      fetch(`/api/files/download?path=${encodeURIComponent(file.path)}`, {
        credentials: 'include',
        headers: { Range: 'bytes=0-65535' },
      })
        .then(async res => {
          if (!res.ok) throw new Error(`HTTP ${res.status}`)
          const raw = await res.text()
          if (cancelled) return
          const truncated = raw.length > MAX_PREVIEW_CHARS || res.status === 206
          setState({
            kind: 'text',
            text: raw.slice(0, MAX_PREVIEW_CHARS),
            truncated,
          })
        })
        .catch(() => {
          if (!cancelled) {
            setState({
              kind: 'info',
              note: 'This file is outside Memory preview scope. Copy its path to open it in your repo or workspace.',
            })
          }
        })
      return () => { cancelled = true }
    }

    setState({
      kind: 'info',
      note: 'Binary or repository file recorded during the session. Copy its path to inspect it directly.',
    })
    return () => { cancelled = true }
  }, [objectiveId, file])

  const copyPath = async () => {
    if (!file) return
    const ok = await copyText(file.path)
    if (ok) {
      setCopied(true)
      setTimeout(() => setCopied(false), 1800)
    }
  }

  const downloadUrl = file?.kind === 'attachment'
    ? `/api/objectives/${objectiveId}/uploads/${encodeURIComponent(file.name)}?download=1`
    : null

  return (
    <Modal open={file !== null} onClose={onClose} size="lg" labelledBy={titleId}>
      {file && (
        <div className="flex flex-col" data-testid="file-preview-modal">
          <div className="flex items-start justify-between gap-3 border-b border-line px-4 py-3">
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2">
                {file.kind === 'attachment' ? (
                  <Paperclip aria-hidden="true" className="h-4 w-4 shrink-0 text-fg-3" />
                ) : file.kind === 'created' ? (
                  <FileText aria-hidden="true" className="h-4 w-4 shrink-0 text-status-done" />
                ) : (
                  <Pencil aria-hidden="true" className="h-4 w-4 shrink-0 text-status-working" />
                )}
                <h2 id={titleId} className="truncate font-display text-base font-semibold text-fg-0">
                  {file.name}
                </h2>
                <Badge tone={file.kind === 'created' ? 'verify' : file.kind === 'modified' ? 'accent' : 'neutral'}>
                  {file.kind === 'attachment' ? 'Attachment' : file.kind === 'created' ? 'Created' : 'Modified'}
                </Badge>
              </div>
              <p className="mt-1 break-all font-mono text-xs text-fg-3" data-testid="file-preview-path">
                {file.path}
              </p>
              {file.lastTouchedAt && (
                <p className="mt-0.5 text-xs text-fg-3">Touched {relativeTime(file.lastTouchedAt)}</p>
              )}
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              <Button
                type="button"
                size="sm"
                variant="ghost"
                onClick={() => { void copyPath() }}
                leftIcon={copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
              >
                {copied ? 'Copied' : 'Copy path'}
              </Button>
              {downloadUrl && (
                <a
                  href={downloadUrl}
                  download={file.name}
                  className="inline-flex h-8 items-center gap-1.5 rounded-md border border-line px-2.5 text-xs font-medium text-fg-1 hover:bg-surface-2"
                >
                  <Download aria-hidden="true" className="h-3.5 w-3.5" />
                  Download
                </a>
              )}
              <IconButton
                type="button"
                label="Close file preview"
                onClick={onClose}
              >
                <X aria-hidden="true" className="h-4 w-4" />
              </IconButton>
            </div>
          </div>

          <div className="max-h-[70vh] overflow-auto p-4">
            {state.kind === 'loading' && (
              <p className="text-sm text-fg-2">Loading file preview…</p>
            )}
            {state.kind === 'image' && (
              <div className="flex items-center justify-center rounded-md bg-surface-2 p-3">
                <img src={state.url} alt={file.name} className="max-h-[60vh] max-w-full rounded object-contain" />
              </div>
            )}
            {state.kind === 'text' && (
              <div className="flex flex-col gap-2">
                {state.kbPath && (
                  <div className="flex justify-end">
                    <Link
                      to={`/knowledge?path=${encodeURIComponent(state.kbPath)}`}
                      onClick={onClose}
                      className="inline-flex items-center gap-1 text-xs font-medium text-accent hover:underline"
                    >
                      Open in Memory
                      <ExternalLink aria-hidden="true" className="h-3 w-3" />
                    </Link>
                  </div>
                )}
                <pre
                  data-testid="file-preview-content"
                  className="overflow-x-auto whitespace-pre-wrap break-words rounded-md border border-line bg-surface-2 p-3 font-mono text-xs leading-relaxed text-fg-1"
                >
                  {state.text}
                </pre>
                {state.truncated && (
                  <p className="text-xs text-fg-3">Preview truncated to the first 60 KB.</p>
                )}
              </div>
            )}
            {state.kind === 'download' && (
              <div className="flex flex-col items-start gap-3 rounded-md border border-line bg-surface-2 p-4">
                <p className="text-sm text-fg-2">{state.note}</p>
                <a
                  href={state.url}
                  download={file.name}
                  className="inline-flex items-center gap-1.5 rounded-md bg-accent px-3 py-1.5 text-sm font-medium text-accent-fg hover:opacity-90"
                >
                  <Download aria-hidden="true" className="h-4 w-4" />
                  Download {file.name}
                </a>
              </div>
            )}
            {state.kind === 'info' && (
              <div className="rounded-md border border-line bg-surface-2 p-4 text-sm text-fg-2">
                <p>{state.note}</p>
                {file.sessionId && (
                  <p className="mt-2 font-mono text-xs text-fg-3">Session: {file.sessionId}</p>
                )}
              </div>
            )}
          </div>
        </div>
      )}
    </Modal>
  )
}
