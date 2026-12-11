import { useId, useRef, useState, type DragEvent, type KeyboardEvent, type ReactNode } from 'react'
import { FileText, ImageIcon } from 'lucide-react'
import { cn } from './cn'
import { CalmIcon } from './icons'
import { FOCUS_RING } from './Button'

/* ─────────────────────────────────────────────────────────
   Composer (Figma 32:50, obj 902310) — the chat message box.
   States drawn in the design:
     default    placeholder, attach + disabled send
     focused    accent-focus border
     typing     send turns accent (white arrow)
     drop-zone  a file dragged over it: dashed accent border on the accent
                tint, "Drop files here to attach them to this message"
                (Operator, comment 7)
     attached   file chips above the text, each with a remove button
     running    the send button becomes Stop
     disabled   bg-inset, nothing reacts
   `to` is the line above the box ("To General · it hands your
   request to the right bot", comment 3).

   Controlled: the parent owns `value` and `files`. Dropped or picked files
   reach `onAddFiles`; the parent decides what it accepts. Enter sends,
   Shift+Enter is a new line.
   ───────────────────────────────────────────────────────── */

export interface ComposerFile {
  name: string
  /** Bytes; shown as "1.2 MB" when given. */
  size?: number
  /** True for images (a picture icon instead of a page). */
  image?: boolean
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`
  return `${(n / (1024 * 1024)).toFixed(1)} MB`
}

export function Composer({
  value,
  onChange,
  onSubmit,
  placeholder = 'Message…',
  to,
  files = [],
  onAddFiles,
  onRemoveFile,
  running,
  onStop,
  disabled,
  dragActive: forcedDrag,
  accept,
  label = 'Message',
  className,
}: {
  value: string
  onChange: (next: string) => void
  onSubmit: () => void
  placeholder?: string
  /** The line above the box: who the message goes to. */
  to?: ReactNode
  files?: ComposerFile[]
  /** Without it there is no attach button and drops are ignored. */
  onAddFiles?: (files: File[]) => void
  onRemoveFile?: (index: number) => void
  /** A reply is being written: Send becomes Stop. */
  running?: boolean
  onStop?: () => void
  disabled?: boolean
  /** Force the drop-zone look (the components preview). */
  dragActive?: boolean
  /** `accept` for the file picker, e.g. "image/*,.pdf". */
  accept?: string
  /** Accessible name of the text box. */
  label?: string
  className?: string
}) {
  const [dragging, setDragging] = useState(false)
  const depth = useRef(0)
  const fileInput = useRef<HTMLInputElement>(null)
  const hintId = useId()
  const canAttach = !!onAddFiles && !disabled
  const showDrop = canAttach && (forcedDrag || dragging)
  const canSend = !disabled && !running && (value.trim().length > 0 || files.length > 0)

  const hasFiles = (e: DragEvent) => Array.from(e.dataTransfer?.types ?? []).includes('Files')
  const onDragEnter = (e: DragEvent) => {
    if (!canAttach || !hasFiles(e)) return
    e.preventDefault()
    depth.current += 1
    setDragging(true)
  }
  const onDragOver = (e: DragEvent) => {
    if (!canAttach || !hasFiles(e)) return
    e.preventDefault()
    e.dataTransfer.dropEffect = 'copy'
  }
  const onDragLeave = () => {
    if (!canAttach) return
    depth.current = Math.max(0, depth.current - 1)
    if (depth.current === 0) setDragging(false)
  }
  const onDrop = (e: DragEvent) => {
    if (!canAttach) return
    e.preventDefault()
    depth.current = 0
    setDragging(false)
    const dropped = Array.from(e.dataTransfer?.files ?? [])
    if (dropped.length) onAddFiles!(dropped)
  }
  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault()
      if (canSend) onSubmit()
    }
  }

  return (
    <div className={cn('flex flex-col gap-1.5', className)}>
      {to && <p className="px-1 text-caption text-secondary">{to}</p>}
      <div
        data-testid="composer"
        data-state={disabled ? 'disabled' : showDrop ? 'drop' : running ? 'running' : 'idle'}
        onDragEnter={onDragEnter}
        onDragOver={onDragOver}
        onDragLeave={onDragLeave}
        onDrop={onDrop}
        className={cn(
          'relative flex flex-col gap-2 rounded-composer border bg-field p-2.5 transition-colors duration-fast ease-out',
          disabled
            ? 'border-line-default bg-inset'
            : showDrop
              ? 'border-dashed border-accent-solid bg-accent-tint'
              : 'border-line-strong focus-within:border-accent-focus',
        )}
      >
        {showDrop && (
          <div
            role="status"
            className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center gap-2 rounded-composer text-label text-accent-text"
          >
            <CalmIcon name="attach" />
            Drop files here to attach them to this message
          </div>
        )}
        {files.length > 0 && (
          <ul aria-label="Attached files" className={cn('flex flex-wrap gap-1.5', showDrop && 'invisible')}>
            {files.map((f, i) => (
              <li
                key={`${f.name}-${i}`}
                className="flex h-8 max-w-[240px] items-center gap-2 rounded-md border border-line-default bg-raised pl-2 pr-1 text-label text-primary"
              >
                {f.image ? <ImageIcon aria-hidden="true" className="h-4 w-4 shrink-0 text-secondary" /> : <FileText aria-hidden="true" className="h-4 w-4 shrink-0 text-secondary" />}
                <span className="min-w-0 truncate">{f.name}</span>
                {typeof f.size === 'number' && <span className="shrink-0 text-caption text-tertiary">{formatBytes(f.size)}</span>}
                {onRemoveFile && (
                  <button
                    type="button"
                    aria-label={`Remove ${f.name}`}
                    onClick={() => onRemoveFile(i)}
                    className={cn('grid h-6 w-6 shrink-0 place-items-center rounded-sm text-tertiary hover:bg-hover hover:text-primary', FOCUS_RING)}
                  >
                    <CalmIcon name="close" size="sm" />
                  </button>
                )}
              </li>
            ))}
          </ul>
        )}
        <textarea
          aria-label={label}
          aria-describedby={canAttach ? hintId : undefined}
          rows={1}
          value={value}
          disabled={disabled}
          placeholder={placeholder}
          onChange={(e) => onChange(e.target.value)}
          onKeyDown={onKeyDown}
          className={cn(
            'max-h-48 min-h-[24px] w-full resize-none border-0 bg-transparent px-1 text-lg text-primary outline-none placeholder:text-tertiary sm:text-body',
            'disabled:cursor-not-allowed disabled:text-disabled',
            showDrop && 'invisible',
          )}
        />
        {canAttach && <span id={hintId} className="sr-only">You can also drag files onto the message box.</span>}
        <div className={cn('flex items-center gap-1', showDrop && 'invisible')}>
          {onAddFiles && (
            <>
              <button
                type="button"
                aria-label="Attach files"
                disabled={!canAttach}
                onClick={() => fileInput.current?.click()}
                className={cn(
                  'grid h-8 w-8 place-items-center rounded-md text-secondary transition-colors duration-fast hover:bg-hover hover:text-primary disabled:text-disabled disabled:hover:bg-transparent',
                  FOCUS_RING,
                )}
              >
                <CalmIcon name="attach" />
              </button>
              <input
                ref={fileInput}
                type="file"
                multiple
                accept={accept}
                tabIndex={-1}
                aria-hidden="true"
                className="hidden"
                onChange={(e) => {
                  const picked = Array.from(e.target.files ?? [])
                  if (picked.length) onAddFiles(picked)
                  e.target.value = ''
                }}
              />
            </>
          )}
          <span className="flex-1" />
          {running ? (
            <button
              type="button"
              aria-label="Stop"
              onClick={onStop}
              className={cn('grid h-8 w-8 place-items-center rounded-md bg-inverse text-on-inverse transition-opacity duration-fast hover:opacity-90', FOCUS_RING)}
            >
              <CalmIcon name="stop" size="sm" fill="currentColor" />
            </button>
          ) : (
            <button
              type="button"
              aria-label="Send"
              disabled={!canSend}
              onClick={onSubmit}
              className={cn(
                'grid h-8 w-8 place-items-center rounded-md transition-colors duration-fast',
                'bg-accent text-accent-fg hover:bg-accent-hover active:bg-accent-press',
                'disabled:cursor-not-allowed disabled:bg-inset disabled:text-disabled',
                FOCUS_RING,
              )}
            >
              <CalmIcon name="send" />
            </button>
          )}
        </div>
      </div>
    </div>
  )
}
