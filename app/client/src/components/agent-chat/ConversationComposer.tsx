import { useLayoutEffect, useRef, type ClipboardEvent, type HTMLAttributes, type KeyboardEvent, type RefObject } from 'react'
import { FileText, Mic, Paperclip, Square, X } from 'lucide-react'
import { composerEnterKeyHint, enterSends } from '../../lib/composerKeys'
import { fitComposerHeight } from '../../lib/composerFit'
import { Button, IconButton, cn } from '../ui'
import { humanSize, type PendingImage } from './attachments'
import { STICK_TO_END_PX } from './chat-helpers'
import { PasteSecretGuard } from './PasteSecretGuard'
import { SEND_AGAIN_QUESTION } from './thread-merge'
import { ATTACHMENT_FILE_ACCEPT, documentBadgeLabel, isImageMediaType, type ChatAgentInfo } from './types'

export interface ConversationComposerProps {
  agent: ChatAgentInfo
  msgKey: string
  text: string
  onChangeText: (next: string) => void
  images: PendingImage[]
  onRemoveImage: (key: string) => void
  onAddFiles: (files: ArrayLike<File>) => void
  onPaste: (e: ClipboardEvent<HTMLTextAreaElement>) => void
  isDragging: boolean
  dropProps: HTMLAttributes<HTMLFormElement>
  compact: boolean
  composerMax: number
  keyboardTouch: boolean
  keyboardHeight: number | null
  inputRef: RefObject<HTMLTextAreaElement | null>
  scrollerRef: RefObject<HTMLDivElement | null>
  sendError: string | null
  notice: string | null
  askAgain: { key: string; text: string; voice: boolean } | null
  onDismissAskAgain: () => void
  onConfirmSendAgain: () => void
  working: boolean
  stopping: boolean
  queuedCount: number
  queuedRowCount: number
  onStop: () => void
  onDiscardQueued: (n: number) => void
  onSend: () => void
  dictation: {
    supported: boolean
    listening: boolean
    interim: string
    error: string | null
    toggle: () => void
  }
  voiceDraft: boolean
  onSilenceSpoken: () => void
  /** obj 902617: the side thread this box sends into (null = the main conversation), for the paste guard's save. */
  threadId?: number | null
}

export function ConversationComposer({
  agent,
  msgKey,
  text,
  onChangeText,
  images,
  onRemoveImage,
  onAddFiles,
  onPaste,
  isDragging,
  dropProps,
  compact,
  composerMax,
  keyboardTouch,
  keyboardHeight,
  inputRef,
  scrollerRef,
  sendError,
  notice,
  askAgain,
  onDismissAskAgain,
  onConfirmSendAgain,
  working,
  stopping,
  queuedCount,
  queuedRowCount,
  onStop,
  onDiscardQueued,
  onSend,
  dictation,
  voiceDraft,
  onSilenceSpoken,
  threadId = null,
}: ConversationComposerProps) {
  const filePicker = useRef<HTMLInputElement>(null)

  // Autosize the composer: grow with its content (typed, pasted or prefilled)
  // up to COMPOSER_MAX_PX, then scroll inside. Runs before paint so the box
  // never flashes at the old height; clearing the text shrinks it back.
  useLayoutEffect(() => {
    const el = inputRef.current
    if (!el) return
    const list = scrollerRef.current
    const atEnd = !!list && list.scrollHeight - list.scrollTop - list.clientHeight < STICK_TO_END_PX
    const boxTop = el.scrollTop
    const caretAtEnd = el.selectionStart === el.value.length
    el.style.height = 'auto'
    let height = Math.min(el.scrollHeight, composerMax)
    el.style.height = `${height}px`
    if (compact && keyboardHeight !== null && list) {
      height = fitComposerHeight(height, list.clientHeight, keyboardHeight)
      el.style.height = `${height}px`
    }
    const scrolls = el.scrollHeight > height
    el.style.overflowY = scrolls ? 'auto' : 'hidden'
    el.scrollTop = !scrolls ? 0 : caretAtEnd ? el.scrollHeight : boxTop
    if (list && atEnd) list.scrollTop = list.scrollHeight
  }, [text, composerMax, compact, keyboardHeight, images.length, inputRef, scrollerRef])

  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    // Desktop: Enter sends. Phone: Return is a new line, Send is the button (obj 901376).
    if (enterSends(e, keyboardTouch)) {
      e.preventDefault()
      onSend()
    }
  }

  // On a phone, tapping Attach / Stop / Send must not take focus from the box:
  // that would drop the keyboard and move the button mid-tap (obj 901376).
  const keepKeyboard = (e: { preventDefault: () => void }) => { if (keyboardTouch) e.preventDefault() }

  return (
    <form
      data-compact={compact ? 'true' : undefined}
      className={cn(
        'chat-composer-box chat-composer-form shrink-0 bg-canvas transition-colors duration-fast',
        // Layout <main> already clears bottom tabs and env(safe-area-inset-bottom)
        // across bottom-tab, edge-rail and sm:+ shells (obj 902749/902781), so keep
        // tight form padding here instead of double-counting safe-area-inset-bottom.
        compact ? 'py-0.5' : 'pb-2 pt-2 sm:pb-3',
      )}
      onSubmit={e => { e.preventDefault(); onSend() }}
      {...dropProps}
    >
      <div className="chat-composer-inner px-3 sm:px-6">
      <div className="mx-auto max-w-[760px]">
        {sendError && <p role="alert" className="mb-2 text-sm text-danger">{sendError}</p>}
        {notice && <p role="status" data-testid="duplicate-note" className="mb-2 text-xs text-fg-2">{notice}</p>}
        {/* obj 902617: a pasted key is offered a secure save instead of going out as chat text. */}
        <PasteSecretGuard slug={agent.slug} threadId={threadId} text={text} onChangeText={onChangeText} />
        {askAgain && askAgain.key === msgKey && (
          <div role="group" aria-label="Send again?" data-testid="send-again-prompt" className="mb-2 flex flex-wrap items-center gap-2 rounded-md border border-line bg-surface-2 px-3 py-2 text-sm text-fg-1">
            <span className="mr-auto">{SEND_AGAIN_QUESTION}</span>
            <Button type="button" size="sm" variant="ghost" onClick={onDismissAskAgain}>No</Button>
            <Button type="button" size="sm" variant="primary" onClick={onConfirmSendAgain}>Send again</Button>
          </div>
        )}
        <div
          data-testid="chat-composer"
          data-state={isDragging ? 'drop' : images.length > 0 ? 'attached' : 'idle'}
          className={cn(
            'chat-composer-frame relative flex flex-col gap-2 rounded-composer border bg-field p-2 transition-colors duration-fast',
            isDragging
              ? 'border-dashed border-accent-solid bg-accent-tint'
              : 'border-line-strong focus-within:border-accent-focus',
          )}
        >
          {isDragging && (
            <div
              role="status"
              data-testid="chat-drop-zone"
              className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center gap-2 rounded-composer px-3 text-center text-label text-accent-text"
            >
              <Paperclip aria-hidden="true" className="h-4 w-4 shrink-0" />
              Drop images or documents here (PNG, JPEG, GIF, WebP, PDF, CSV, TXT, MD)
            </div>
          )}
          {images.length > 0 && (
            <ul aria-label="Attached files" className={cn('flex gap-1.5 overflow-x-auto [scrollbar-width:none] sm:flex-wrap sm:overflow-visible [&::-webkit-scrollbar]:hidden', isDragging && 'invisible')}>
              {images.map(i => {
                const isImg = isImageMediaType(i.media_type)
                return (
                  <li
                    key={i.key}
                    data-testid="attached-file"
                    data-attachment-kind={isImg ? 'image' : 'document'}
                    className={cn(
                      'flex shrink-0 items-center gap-2 rounded-md border border-line-default bg-raised pl-1.5 pr-1 text-label text-primary',
                      compact ? 'min-h-[40px] sm:h-8 sm:min-h-0' : 'min-h-[44px] sm:h-10 sm:min-h-0',
                    )}
                  >
                    {isImg ? (
                      <img src={i.dataUrl} alt={i.name} title={`${i.name} · ${humanSize(i.size)}`} className={cn('rounded-sm object-cover', compact ? 'h-6 w-6' : 'h-8 w-8')} />
                    ) : (
                      <span
                        aria-hidden="true"
                        className="inline-flex h-7 shrink-0 items-center gap-1 rounded bg-surface-2 px-1.5 text-xs font-semibold uppercase tracking-eyebrow text-fg-2"
                      >
                        <FileText className="h-3.5 w-3.5" />
                        {documentBadgeLabel(i.media_type, i.name)}
                      </span>
                    )}
                    <span className="max-w-[160px] truncate">{i.name}</span>
                    <span className="hidden shrink-0 text-caption text-tertiary sm:inline">{humanSize(i.size)}</span>
                    <button
                      type="button"
                      aria-label={`Remove ${i.name}`}
                      onClick={() => onRemoveImage(i.key)}
                      className="grid h-10 w-10 shrink-0 place-items-center rounded-sm text-tertiary transition-colors duration-fast hover:bg-hover hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-focus sm:h-6 sm:w-6 [@media(pointer:coarse)]:h-10 [@media(pointer:coarse)]:w-10"
                    >
                      <X aria-hidden="true" className="h-3.5 w-3.5" />
                    </button>
                  </li>
                )
              })}
            </ul>
          )}
          <label htmlFor="agent-chat-input" className="sr-only">Message {agent.name}</label>
          <textarea
            id="agent-chat-input"
            ref={inputRef}
            rows={1}
            value={text}
            onChange={e => onChangeText(e.target.value)}
            onKeyDown={onKey}
            onPaste={onPaste}
            enterKeyHint={composerEnterKeyHint(keyboardTouch)}
            placeholder={`Message ${agent.name}…`}
            className={cn(
              'max-h-60 w-full min-w-0 resize-none border-0 bg-transparent px-1.5 text-lg text-primary outline-none placeholder:text-tertiary disabled:opacity-60 sm:text-body',
              compact ? 'min-h-[24px] py-0' : 'min-h-[28px] py-1',
              isDragging && 'invisible',
            )}
          />
          <div className={cn('chat-composer-actions flex min-w-0 items-center gap-1', isDragging && 'invisible')}>
            <input
              ref={filePicker}
              type="file"
              accept={ATTACHMENT_FILE_ACCEPT}
              multiple
              className="hidden"
              data-testid="agent-chat-file-input"
              onChange={e => {
                const files = e.target.files
                if (files && files.length) onAddFiles(files)
                e.target.value = ''
              }}
            />
            <IconButton type="button" label="Attach an image or document" onMouseDown={keepKeyboard} onClick={() => filePicker.current?.click()} className="shrink-0">
              <Paperclip aria-hidden="true" className="h-5 w-5" />
            </IconButton>
            {dictation.supported && (
              <IconButton
                type="button"
                variant={dictation.listening ? 'secondary' : 'ghost'}
                label={dictation.listening ? 'Stop dictation' : 'Dictate a message'}
                aria-pressed={dictation.listening}
                data-testid="dictation-toggle"
                onMouseDown={keepKeyboard}
                onClick={() => { onSilenceSpoken(); dictation.toggle() }}
                className={cn('shrink-0', dictation.listening && 'text-danger')}
              >
                <Mic aria-hidden="true" className={cn('h-5 w-5', dictation.listening && 'animate-pulse')} />
              </IconButton>
            )}
            <span className="flex-1" />
            {working && (
              <Button
                type="button"
                variant="secondary"
                size="sm"
                onMouseDown={keepKeyboard}
                onClick={onStop}
                loading={stopping}
                aria-label={queuedCount > 0 ? `Stop ${agent.name}'s reply (your queued messages are kept and wait for you)` : `Stop ${agent.name}'s reply`}
                leftIcon={<Square aria-hidden="true" className="h-3.5 w-3.5 fill-current" />}
                className="min-h-[40px] sm:min-h-[32px]"
              >
                Stop
              </Button>
            )}
            <Button type="submit" variant="primary" size="sm" onMouseDown={keepKeyboard} disabled={!text.trim() && images.length === 0} className="min-h-[40px] sm:min-h-[32px]">
              Send
            </Button>
          </div>
        </div>
        {dictation.listening && (
          <p role="status" data-testid="dictation-status" className="mt-1.5 truncate text-xs text-fg-2">
            Listening{dictation.interim ? `: ${dictation.interim}` : '. Speak, then tap the mic to stop.'}
          </p>
        )}
        {!dictation.listening && dictation.error && <p role="alert" className="mt-1.5 text-xs text-danger">{dictation.error}</p>}
        {!dictation.listening && voiceDraft && !compact && (
          <p data-testid="dictation-hint" className="mt-1.5 text-xs text-fg-2">Dictated: check the words, then Send. Voice can't approve payments, credentials, DNS or Access changes, or a deploy.</p>
        )}
        {working && queuedCount > 0 && queuedRowCount > 0 && (
          <p className="mt-1.5 text-xs text-fg-2">
            Stop keeps your queued {queuedRowCount === 1 ? 'message' : 'messages'}; {queuedRowCount === 1 ? 'it waits' : 'they wait'} for you to send {queuedRowCount === 1 ? 'it' : 'them'}.{' '}
            <button
              type="button"
              onClick={() => onDiscardQueued(queuedRowCount)}
              className="text-accent underline-offset-2 hover:text-accent-hover hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/50"
            >
              Stop and discard queued
            </button>
          </p>
        )}
        <p className="mt-1.5 hidden px-1 text-caption text-tertiary sm:block">Enter to send · Shift+Enter for a new line · paste, drag or attach images or documents (PDF, CSV, TXT, MD) · Email and calendar are always drafts until you press Send.</p>
      </div>
      </div>
    </form>
  )
}
