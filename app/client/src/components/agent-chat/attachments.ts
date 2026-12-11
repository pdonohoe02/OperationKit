// ── Picking images and documents for the chat composer (obj 900157 / obj 902815) ──
//
// A screenshot usually arrives on the clipboard, while documents (PDF, CSV, TXT,
// Markdown) arrive via drag-and-drop or the attach button. They all land here,
// are validated against the allowlist (MIME + extension) and size/count caps,
// and are read to a data: URL for the composer preview and message POST.
import {
  ACCEPTED_IMAGE_TYPES,
  MAX_ATTACHMENTS_PER_MESSAGE,
  MAX_DOCUMENT_BYTES,
  MAX_IMAGE_BYTES,
  isImageMediaType,
} from './types'

export interface PendingImage {
  /** Local id, so React keys and removal don't depend on the file name. */
  key: string
  name: string
  media_type: string
  size: number
  /** data:<type>;base64,<…> — preview src (for images) and wire payload in one. */
  dataUrl: string
}
export type PendingAttachment = PendingImage

function extOf(name?: string): string {
  if (!name) return ''
  const dot = name.lastIndexOf('.')
  return dot >= 0 ? name.slice(dot).toLowerCase() : ''
}

/** Resolve a supported canonical MIME type from a File's MIME type and/or extension, or null if unsupported. */
export function resolveAttachmentMediaType(file: { name?: string; type?: string }): string | null {
  const rawType = (file.type || '').split(';')[0].trim().toLowerCase()
  const ext = extOf(file.name)
  if (rawType === 'image/jpg') return 'image/jpeg'
  if (ACCEPTED_IMAGE_TYPES.includes(rawType)) return rawType
  if (rawType === 'application/pdf') return 'application/pdf'
  if (rawType === 'text/csv' || rawType === 'application/csv') return 'text/csv'
  if (rawType === 'text/markdown' || rawType === 'text/x-markdown') return 'text/markdown'
  if (rawType === 'text/plain') {
    if (ext === '.csv') return 'text/csv'
    if (ext === '.md' || ext === '.markdown') return 'text/markdown'
    return 'text/plain'
  }
  // Browsers often report .md with empty MIME or .csv as application/vnd.ms-excel / application/octet-stream
  if (!rawType || rawType === 'application/octet-stream' || rawType === 'application/vnd.ms-excel') {
    if (ext === '.pdf') return 'application/pdf'
    if (ext === '.csv') return 'text/csv'
    if (ext === '.md' || ext === '.markdown') return 'text/markdown'
    if (ext === '.txt') return 'text/plain'
  }
  return null
}

export function isAcceptedImage(file: { name?: string; type?: string }): boolean {
  return resolveAttachmentMediaType(file) !== null
}

export const isAcceptedAttachment = isAcceptedImage

/** Why this file can't be attached, in words the person can act on. */
export function rejectReason(file: { name?: string; type?: string; size?: number }): string | null {
  const label = file.name || 'That file'
  const mediaType = resolveAttachmentMediaType(file)
  if (!mediaType) {
    return `${label} is not a supported file. Attach an image (PNG, JPEG, GIF, WebP) or document (PDF, CSV, TXT, MD).`
  }
  const maxBytes = isImageMediaType(mediaType) ? MAX_IMAGE_BYTES : MAX_DOCUMENT_BYTES
  if ((file.size ?? 0) > maxBytes) return `${label} is too big (5 MB max).`
  return null
}

export function readAsDataUrl(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader()
    r.onerror = () => reject(new Error('That file could not be read.'))
    r.onload = () => resolve(String(r.result ?? ''))
    r.readAsDataURL(file)
  })
}

let seq = 0

/**
 * Turn a FileList (or any File array) into attachments, keeping the first
 * `MAX_ATTACHMENTS_PER_MESSAGE - alreadyAttached` files and reporting the first
 * reason anything was left out.
 */
export async function collectImages(
  files: ArrayLike<File>,
  alreadyAttached: number,
): Promise<{ images: PendingImage[]; error: string | null }> {
  const all = Array.from(files)
  const images: PendingImage[] = []
  let error: string | null = null
  let room = Math.max(0, MAX_ATTACHMENTS_PER_MESSAGE - alreadyAttached)
  for (const f of all) {
    const why = rejectReason(f)
    if (why) {
      error ??= why
      continue
    }
    if (room === 0) {
      error ??= `You can attach up to ${MAX_ATTACHMENTS_PER_MESSAGE} files per message.`
      continue
    }
    const mediaType = resolveAttachmentMediaType(f) ?? 'image/png'
    room -= 1
    try {
      const dataUrl = await readAsDataUrl(f)
      seq += 1
      const fallbackName = isImageMediaType(mediaType)
        ? `screenshot-${seq}.png`
        : `document-${seq}.${mediaType === 'application/pdf' ? 'pdf' : mediaType === 'text/csv' ? 'csv' : mediaType === 'text/markdown' ? 'md' : 'txt'}`
      images.push({
        key: `att-${Date.now()}-${seq}`,
        // A clipboard paste often has no name at all ("image.png" at best).
        name: f.name || fallbackName,
        media_type: mediaType,
        size: f.size ?? 0,
        dataUrl,
      })
    } catch {
      error ??= `${f.name || 'That file'} could not be read.`
      room += 1
    }
  }
  return { images, error }
}

export const collectAttachments = collectImages

/** What POST /agents/:slug/messages wants. */
export function toWireImages(images: PendingImage[]): { name: string; media_type: string; data: string }[] {
  return images.map(i => ({ name: i.name, media_type: i.media_type, data: i.dataUrl }))
}

export function humanSize(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`
  return `${bytes} B`
}
