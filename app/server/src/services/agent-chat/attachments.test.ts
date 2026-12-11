import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

process.env.JWT_SECRET = 'test-secret-attachments-xxxx'
const TMP_DB = path.join(os.tmpdir(), `cc-chat-attach-${process.pid}-${Date.now()}.db`)
process.env.DB_PATH = TMP_DB

const { initDb, getDb } = await import('../../db/index.js')
const {
  ALLOWED_IMAGE_TYPES,
  MAX_ATTACHMENTS_PER_MESSAGE,
  MAX_IMAGES_PER_MESSAGE,
  deleteAttachmentsForChat,
  extractAttachmentText,
  formatDocumentsForModel,
  getAttachment,
  imageDataForMessage,
  ImageRejected,
  imagesForMessages,
  parseIncomingAttachments,
  parseIncomingImages,
  saveImages,
  sniffImageType,
} = await import('./attachments.js')

/** Minimal valid text PDF that the built-in pure-JS extractor reads cleanly. */
function makeMinimalPdf(text: string): Buffer {
  const safe = text.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)')
  const stream = `BT /F1 12 Tf 72 720 Td (${safe}) Tj ET`
  const body =
    '%PDF-1.4\n' +
    '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n' +
    '2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n' +
    '3 0 obj << /Type /Page /Parent 2 0 R /Contents 4 0 R >> endobj\n' +
    `4 0 obj << /Length ${Buffer.byteLength(stream, 'latin1')} >> stream\n${stream}\nendstream endobj\n` +
    '%%EOF\n'
  return Buffer.from(body, 'latin1')
}

/** Smallest real PNG: 1×1 transparent. */
const PNG_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='
const PNG = Buffer.from(PNG_B64, 'base64')
const GIF = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64')
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(20)])

beforeAll(() => {
  if (fs.existsSync(TMP_DB)) fs.unlinkSync(TMP_DB)
  initDb()
})

afterAll(() => {
  try { getDb().close() } catch { /* already closed */ }
  for (const s of ['', '-wal', '-shm']) { const f = `${TMP_DB}${s}`; if (fs.existsSync(f)) fs.unlinkSync(f) }
})

describe('sniffImageType', () => {
  it('knows the four types we accept and nothing else', () => {
    expect(sniffImageType(PNG)).toBe('image/png')
    expect(sniffImageType(GIF)).toBe('image/gif')
    expect(sniffImageType(JPEG)).toBe('image/jpeg')
    expect(sniffImageType(Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP')]))).toBe('image/webp')
    expect(sniffImageType(Buffer.from('<svg/>'))).toBeNull()
    expect(sniffImageType(Buffer.from('%PDF-1.4'))).toBeNull()
    expect(ALLOWED_IMAGE_TYPES).toEqual(['image/png', 'image/jpeg', 'image/gif', 'image/webp'])
  })
})

describe('parseIncomingImages', () => {
  it('takes a bare base64 string and a data: URL alike', () => {
    const [a] = parseIncomingImages([{ name: 'shot.png', media_type: 'image/png', data: PNG_B64 }])
    const [b] = parseIncomingImages([{ name: 'shot.png', data: `data:image/png;base64,${PNG_B64}` }])
    expect(a.media_type).toBe('image/png')
    expect(b.media_type).toBe('image/png')
    expect(b.data).toBe(a.data)
    expect(a.bytes.equals(PNG)).toBe(true)
  })

  it('no images at all is not an error — a text-only message still works', () => {
    expect(parseIncomingImages(undefined)).toEqual([])
    expect(parseIncomingImages(null)).toEqual([])
    expect(parseIncomingImages([])).toEqual([])
  })

  it('believes the bytes, not the caller: a mislabelled or non-image file is rejected', () => {
    expect(() => parseIncomingImages([{ name: 'x.png', media_type: 'image/png', data: GIF.toString('base64') }]))
      .toThrow(/says it is image\/png but the file is a image\/gif/)
    expect(() => parseIncomingImages([{ name: 'evil.svg', media_type: 'image/svg+xml', data: Buffer.from('<svg onload=alert(1)>').toString('base64') }]))
      .toThrow(/PNG, JPEG, GIF or WebP/)
    // No declared type at all: still has to BE an image.
    expect(() => parseIncomingImages([{ name: 'notes.txt', data: Buffer.from('hello').toString('base64') }]))
      .toThrow(/not a PNG, JPEG, GIF or WebP image/)
  })

  it('caps the count and the size, and names the file that was too big', () => {
    const one = { name: 'a.png', media_type: 'image/png', data: PNG_B64 }
    expect(() => parseIncomingImages(Array.from({ length: MAX_IMAGES_PER_MESSAGE + 1 }, () => one)))
      .toThrow(/up to 4 images/)
    const huge = Buffer.concat([PNG, Buffer.alloc(6 * 1024 * 1024)]).toString('base64')
    expect(() => parseIncomingImages([{ name: 'huge.png', media_type: 'image/png', data: huge }])).toThrow(/too big/)
  })

  it('rejects junk shapes with ImageRejected, never a crash', () => {
    expect(() => parseIncomingImages('nope')).toThrow(ImageRejected)
    expect(() => parseIncomingImages([42])).toThrow(ImageRejected)
    expect(() => parseIncomingImages([{ name: 'a.png', data: '' }])).toThrow(ImageRejected)
    expect(() => parseIncomingImages([{ name: 'a.png', media_type: 'image/png', data: 'not base64 !!!' }])).toThrow(ImageRejected)
  })

  it('a clipboard paste with no usable name still gets one, and a path-like name is flattened', () => {
    const [a] = parseIncomingImages([{ data: PNG_B64 }])
    expect(a.name).toMatch(/^screenshot-1\.png$/)
    const [b] = parseIncomingImages([{ name: '../../etc/passwd.png', media_type: 'image/png', data: PNG_B64 }])
    expect(b.name).not.toContain('/')
  })
})

describe('storage', () => {
  it('round-trips bytes, hands back metadata only, and clears with the chat', () => {
    const imgs = parseIncomingImages([{ name: 'shot.png', media_type: 'image/png', data: PNG_B64 }])
    const stored = saveImages(101, 2, 'pa', imgs)
    expect(stored).toHaveLength(1)
    expect(stored[0].url).toBe(`/api/agent-chat/attachments/${stored[0].id}`)
    expect(stored[0].size).toBe(PNG.length)
    expect(stored[0]).not.toHaveProperty('bytes')

    const byMessage = imagesForMessages([101, 999])
    expect(byMessage.get(101)).toHaveLength(1)
    expect(byMessage.has(999)).toBe(false)

    const raw = getAttachment(stored[0].id)!
    expect(raw.user_id).toBe(2)
    expect(raw.bytes.equals(PNG)).toBe(true)

    expect(imageDataForMessage(101)[0]).toEqual({ name: 'shot.png', media_type: 'image/png', data: PNG_B64 })

    expect(deleteAttachmentsForChat(2, 'pa')).toBe(1)
    expect(getAttachment(stored[0].id)).toBeNull()
  })
})

describe('parseIncomingAttachments (PDF, CSV, TXT, MD — obj 902815)', () => {
  it('accepts images alongside PDF, CSV, TXT, and Markdown documents', () => {
    const pdfBuf = makeMinimalPdf('Pricing tier Enterprise costs 999 USD per month')
    const csvBuf = Buffer.from('tier,price\nStarter,49\nPro,199\n', 'utf8')
    const txtBuf = Buffer.from('Quarterly goals: ship L-27 Phase A4.', 'utf8')
    const mdBuf = Buffer.from('# Launch Plan\n- Ship document attachments\n', 'utf8')

    const parsed = parseIncomingAttachments([
      { name: 'pricing-v2.pdf', media_type: 'application/pdf', data: pdfBuf.toString('base64') },
      { name: 'tiers.csv', media_type: 'application/vnd.ms-excel', data: csvBuf.toString('base64') },
      { name: 'notes.txt', media_type: 'text/plain', data: txtBuf.toString('base64') },
      { name: 'plan.md', data: mdBuf.toString('base64') },
    ])
    expect(parsed.map(p => p.media_type)).toEqual(['application/pdf', 'text/csv', 'text/plain', 'text/markdown'])
    expect(parsed.map(p => p.name)).toEqual(['pricing-v2.pdf', 'tiers.csv', 'notes.txt', 'plan.md'])
  })

  it('rejects fake PDFs, binary payloads disguised as text, unsupported types, and over-limit attachments', () => {
    expect(() => parseIncomingAttachments([
      { name: 'fake.pdf', media_type: 'application/pdf', data: Buffer.from('not a pdf').toString('base64') },
    ])).toThrow(/not a valid PDF/)

    expect(() => parseIncomingAttachments([
      { name: 'bin.txt', media_type: 'text/plain', data: Buffer.from([0x00, 0x01, 0x02, 0x03]).toString('base64') },
    ])).toThrow(/not appear to be a readable text file/)

    expect(() => parseIncomingAttachments([
      { name: 'evil.svg', media_type: 'image/svg+xml', data: Buffer.from('<svg/>').toString('base64') },
    ])).toThrow(/PDF, CSV, TXT, MD/)

    const hugePdf = Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.alloc(6 * 1024 * 1024)]).toString('base64')
    expect(() => parseIncomingAttachments([
      { name: 'huge.pdf', media_type: 'application/pdf', data: hugePdf },
    ])).toThrow(/too big/)

    const one = { name: 'a.txt', media_type: 'text/plain', data: Buffer.from('hi').toString('base64') }
    expect(() => parseIncomingAttachments(Array.from({ length: MAX_ATTACHMENTS_PER_MESSAGE + 1 }, () => one)))
      .toThrow(/up to 4 files/)
  })
})

describe('extractAttachmentText & formatDocumentsForModel (obj 902815)', () => {
  it('extracts PDF, CSV, TXT, and MD text safely', () => {
    const pdf = extractAttachmentText({
      name: 'pricing-v2.pdf',
      media_type: 'application/pdf',
      bytes: makeMinimalPdf('Enterprise Plan Pricing Summary'),
    })
    expect(pdf.text).toContain('Enterprise Plan Pricing Summary')
    expect(pdf.truncated).toBe(false)

    const csv = extractAttachmentText({
      name: 'leads.csv',
      media_type: 'text/csv',
      bytes: Buffer.from('company,owner\nAcme,Operator\n', 'utf8'),
    })
    expect(csv.text).toContain('Acme')
    expect(csv.text).toContain('Operator')

    const md = extractAttachmentText({
      name: 'spec.md',
      media_type: 'text/markdown',
      bytes: Buffer.from('# Spec\nShip PDF support.', 'utf8'),
    })
    expect(md.text).toContain('Ship PDF support.')
  })

  it('redacts secret-shaped values and truncates long documents with a clear notice', () => {
    const secret = 'sk-ant-api03-' + 'A'.repeat(40)
    const body = `Header line\nAPI key: ${secret}\n` + 'x'.repeat(500)
    const out = extractAttachmentText(
      { name: 'config.txt', media_type: 'text/plain', bytes: Buffer.from(body, 'utf8') },
      { maxChars: 120 },
    )
    expect(out.text).not.toContain(secret)
    expect(out.text).toContain('[REDACTED:')
    expect(out.redactedCount).toBeGreaterThan(0)
    expect(out.truncated).toBe(true)
    expect(out.text).toContain('[Truncated: showing the first 120')
  })

  it('handles encrypted or unreadable PDFs gracefully without throwing', () => {
    const encryptedPdf = Buffer.from(
      '%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\ntrailer << /Root 1 0 R /Encrypt 2 0 R >>\n%%EOF\n',
      'latin1',
    )
    const out = extractAttachmentText({ name: 'locked.pdf', media_type: 'application/pdf', bytes: encryptedPdf })
    expect(out.text).toMatch(/encrypted or password-protected/i)

    const formatted = formatDocumentsForModel([{ name: 'locked.pdf', media_type: 'application/pdf', bytes: encryptedPdf }])
    expect(formatted).toContain('[Attached document: locked.pdf')
    expect(formatted).toContain('[/Attached document]')
  })
})
