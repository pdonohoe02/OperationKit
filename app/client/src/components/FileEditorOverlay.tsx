import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { FileWarning, Save, X } from 'lucide-react'
import { api } from '../lib/api'
import { Modal } from './ui/Modal'
import { Button, IconButton } from './ui/Button'
import { EmptyState } from './ui/EmptyState'
import { SaveIndicator } from './ui/SaveIndicator'
import { EditorSkeleton } from './EditorSkeleton'
import { useCreateBlockNote } from '@blocknote/react'
import { BlockNoteView } from '@blocknote/mantine'
import { BlockNoteSchema, defaultBlockSpecs, type PartialBlock } from '@blocknote/core'
import '@blocknote/mantine/style.css'
import './docs-page.css'
import { mermaidBlockSpec } from './docs/MermaidBlock'

const docsSchema = BlockNoteSchema.create({
  blockSpecs: { ...defaultBlockSpecs, mermaid: mermaidBlockSpec() },
})

type DocsBlock = PartialBlock<typeof docsSchema.blockSchema, typeof docsSchema.inlineContentSchema, typeof docsSchema.styleSchema>

function blocksMermaidIn(blocks: DocsBlock[]): DocsBlock[] {
  return blocks.map(b => {
    if (b.type === 'codeBlock' && (b.props as { language?: string } | undefined)?.language === 'mermaid') {
      const source = extractCodeText(b)
      return { type: 'mermaid', props: { source } } as DocsBlock
    }
    if (b.children && b.children.length > 0) {
      return { ...b, children: blocksMermaidIn(b.children as DocsBlock[]) }
    }
    return b
  })
}

function blocksMermaidOut(blocks: DocsBlock[]): DocsBlock[] {
  return blocks.map(b => {
    if (b.type === 'mermaid') {
      const source = (b.props as { source?: string } | undefined)?.source ?? ''
      return {
        type: 'codeBlock',
        props: { language: 'mermaid' },
        content: [{ type: 'text', text: source, styles: {} }],
      } as DocsBlock
    }
    if (b.children && b.children.length > 0) {
      return { ...b, children: blocksMermaidOut(b.children as DocsBlock[]) }
    }
    return b
  })
}

function extractCodeText(block: DocsBlock): string {
  const content = (block as { content?: unknown }).content
  if (typeof content === 'string') return content
  if (Array.isArray(content)) return content.map((c: { text?: string }) => c.text || '').join('')
  return ''
}

interface FileData {
  path: string
  content: string
  size: number
  modifiedAt: string
  writable: boolean
}

interface FileEditorOverlayProps {
  filePath: string
  onClose: () => void
}

export function FileEditorOverlay({ filePath, onClose }: FileEditorOverlayProps) {
  const [file, setFile] = useState<FileData | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [pendingMarkdown, setPendingMarkdown] = useState<string | null>(null)
  const [saveState, setSaveState] = useState<'idle' | 'saving' | 'saved' | 'error'>('idle')
  const [saveError, setSaveError] = useState<string | null>(null)
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    setLoading(true)
    setError(null)
    api.get<FileData>(`/docs/file?path=${encodeURIComponent(filePath)}`)
      .then(data => setFile(data))
      .catch(err => setError(err instanceof Error ? err.message : 'Failed to load file'))
      .finally(() => setLoading(false))
  }, [filePath])

  const performSave = useCallback(async (markdown: string) => {
    if (!file || !file.writable) return
    setSaveState('saving')
    setSaveError(null)
    try {
      await api.put('/docs/file', { path: file.path, content: markdown })
      setSaveState('saved')
      setPendingMarkdown(null)
      setFile(prev => (prev ? { ...prev, content: markdown } : prev))
      setTimeout(() => setSaveState(s => (s === 'saved' ? 'idle' : s)), 1500)
    } catch (err) {
      setSaveState('error')
      setSaveError(err instanceof Error ? err.message : 'Save failed')
    }
  }, [file])

  const handleContentChange = useCallback((markdown: string) => {
    setPendingMarkdown(markdown)
    setSaveState('idle')
    if (saveTimer.current) clearTimeout(saveTimer.current)
    saveTimer.current = setTimeout(() => { performSave(markdown) }, 3000)
  }, [performSave])

  const handleManualSave = useCallback(() => {
    if (saveTimer.current) clearTimeout(saveTimer.current)
    if (pendingMarkdown !== null) performSave(pendingMarkdown)
  }, [pendingMarkdown, performSave])

  useEffect(() => {
    return () => { if (saveTimer.current) clearTimeout(saveTimer.current) }
  }, [file?.path])

  // Escape, a press on the backdrop, the focus trap and focus return all come
  // from ui/Modal (UI SDK Dialog). Opened from inside another dialog (the
  // session viewer, the planning panel) it stacks on top, so Escape closes only
  // this overlay.
  const titleId = useId()
  const displayPath = filePath.replace(/^\/home\/operator\//, '~/')

  return (
    <Modal
      open
      onClose={onClose}
      labelledBy={titleId}
      // Full-sheet on mobile, centered card on desktop.
      panelClassName="flex flex-col inset-0 m-0 h-full max-h-none w-full max-w-none rounded-none overflow-x-hidden overflow-y-hidden bg-surface-0 sm:m-auto sm:h-[85dvh] sm:w-[min(960px,92vw)] sm:rounded-lg"
    >
        {/* Header — quiet meta line, no decorative chrome */}
        <div className="flex items-center justify-between gap-2 border-b border-line bg-surface-1 px-4 py-2">
          <div className="min-w-0 truncate text-xs">
            <span id={titleId} className="font-mono text-fg-0">{displayPath}</span>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            {file && !file.writable && (
              <span className="rounded-xs bg-status-review/15 px-2 py-0.5 text-xs font-medium uppercase tracking-eyebrow text-status-review">
                Read-only
              </span>
            )}
            <SaveIndicator state={saveState} dirty={pendingMarkdown !== null && !!file?.writable} error={saveError} />
            <button
              onClick={handleManualSave}
              disabled={!file?.writable || pendingMarkdown === null || saveState === 'saving'}
              className="inline-flex items-center gap-1.5 rounded-sm bg-accent px-3 py-1 text-xs font-medium text-accent-fg transition hover:bg-accent-hover active:bg-accent-press disabled:cursor-not-allowed disabled:bg-surface-3 disabled:text-fg-3"
            >
              <Save className="h-3 w-3" />
              Save
            </button>
            <IconButton label="Close" size="sm" onClick={onClose}>
              <X aria-hidden="true" className="h-4 w-4" />
            </IconButton>
          </div>
        </div>

        {/* Body */}
        {loading && <EditorSkeleton />}
        {error && (
          <div className="flex flex-1 items-center justify-center px-4">
            <EmptyState
              icon={<FileWarning className="h-5 w-5" aria-hidden="true" />}
              title="Couldn't open this file"
              description={error}
              action={<Button onClick={onClose}>Close</Button>}
            />
          </div>
        )}
        {file && !loading && (
          <EditorPane key={file.path} file={file} onContentChange={handleContentChange} />
        )}
    </Modal>
  )
}

// ── Inline EditorPane (same as DocsPage but self-contained) ──

function EditorPane({ file, onContentChange }: { file: FileData; onContentChange: (md: string) => void }) {
  const editor = useCreateBlockNote({ schema: docsSchema })
  const loadingRef = useRef(true)

  useEffect(() => {
    let cancelled = false
    loadingRef.current = true
    ;(async () => {
      try {
        const parsed = await editor.tryParseMarkdownToBlocks(file.content)
        if (cancelled) return
        const blocks = blocksMermaidIn(parsed as DocsBlock[])
        const safeBlocks = blocks.length > 0 ? blocks : [{ type: 'paragraph' as const }]
        editor.replaceBlocks(editor.document, safeBlocks as Parameters<typeof editor.replaceBlocks>[1])
      } finally {
        setTimeout(() => { loadingRef.current = false }, 50)
      }
    })()
    return () => { cancelled = true }
  }, [file.path, file.content, editor])

  useEffect(() => {
    const handle = editor.onChange(() => {
      if (loadingRef.current) return
      const serializable = blocksMermaidOut(editor.document as DocsBlock[])
      const md = editor.blocksToMarkdownLossy(serializable as Parameters<typeof editor.blocksToMarkdownLossy>[0])
      Promise.resolve(md).then(onContentChange)
    })
    return () => { if (typeof handle === 'function') handle() }
  }, [editor, onContentChange])

  return (
    <div className="docs-editor flex-1 overflow-y-auto bg-surface-0">
      <BlockNoteView editor={editor} theme="dark" />
    </div>
  )
}
