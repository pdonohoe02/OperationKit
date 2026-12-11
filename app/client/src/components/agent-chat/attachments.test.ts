import { describe, it, expect } from 'vitest'
import { collectImages, rejectReason, toWireImages, humanSize, resolveAttachmentMediaType } from './attachments'

const PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='
const png = (name = 'a.png') => new File([Uint8Array.from(atob(PNG_B64), c => c.charCodeAt(0))], name, { type: 'image/png' })
const pdf = (name = 'pricing-v2.pdf') => new File(['%PDF-1.4\nhello'], name, { type: 'application/pdf' })
const csv = (name = 'leads.csv', type = 'text/csv') => new File(['name,email\nAda,ada@example.com\n'], name, { type })
const txt = (name = 'notes.txt') => new File(['plain text notes'], name, { type: 'text/plain' })
const md = (name = 'brief.md', type = '') => new File(['# Brief\nDetails'], name, { type })

describe('composer attachments (obj 900157 / obj 902815)', () => {
  it('accepts supported images and documents (PDF, CSV, TXT, MD) and names why unsupported files are rejected', () => {
    expect(rejectReason(png())).toBeNull()
    expect(rejectReason(pdf())).toBeNull()
    expect(rejectReason(csv())).toBeNull()
    expect(rejectReason(csv('excel.csv', 'application/vnd.ms-excel'))).toBeNull()
    expect(rejectReason(txt())).toBeNull()
    expect(rejectReason(md())).toBeNull()
    expect(resolveAttachmentMediaType({ name: 'brief.md', type: '' })).toBe('text/markdown')
    expect(resolveAttachmentMediaType({ name: 'excel.csv', type: 'application/vnd.ms-excel' })).toBe('text/csv')

    expect(rejectReason({ name: 'huge.png', type: 'image/png', size: 6 * 1024 * 1024 })).toMatch(/too big/)
    expect(rejectReason({ name: 'huge.pdf', type: 'application/pdf', size: 6 * 1024 * 1024 })).toMatch(/too big/)
    expect(rejectReason({ name: 'd.svg', type: 'image/svg+xml', size: 10 })).toMatch(/not a supported file/)
    expect(rejectReason({ name: 'bundle.zip', type: 'application/zip', size: 10 })).toMatch(/not a supported file/)
  })

  it('reads images and documents to data: URLs and keeps the per-message cap', async () => {
    const r = await collectImages([png('1.png'), pdf('pricing-v2.pdf'), csv('leads.csv'), md('brief.md')], 0)
    expect(r.error).toBeNull()
    expect(r.images).toHaveLength(4)
    expect(r.images[0].dataUrl).toBe(`data:image/png;base64,${PNG_B64}`)
    expect(r.images[1].media_type).toBe('application/pdf')
    expect(r.images[2].media_type).toBe('text/csv')
    expect(r.images[3].media_type).toBe('text/markdown')
    expect(r.images[0].key).not.toBe(r.images[1].key)

    const full = await collectImages([png(), pdf()], 3)
    expect(full.images).toHaveLength(1)
    expect(full.error).toMatch(/up to 4 files/)
  })

  it('keeps the good files and reports the first unsupported one it skipped', async () => {
    const r = await collectImages([new File(['<svg/>'], 'bad.svg', { type: 'image/svg+xml' }), pdf('ok.pdf'), png('ok.png')], 0)
    expect(r.images.map(i => i.name)).toEqual(['ok.pdf', 'ok.png'])
    expect(r.error).toMatch(/bad\.svg is not a supported file/)
  })

  it('a clipboard image with no name still gets one', async () => {
    const blob = new File([Uint8Array.from(atob(PNG_B64), c => c.charCodeAt(0))], '', { type: 'image/png' })
    const r = await collectImages([blob], 0)
    expect(r.images[0].name).toMatch(/^screenshot-\d+\.png$/)
  })

  it('the wire shape is what the server route expects', async () => {
    const r = await collectImages([png('shot.png')], 0)
    expect(toWireImages(r.images)).toEqual([{ name: 'shot.png', media_type: 'image/png', data: `data:image/png;base64,${PNG_B64}` }])
  })

  it('shows a readable size', () => {
    expect(humanSize(512)).toBe('512 B')
    expect(humanSize(2048)).toBe('2 KB')
    expect(humanSize(3 * 1024 * 1024)).toBe('3.0 MB')
  })
})
