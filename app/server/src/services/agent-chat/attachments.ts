// ── Images in the built-in agent chat (obj 900157) ──
//
// Casey pasted a screenshot into the chat and the agent answered that it could
// not open screenshots. Nothing was broken in an upload endpoint — the chat had
// no image path at all: the composer was a bare textarea, the POST route read
// only `text`, and the history the model saw was plain strings.
//
// An image arrives as base64 on the message POST (a screenshot paste has no file
// on disk to point at, so there is nothing to multipart). It is validated here —
// declared type must be in the allowlist AND must match the actual magic bytes —
// then stored as bytes in this install's own database next to the message it
// belongs to, exactly like the message text. It is handed back to the browser
// through one owner-checked route and handed to the model as a real image
// content block.
import path from 'path'
import { getDb } from '../../db/index.js'
import { lanePredicate, laneThreadId, MAIN_LANE, type ChatLane } from './threads.js'
import { extractCsv, extractPdf, extractText, UnsupportedFileError } from '../doc-ingest/extract.js'
import { redactText } from '../secret-redaction.js'

import {
  ALLOWED_IMAGE_TYPES,
  MAX_ATTACHMENTS_PER_MESSAGE,
  MAX_DOCUMENT_BYTES,
  MAX_IMAGE_BYTES,
  MAX_IMAGES_PER_MESSAGE,
  isImageMediaType,
  type AllowedAttachmentType,
  type AllowedDocumentType,
  type AllowedImageType,
  type StoredAttachment,
  type StoredImage,
} from '../../../../shared/types-agent-chat.js'

export {
  ALLOWED_ATTACHMENT_TYPES,
  ALLOWED_DOCUMENT_TYPES,
  ALLOWED_IMAGE_TYPES,
  MAX_ATTACHMENTS_PER_MESSAGE,
  MAX_DOCUMENT_BYTES,
  MAX_IMAGE_BYTES,
  MAX_IMAGES_PER_MESSAGE,
  isDocumentMediaType,
  isImageMediaType,
  type AllowedAttachmentType,
  type AllowedDocumentType,
  type AllowedImageType,
  type StoredAttachment,
  type StoredImage,
} from '../../../../shared/types-agent-chat.js'

/** What the browser sends for an image: base64 (bare or as a data: URL). */
export interface IncomingImage {
  name: string
  media_type: AllowedImageType
  /** Bare base64, no data: prefix. */
  data: string
  bytes: Buffer
  /** obj 901028: accessibility text set by whoever attached the image (a bot tool call). */
  alt_text?: string | null
}

/** What the browser sends for any chat attachment: image or document (obj 902815). */
export interface IncomingAttachment {
  name: string
  media_type: AllowedAttachmentType
  /** Bare base64, no data: prefix. */
  data: string
  bytes: Buffer
  /** obj 901028: accessibility text set by whoever attached an image (a bot tool call). */
  alt_text?: string | null
}

/** A rejected attachment — the route turns this into a 400 the person can act on. */
export class ImageRejected extends Error {}

const DATA_URL = /^data:([a-zA-Z0-9.+/-]+);base64,/

/** The real type of these bytes, by magic number — never the caller's word for it. */
export function sniffImageType(b: Buffer): AllowedImageType | null {
  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'image/png'
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg'
  if (b.length >= 6 && b.subarray(0, 6).toString('latin1').match(/^GIF8[79]a$/)) return 'image/gif'
  if (b.length >= 12 && b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp'
  return null
}

export function cleanName(raw: unknown, fallback: string): string {
  const s = typeof raw === 'string' ? raw.trim() : ''
  if (!s) return fallback
  // A name is only ever shown as a label; strip anything path-like.
  return s.replace(/[\\/]/g, '_').slice(0, 120)
}

/**
 * The same bytes-decide-the-type check `parseOne` applies to a pasted image,
 * for bytes read off disk instead (obj 901028's attach_image tool: a card
 * artifact or knowledge-base path). Throws ImageRejected.
 */
export function validateImageBytes(bytes: Buffer, nameHint: string): IncomingImage {
  if (bytes.length === 0) throw new ImageRejected(`${nameHint} is empty.`)
  if (bytes.length > MAX_IMAGE_BYTES) throw new ImageRejected(`${nameHint} is too big (5 MB max).`)
  const sniffed = sniffImageType(bytes)
  if (!sniffed) throw new ImageRejected(`${nameHint} is not a PNG, JPEG, GIF or WebP image.`)
  return { name: cleanName(nameHint, `image.${sniffed.split('/')[1].replace('jpeg', 'jpg')}`), media_type: sniffed, data: bytes.toString('base64'), bytes }
}

function parseOne(raw: unknown, index: number): IncomingImage {
  if (!raw || typeof raw !== 'object') throw new ImageRejected('Each image must be an object with a data field.')
  const o = raw as Record<string, unknown>
  let b64 = typeof o.data === 'string' ? o.data.trim() : ''
  if (!b64) throw new ImageRejected('An attached image had no data.')
  let declared = typeof o.media_type === 'string' ? o.media_type.trim().toLowerCase() : ''
  const m = DATA_URL.exec(b64)
  if (m) {
    if (!declared) declared = m[1].toLowerCase()
    b64 = b64.slice(m[0].length)
  }
  b64 = b64.replace(/\s+/g, '')
  if (declared === 'image/jpg') declared = 'image/jpeg'
  if (declared && !(ALLOWED_IMAGE_TYPES as readonly string[]).includes(declared)) {
    throw new ImageRejected(`${cleanName(o.name, `Image ${index + 1}`)} is a ${declared}. Attach a PNG, JPEG, GIF or WebP.`)
  }
  // Reject before decoding: base64 is ~4/3 of the bytes, so this also caps memory.
  if (b64.length > Math.ceil((MAX_IMAGE_BYTES * 4) / 3) + 8) {
    throw new ImageRejected(`${cleanName(o.name, `Image ${index + 1}`)} is too big (5 MB max).`)
  }
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(b64)) throw new ImageRejected('An attached image was not valid base64.')
  const bytes = Buffer.from(b64, 'base64')
  if (bytes.length === 0) throw new ImageRejected('An attached image was empty.')
  if (bytes.length > MAX_IMAGE_BYTES) throw new ImageRejected(`${cleanName(o.name, `Image ${index + 1}`)} is too big (5 MB max).`)
  const sniffed = sniffImageType(bytes)
  if (!sniffed) throw new ImageRejected(`${cleanName(o.name, `Image ${index + 1}`)} is not a PNG, JPEG, GIF or WebP image.`)
  if (declared && declared !== sniffed) {
    throw new ImageRejected(`${cleanName(o.name, `Image ${index + 1}`)} says it is ${declared} but the file is a ${sniffed}.`)
  }
  const ext = sniffed.split('/')[1].replace('jpeg', 'jpg')
  return {
    name: cleanName(o.name, `screenshot-${index + 1}.${ext}`),
    media_type: sniffed,
    // Re-encode from the decoded bytes so what we store, serve and send to the
    // model is byte-identical and canonically padded.
    data: bytes.toString('base64'),
    bytes,
  }
}

/** Validate the `images` field of a message POST (image-only, e.g. bot attach_image tool). Throws ImageRejected. */
export function parseIncomingImages(raw: unknown): IncomingImage[] {
  if (raw == null) return []
  if (!Array.isArray(raw)) throw new ImageRejected('images must be a list.')
  if (raw.length > MAX_IMAGES_PER_MESSAGE) {
    throw new ImageRejected(`Attach up to ${MAX_IMAGES_PER_MESSAGE} images per message.`)
  }
  return raw.map(parseOne)
}

/** Max extracted characters handed to the model per attached document (obj 902815). */
export const MAX_EXTRACTED_DOC_CHARS = 24_000

const SUPPORTED_LIST_LABEL = 'an image (PNG, JPEG, GIF or WebP) or document (PDF, CSV, TXT, MD)'

/** True when bytes look like readable UTF-8/ASCII text (no NUL bytes, not an obvious binary). */
function looksLikeText(bytes: Buffer): boolean {
  // Reject NUL bytes (covers executables, ZIPs, Office binaries, PNG/JPEG/etc.).
  const sampleLen = Math.min(bytes.length, 8192)
  let suspicious = 0
  for (let i = 0; i < sampleLen; i++) {
    const c = bytes[i]
    if (c === 0x00) return false
    // Disallow non-whitespace C0 control chars
    if (c < 0x09 || (c > 0x0d && c < 0x20)) suspicious++
  }
  return sampleLen === 0 || suspicious / sampleLen < 0.05
}

function docTypeFromExtension(name: string): AllowedDocumentType | null {
  const ext = path.extname(name).toLowerCase()
  if (ext === '.pdf') return 'application/pdf'
  if (ext === '.csv') return 'text/csv'
  if (ext === '.md' || ext === '.markdown') return 'text/markdown'
  if (ext === '.txt') return 'text/plain'
  return null
}

function normalizeDeclaredDocumentType(declared: string, name: string): AllowedDocumentType | null {
  const d = declared.split(';')[0].trim().toLowerCase()
  const byExt = docTypeFromExtension(name)
  if (d === 'application/pdf') return 'application/pdf'
  if (d === 'text/csv' || d === 'application/csv') return 'text/csv'
  if (d === 'text/markdown' || d === 'text/x-markdown') return 'text/markdown'
  if (d === 'text/plain') {
    if (byExt === 'text/csv' || byExt === 'text/markdown') return byExt
    return 'text/plain'
  }
  // Windows/Excel often reports .csv as application/vnd.ms-excel or browsers send application/octet-stream / ""
  if ((d === 'application/vnd.ms-excel' || d === 'application/octet-stream' || d === '') && byExt) {
    return byExt
  }
  return null
}

function isPdfBytes(bytes: Buffer): boolean {
  return bytes.length >= 5 && bytes.subarray(0, 5).toString('latin1') === '%PDF-'
}

function parseOneAttachment(raw: unknown, index: number): IncomingAttachment {
  if (!raw || typeof raw !== 'object') throw new ImageRejected('Each attachment must be an object with a data field.')
  const o = raw as Record<string, unknown>
  const label = cleanName(o.name, `Attachment ${index + 1}`)
  let b64 = typeof o.data === 'string' ? o.data.trim() : ''
  if (!b64) throw new ImageRejected(`${label} had no data.`)
  let declared = typeof o.media_type === 'string' ? o.media_type.trim().toLowerCase() : ''
  const m = DATA_URL.exec(b64)
  if (m) {
    if (!declared) declared = m[1].toLowerCase()
    b64 = b64.slice(m[0].length)
  }
  b64 = b64.replace(/\s+/g, '')
  const declaredBase = declared.split(';')[0].trim().toLowerCase()
  const normalizedImgDeclared = declaredBase === 'image/jpg' ? 'image/jpeg' : declaredBase

  const declaredIsImage = (ALLOWED_IMAGE_TYPES as readonly string[]).includes(normalizedImgDeclared)
  const declaredDoc = normalizeDeclaredDocumentType(declaredBase, typeof o.name === 'string' ? o.name : '')

  if (declaredBase && !declaredIsImage && !declaredDoc) {
    throw new ImageRejected(`${label} is a ${declaredBase}. Attach ${SUPPORTED_LIST_LABEL}.`)
  }

  const maxBytes = declaredIsImage ? MAX_IMAGE_BYTES : MAX_DOCUMENT_BYTES
  if (b64.length > Math.ceil((maxBytes * 4) / 3) + 8) {
    throw new ImageRejected(`${label} is too big (5 MB max).`)
  }
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(b64)) throw new ImageRejected(`${label} was not valid base64.`)
  const bytes = Buffer.from(b64, 'base64')
  if (bytes.length === 0) throw new ImageRejected(`${label} is empty.`)
  if (bytes.length > maxBytes) throw new ImageRejected(`${label} is too big (5 MB max).`)

  // 1. Sniff image magic bytes first.
  const sniffedImg = sniffImageType(bytes)
  if (sniffedImg) {
    if (declaredIsImage && normalizedImgDeclared !== sniffedImg) {
      throw new ImageRejected(`${label} says it is ${normalizedImgDeclared} but the file is a ${sniffedImg}.`)
    }
    if (declaredDoc) {
      throw new ImageRejected(`${label} says it is ${declaredDoc} but the file is a ${sniffedImg}.`)
    }
    const ext = sniffedImg.split('/')[1].replace('jpeg', 'jpg')
    return {
      name: cleanName(o.name, `screenshot-${index + 1}.${ext}`),
      media_type: sniffedImg,
      data: bytes.toString('base64'),
      bytes,
    }
  }

  // If caller declared an image MIME, bytes did not match any supported image.
  if (declaredIsImage) {
    throw new ImageRejected(`${label} is not a PNG, JPEG, GIF or WebP image.`)
  }

  // 2. Sniff PDF magic bytes.
  if (isPdfBytes(bytes)) {
    if (declaredDoc && declaredDoc !== 'application/pdf') {
      throw new ImageRejected(`${label} says it is ${declaredDoc} but the file is a PDF.`)
    }
    return {
      name: cleanName(o.name, `document-${index + 1}.pdf`),
      media_type: 'application/pdf',
      data: bytes.toString('base64'),
      bytes,
    }
  }

  if (declaredDoc === 'application/pdf') {
    throw new ImageRejected(`${label} is not a valid PDF file.`)
  }

  // 3. Text-based documents (CSV, TXT, Markdown): require allowlisted MIME or extension AND text bytes.
  if (declaredDoc && (declaredDoc === 'text/csv' || declaredDoc === 'text/plain' || declaredDoc === 'text/markdown')) {
    if (!looksLikeText(bytes)) {
      throw new ImageRejected(`${label} does not appear to be a readable text file.`)
    }
    const defaultExt = declaredDoc === 'text/csv' ? 'csv' : declaredDoc === 'text/markdown' ? 'md' : 'txt'
    return {
      name: cleanName(o.name, `document-${index + 1}.${defaultExt}`),
      media_type: declaredDoc,
      data: bytes.toString('base64'),
      bytes,
    }
  }

  throw new ImageRejected(`${label} is not a supported file. Attach ${SUPPORTED_LIST_LABEL}.`)
}

/** Validate chat attachments (images + PDF/CSV/TXT/MD) on message POST (obj 902815). Throws ImageRejected. */
export function parseIncomingAttachments(raw: unknown): IncomingAttachment[] {
  if (raw == null) return []
  if (!Array.isArray(raw)) throw new ImageRejected('attachments must be a list.')
  if (raw.length > MAX_ATTACHMENTS_PER_MESSAGE) {
    throw new ImageRejected(`Attach up to ${MAX_ATTACHMENTS_PER_MESSAGE} files per message.`)
  }
  return raw.map(parseOneAttachment)
}

export interface ExtractedAttachmentText {
  text: string
  truncated: boolean
  redactedCount: number
  warnings: string[]
}

function pdfLooksEncrypted(bytes: Buffer): boolean {
  // PDF encryption dictionaries are declared via `/Encrypt` in the trailer or xref stream.
  const latin1 = bytes.toString('latin1')
  return /\/Encrypt\b/.test(latin1)
}

/**
 * Safely extract readable text from an attached document (PDF, CSV, TXT, MD)
 * for the model turn: applies secret redaction BEFORE truncation, caps length
 * with a clean truncation notice, and handles encrypted/corrupt PDFs gracefully.
 */
export function extractAttachmentText(
  doc: { name: string; media_type: string; bytes: Buffer },
  opts: { maxChars?: number } = {},
): ExtractedAttachmentText {
  const maxChars = opts.maxChars ?? MAX_EXTRACTED_DOC_CHARS
  const warnings: string[] = []
  let rawText = ''

  try {
    if (doc.media_type === 'application/pdf') {
      const encrypted = pdfLooksEncrypted(doc.bytes)
      const extracted = extractPdf(doc.bytes)
      rawText = extracted.markdown
      warnings.push(...extracted.warnings)
      if (!rawText.trim() && encrypted) {
        return {
          text: `[Could not extract text from ${doc.name}: this PDF is encrypted or password-protected.]`,
          truncated: false,
          redactedCount: 0,
          warnings: ['Encrypted or password-protected PDF.'],
        }
      }
      if (!rawText.trim()) {
        const reason = warnings[0] || 'No readable text could be extracted from this PDF.'
        return {
          text: `[Could not extract readable text from ${doc.name}: ${reason}]`,
          truncated: false,
          redactedCount: 0,
          warnings,
        }
      }
    } else if (doc.media_type === 'text/csv') {
      const extracted = extractCsv(doc.bytes)
      rawText = extracted.markdown
      warnings.push(...extracted.warnings)
    } else {
      const nameForExt = doc.name.includes('.') ? doc.name : `${doc.name}.txt`
      const extracted = extractText(nameForExt, doc.bytes)
      rawText = extracted.markdown
      warnings.push(...extracted.warnings)
    }
  } catch (err) {
    const reason = err instanceof UnsupportedFileError
      ? err.message
      : err instanceof Error
        ? err.message
        : 'Unreadable document.'
    return {
      text: `[Could not read ${doc.name}: ${reason}]`,
      truncated: false,
      redactedCount: 0,
      warnings: [reason],
    }
  }

  // Always redact potential secrets before handing document content to the model.
  const redacted = redactText(rawText)
  let content = redacted.text
  let truncated = false
  if (content.length > maxChars) {
    const total = content.length
    content = `${content.slice(0, maxChars)}\n\n[Truncated: showing the first ${maxChars.toLocaleString('en-US')} of ${total.toLocaleString('en-US')} characters from ${doc.name}.]`
    truncated = true
  }
  if (redacted.count > 0) {
    content += `\n\n[Note: ${redacted.count} potential secret value${redacted.count === 1 ? '' : 's'} redacted from ${doc.name}.]`
  }
  if (warnings.length > 0) {
    content += `\n\n[Note: ${warnings.join(' ')}]`
  }
  return { text: content, truncated, redactedCount: redacted.count, warnings }
}

function formatSize(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`
  return `${bytes} B`
}

/** Format one or more attached documents as clean text blocks for the model turn. */
export function formatDocumentsForModel(docs: Array<{ name: string; media_type: string; bytes: Buffer }>): string {
  if (docs.length === 0) return ''
  return docs.map(d => {
    const extracted = extractAttachmentText(d)
    return `[Attached document: ${d.name} (${d.media_type}, ${formatSize(d.bytes.length)})]\n${extracted.text}\n[/Attached document]`
  }).join('\n\n')
}

export function attachmentUrl(id: number): string {
  return `/api/agent-chat/attachments/${id}`
}

function toStored(r: Record<string, unknown>): StoredImage {
  const id = Number(r.id)
  return {
    id,
    name: String(r.name ?? 'image'),
    media_type: String(r.media_type),
    size: Number(r.size ?? 0),
    url: attachmentUrl(id),
    alt_text: r.alt_text == null ? null : String(r.alt_text),
  }
}

export function saveImages(
  messageId: number,
  userId: number,
  slug: string,
  images: IncomingAttachment[],
  /** The lane the owning message is in (obj 900370). Main conversation by default. */
  lane: ChatLane = MAIN_LANE,
): StoredAttachment[] {
  if (images.length === 0) return []
  const db = getDb()
  const insert = db.prepare(
    'INSERT INTO agent_chat_attachments (message_id, user_id, agent_slug, name, media_type, size, bytes, thread_id, alt_text) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
  )
  const out: StoredImage[] = []
  for (const img of images) {
    const altText = img.alt_text?.trim() || null
    const info = insert.run(messageId, userId, slug, img.name, img.media_type, img.bytes.length, img.bytes, laneThreadId(lane), altText)
    out.push({ id: Number(info.lastInsertRowid), name: img.name, media_type: img.media_type, size: img.bytes.length, url: attachmentUrl(Number(info.lastInsertRowid)), alt_text: altText })
  }
  return out
}

/** Metadata (never the bytes) for a page of messages, keyed by message id. */
export function imagesForMessages(messageIds: number[]): Map<number, StoredImage[]> {
  const out = new Map<number, StoredImage[]>()
  if (messageIds.length === 0) return out
  const ph = messageIds.map(() => '?').join(',')
  const rows = getDb()
    .prepare(`SELECT id, message_id, name, media_type, size, alt_text FROM agent_chat_attachments WHERE message_id IN (${ph}) ORDER BY id`)
    .all(...messageIds) as Record<string, unknown>[]
  for (const r of rows) {
    const mid = Number(r.message_id)
    const list = out.get(mid) ?? []
    list.push(toStored(r))
    out.set(mid, list)
  }
  return out
}

/** The bytes, for the one route that serves them. Owner check is the caller's. */
export function getAttachment(id: number): { id: number; user_id: number; name: string; media_type: string; bytes: Buffer } | null {
  const r = getDb().prepare('SELECT id, user_id, name, media_type, bytes FROM agent_chat_attachments WHERE id = ?').get(id) as
    | Record<string, unknown>
    | undefined
  if (!r) return null
  return {
    id: Number(r.id),
    user_id: Number(r.user_id),
    name: String(r.name ?? 'image'),
    media_type: String(r.media_type),
    bytes: Buffer.isBuffer(r.bytes) ? r.bytes : Buffer.from(r.bytes as Uint8Array),
  }
}

/** All raw attachments (images + documents) for one message. */
export function attachmentDataForMessage(messageId: number): { media_type: string; data: string; bytes: Buffer; name: string }[] {
  const rows = getDb()
    .prepare('SELECT name, media_type, bytes FROM agent_chat_attachments WHERE message_id = ? ORDER BY id')
    .all(messageId) as Record<string, unknown>[]
  return rows.map(r => {
    const bytes = Buffer.isBuffer(r.bytes) ? r.bytes : Buffer.from(r.bytes as Uint8Array)
    return {
      name: String(r.name ?? 'attachment'),
      media_type: String(r.media_type),
      data: bytes.toString('base64'),
      bytes,
    }
  })
}

/** base64 for the model, for one message's images (kept image-filtered for backwards compatibility). */
export function imageDataForMessage(messageId: number): { media_type: string; data: string; name: string }[] {
  return attachmentDataForMessage(messageId)
    .filter(a => isImageMediaType(a.media_type))
    .map(({ name, media_type, data }) => ({ name, media_type, data }))
}

/**
 * Drop the images of ONE lane (obj 900370) — the main conversation unless a side
 * thread is named. Scoped by the same lane predicate the messages use, so
 * "Clear this conversation" in a side thread cannot take the main chat's
 * screenshots with it.
 */
export function deleteAttachmentsForChat(userId: number, slug: string, lane: ChatLane = MAIN_LANE): number {
  const { sql, params } = lanePredicate(lane)
  return getDb()
    .prepare(`DELETE FROM agent_chat_attachments WHERE user_id = ? AND agent_slug = ? AND ${sql}`)
    .run(userId, slug, ...params).changes
}
