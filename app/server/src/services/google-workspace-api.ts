/**
 * Drive, Docs, Sheets, Slides, Calendar-write and Forms calls for the card
 * session broker (obj 902591). Every function takes an `Authed` client for the
 * card OWNER's own Google account (services/agent-chat/google-connectors.ts
 * `googleApiClient`), so a created file lands in the owner's Drive and the
 * result carries its link. No token is read, returned or logged here.
 *
 * The broker (services/connector-broker.ts `callGoogleTool`) checks the card's
 * mode and the grant's scopes BEFORE calling into this module; this module only
 * validates arguments and talks to Google.
 */
import type { Authed } from './agent-chat/google-connectors.js'

export class GoogleArgError extends Error {}

const DRIVE = 'https://www.googleapis.com/drive/v3'
const DOCS = 'https://docs.googleapis.com/v1/documents'
const SHEETS = 'https://sheets.googleapis.com/v4/spreadsheets'
const SLIDES = 'https://slides.googleapis.com/v1/presentations'
const FORMS = 'https://forms.googleapis.com/v1/forms'
const CALENDAR = 'https://www.googleapis.com/calendar/v3/calendars/primary/events'

/** Cap on text a read returns, so one file cannot flood a turn. */
export const MAX_TEXT = 50_000

const MIME = {
  doc: 'application/vnd.google-apps.document',
  sheet: 'application/vnd.google-apps.spreadsheet',
  slides: 'application/vnd.google-apps.presentation',
  form: 'application/vnd.google-apps.form',
  folder: 'application/vnd.google-apps.folder',
  pdf: 'application/pdf',
} as const

type Args = Record<string, unknown>

function s(args: Args, k: string): string {
  return typeof args[k] === 'string' ? (args[k] as string).trim() : ''
}
function need(args: Args, k: string): string {
  const v = s(args, k)
  if (!v) throw new GoogleArgError(`${k} is required.`)
  return v
}
/** A Google file id: letters, digits, - and _. Refuses anything that could reshape the URL. */
function fileId(args: Args, k = 'id'): string {
  const v = need(args, k)
  if (!/^[A-Za-z0-9_-]{5,200}$/.test(v)) throw new GoogleArgError(`${k} is not a valid Google id.`)
  return v
}
function limitOf(args: Args, max = 50, dflt = 20): number {
  const n = Number(args.limit)
  return Number.isFinite(n) ? Math.min(max, Math.max(1, Math.floor(n))) : dflt
}
function isoOf(args: Args, k: string, required: boolean): string | null {
  const v = s(args, k)
  if (!v) {
    if (required) throw new GoogleArgError(`${k} is required (ISO date-time).`)
    return null
  }
  const t = Date.parse(v)
  if (Number.isNaN(t)) throw new GoogleArgError(`${k} must be an ISO date-time.`)
  return new Date(t).toISOString()
}
function cap(text: string): string {
  return text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT)}\n…(truncated)` : text
}
function rowsOf(args: Args, required: boolean): unknown[][] | null {
  const r = args.rows
  if (r == null) {
    if (required) throw new GoogleArgError('rows is required (an array of rows).')
    return null
  }
  if (!Array.isArray(r) || !r.every(Array.isArray)) throw new GoogleArgError('rows must be an array of arrays.')
  if (r.length > 5000) throw new GoogleArgError('At most 5,000 rows per call.')
  return r as unknown[][]
}
/** An A1 range: a tab name (quoted or not) and/or cells. No URL control characters. */
function rangeOf(args: Args, required: boolean): string | null {
  const v = s(args, 'range')
  if (!v) {
    if (required) throw new GoogleArgError('range is required.')
    return null
  }
  if (v.length > 200 || /[\r\n]/.test(v)) throw new GoogleArgError('range is not a valid A1 range.')
  return v
}

async function ok<T>(res: Response, what: string): Promise<T> {
  if (!res.ok) {
    let detail = ''
    try {
      const j = (await res.json()) as { error?: { message?: string } }
      detail = j?.error?.message ? `: ${String(j.error.message).slice(0, 300)}` : ''
    } catch {
      /* no body */
    }
    throw new Error(`Google ${what} failed (HTTP ${res.status})${detail}`)
  }
  return (await res.json()) as T
}

const jsonInit = (method: string, body: unknown): RequestInit => ({
  method,
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
})

export const docLink = (id: string) => `https://docs.google.com/document/d/${id}/edit`
export const sheetLink = (id: string) => `https://docs.google.com/spreadsheets/d/${id}/edit`
export const slidesLink = (id: string) => `https://docs.google.com/presentation/d/${id}/edit`
export const formLink = (id: string) => `https://docs.google.com/forms/d/${id}/edit`

/** Move a just-created file into a folder (needs a Drive scope; the broker checked it). */
async function moveToFolder(api: Authed, id: string, folder: string): Promise<void> {
  const meta = await ok<{ parents?: string[] }>(await api.call(`${DRIVE}/files/${id}?fields=parents&supportsAllDrives=true`), 'file lookup')
  const q = new URLSearchParams({ addParents: folder, supportsAllDrives: 'true' })
  if (meta.parents?.length) q.set('removeParents', meta.parents.join(','))
  await ok(await api.call(`${DRIVE}/files/${id}?${q}`, jsonInit('PATCH', {})), 'move to folder')
}

// ── Drive ──

interface DriveFile {
  id: string
  name?: string
  mimeType?: string
  webViewLink?: string
  modifiedTime?: string
  size?: string
  owners?: { emailAddress?: string }[]
}
const FILE_FIELDS = 'id,name,mimeType,webViewLink,modifiedTime,size,owners(emailAddress)'

function fileOut(f: DriveFile) {
  return {
    id: f.id,
    name: f.name ?? '',
    type: f.mimeType ?? '',
    link: f.webViewLink ?? '',
    modified: f.modifiedTime ?? '',
    owner: f.owners?.[0]?.emailAddress ?? '',
  }
}

/** Escape a value for a Drive `q` string literal. */
function qLiteral(v: string): string {
  return v.replace(/\\/g, '\\\\').replace(/'/g, "\\'")
}

export async function driveSearch(api: Authed, args: Args) {
  const query = need(args, 'query').slice(0, 200)
  const type = s(args, 'type') || 'any'
  const parts = [`(name contains '${qLiteral(query)}' or fullText contains '${qLiteral(query)}')`, 'trashed = false']
  if (type !== 'any') {
    const m = MIME[type as keyof typeof MIME]
    if (!m) throw new GoogleArgError('type must be one of any, doc, sheet, slides, form, folder, pdf.')
    parts.push(`mimeType = '${m}'`)
  }
  const q = new URLSearchParams({
    q: parts.join(' and '),
    pageSize: String(limitOf(args)),
    fields: `files(${FILE_FIELDS})`,
    supportsAllDrives: 'true',
    includeItemsFromAllDrives: 'true',
  })
  const r = await ok<{ files?: DriveFile[] }>(await api.call(`${DRIVE}/files?${q}`), 'Drive search')
  return { files: (r.files ?? []).map(fileOut) }
}

export async function driveList(api: Authed, args: Args) {
  const folder = s(args, 'folder_id')
  if (folder && !/^[A-Za-z0-9_-]{5,200}$/.test(folder)) throw new GoogleArgError('folder_id is not a valid Google id.')
  const q = new URLSearchParams({
    q: folder ? `'${folder}' in parents and trashed = false` : 'trashed = false',
    orderBy: 'modifiedTime desc',
    pageSize: String(limitOf(args)),
    fields: `files(${FILE_FIELDS})`,
    supportsAllDrives: 'true',
    includeItemsFromAllDrives: 'true',
  })
  const r = await ok<{ files?: DriveFile[] }>(await api.call(`${DRIVE}/files?${q}`), 'Drive list')
  return { files: (r.files ?? []).map(fileOut) }
}

const EXPORT_AS: Record<string, string> = {
  [MIME.doc]: 'text/plain',
  [MIME.slides]: 'text/plain',
  [MIME.sheet]: 'text/csv',
}

export async function driveGetFile(api: Authed, args: Args) {
  const id = fileId(args)
  const f = await ok<DriveFile>(await api.call(`${DRIVE}/files/${id}?fields=${FILE_FIELDS}&supportsAllDrives=true`), 'file lookup')
  const mime = f.mimeType ?? ''
  let text: string | null = null
  let note = ''
  if (EXPORT_AS[mime]) {
    const res = await api.call(`${DRIVE}/files/${id}/export?mimeType=${encodeURIComponent(EXPORT_AS[mime])}`)
    if (res.ok) text = cap(await res.text())
    else note = `Could not export the text (HTTP ${res.status}).`
  } else if (/^text\/|json$|csv$|xml$/.test(mime) && Number(f.size ?? 0) <= 2_000_000) {
    const res = await api.call(`${DRIVE}/files/${id}?alt=media&supportsAllDrives=true`)
    if (res.ok) text = cap(await res.text())
    else note = `Could not download the file (HTTP ${res.status}).`
  } else {
    note = 'No text export for this file type; metadata only.'
  }
  return { ...fileOut(f), text, ...(note ? { note } : {}) }
}

// ── Docs ──

interface DocBody {
  documentId: string
  title?: string
  body?: { content?: DocElement[] }
}
interface DocElement {
  paragraph?: { elements?: { textRun?: { content?: string } }[] }
  table?: { tableRows?: { tableCells?: { content?: DocElement[] }[] }[] }
}

function docText(content: DocElement[] | undefined): string {
  let out = ''
  for (const el of content ?? []) {
    for (const pe of el.paragraph?.elements ?? []) out += pe.textRun?.content ?? ''
    for (const row of el.table?.tableRows ?? []) {
      out += (row.tableCells ?? []).map(c => docText(c.content).replace(/\n+$/, '')).join('\t') + '\n'
    }
  }
  return out
}

export async function docsCreate(api: Authed, args: Args) {
  const title = need(args, 'title').slice(0, 300)
  const text = typeof args.text === 'string' ? args.text : ''
  const folder = s(args, 'folder_id')
  const doc = await ok<DocBody>(await api.call(DOCS, jsonInit('POST', { title })), 'Doc create')
  if (text) {
    await ok(await api.call(`${DOCS}/${doc.documentId}:batchUpdate`, jsonInit('POST', {
      requests: [{ insertText: { location: { index: 1 }, text } }],
    })), 'Doc write')
  }
  if (folder) await moveToFolder(api, doc.documentId, fileId(args, 'folder_id'))
  return { id: doc.documentId, title, link: docLink(doc.documentId), note: "Created in the card owner's Google Drive." }
}

export async function docsRead(api: Authed, args: Args) {
  const id = fileId(args)
  const doc = await ok<DocBody>(await api.call(`${DOCS}/${id}`), 'Doc read')
  return { id, title: doc.title ?? '', link: docLink(id), text: cap(docText(doc.body?.content)) }
}

export async function docsAppendText(api: Authed, args: Args) {
  const id = fileId(args)
  const text = typeof args.text === 'string' ? args.text : ''
  if (!text) throw new GoogleArgError('text is required.')
  await ok(await api.call(`${DOCS}/${id}:batchUpdate`, jsonInit('POST', {
    requests: [{ insertText: { endOfSegmentLocation: {}, text } }],
  })), 'Doc append')
  return { id, appended_chars: text.length, link: docLink(id) }
}

export async function docsReplaceText(api: Authed, args: Args) {
  const id = fileId(args)
  const find = typeof args.find === 'string' ? args.find : ''
  const replace = typeof args.replace === 'string' ? args.replace : null
  if (!find || replace == null) throw new GoogleArgError('find and replace are required.')
  const r = await ok<{ replies?: { replaceAllText?: { occurrencesChanged?: number } }[] }>(
    await api.call(`${DOCS}/${id}:batchUpdate`, jsonInit('POST', {
      requests: [{ replaceAllText: { containsText: { text: find, matchCase: args.match_case !== false }, replaceText: replace } }],
    })),
    'Doc replace',
  )
  return { id, replaced: r.replies?.[0]?.replaceAllText?.occurrencesChanged ?? 0, link: docLink(id) }
}

// ── Sheets ──

interface SheetMeta {
  spreadsheetId: string
  properties?: { title?: string }
  sheets?: { properties?: { title?: string } }[]
}

function quoteTab(name: string): string {
  return `'${name.replace(/'/g, "''")}'`
}

export async function sheetsCreate(api: Authed, args: Args) {
  const title = need(args, 'title').slice(0, 300)
  const rows = rowsOf(args, false)
  const folder = s(args, 'folder_id')
  const sh = await ok<SheetMeta>(await api.call(SHEETS, jsonInit('POST', { properties: { title } })), 'Sheet create')
  const id = sh.spreadsheetId
  if (rows?.length) {
    const tab = sh.sheets?.[0]?.properties?.title || 'Sheet1'
    const range = encodeURIComponent(`${quoteTab(tab)}!A1`)
    await ok(await api.call(`${SHEETS}/${id}/values/${range}?valueInputOption=USER_ENTERED`, jsonInit('PUT', { values: rows })), 'Sheet write')
  }
  if (folder) await moveToFolder(api, id, fileId(args, 'folder_id'))
  return { id, title, link: sheetLink(id), rows_written: rows?.length ?? 0, note: "Created in the card owner's Google Drive." }
}

async function firstTab(api: Authed, id: string): Promise<{ title: string; tabs: string[] }> {
  const m = await ok<SheetMeta>(await api.call(`${SHEETS}/${id}?fields=properties.title,sheets.properties.title`), 'Sheet read')
  const tabs = (m.sheets ?? []).map(x => x.properties?.title ?? '').filter(Boolean)
  return { title: m.properties?.title ?? '', tabs }
}

export async function sheetsRead(api: Authed, args: Args) {
  const id = fileId(args)
  const meta = await firstTab(api, id)
  const range = rangeOf(args, false) ?? (meta.tabs[0] ? quoteTab(meta.tabs[0]) : 'A1:Z1000')
  const r = await ok<{ range?: string; values?: unknown[][] }>(
    await api.call(`${SHEETS}/${id}/values/${encodeURIComponent(range)}`),
    'Sheet read',
  )
  const values = r.values ?? []
  const capped = values.length > 2000
  return {
    id, title: meta.title, tabs: meta.tabs, range: r.range ?? range, link: sheetLink(id),
    rows: capped ? values.slice(0, 2000) : values,
    ...(capped ? { note: `Showing the first 2,000 of ${values.length} rows; read a narrower range for more.` } : {}),
  }
}

export async function sheetsAppendRows(api: Authed, args: Args) {
  const id = fileId(args)
  const rows = rowsOf(args, true)!
  let range = rangeOf(args, false)
  if (!range) {
    const meta = await firstTab(api, id)
    range = meta.tabs[0] ? quoteTab(meta.tabs[0]) : 'A1'
  }
  const r = await ok<{ updates?: { updatedRange?: string; updatedRows?: number } }>(
    await api.call(
      `${SHEETS}/${id}/values/${encodeURIComponent(range)}:append?valueInputOption=USER_ENTERED&insertDataOption=INSERT_ROWS`,
      jsonInit('POST', { values: rows }),
    ),
    'Sheet append',
  )
  return { id, updated_range: r.updates?.updatedRange ?? '', rows_added: r.updates?.updatedRows ?? rows.length, link: sheetLink(id) }
}

export async function sheetsUpdateRange(api: Authed, args: Args) {
  const id = fileId(args)
  const range = rangeOf(args, true)!
  const rows = rowsOf(args, true)!
  const r = await ok<{ updatedRange?: string; updatedCells?: number }>(
    await api.call(`${SHEETS}/${id}/values/${encodeURIComponent(range)}?valueInputOption=USER_ENTERED`, jsonInit('PUT', { values: rows })),
    'Sheet update',
  )
  return { id, updated_range: r.updatedRange ?? range, cells_updated: r.updatedCells ?? 0, link: sheetLink(id) }
}

// ── Slides ──

interface Presentation {
  presentationId: string
  title?: string
  slides?: { objectId?: string; pageElements?: { shape?: { text?: { textElements?: { textRun?: { content?: string } }[] } } }[] }[]
}

export async function slidesCreate(api: Authed, args: Args) {
  const title = need(args, 'title').slice(0, 300)
  const folder = s(args, 'folder_id')
  const raw = Array.isArray(args.slides) ? (args.slides as unknown[]) : []
  if (raw.length > 100) throw new GoogleArgError('At most 100 slides per call.')
  const p = await ok<Presentation>(await api.call(SLIDES, jsonInit('POST', { title })), 'Slides create')
  const id = p.presentationId
  const requests: unknown[] = []
  raw.forEach((x, i) => {
    const o = (x && typeof x === 'object' ? x : {}) as Record<string, unknown>
    const t = typeof o.title === 'string' ? o.title : ''
    const b = typeof o.body === 'string' ? o.body : ''
    const sid = `cc_s${i}`
    requests.push({
      createSlide: {
        objectId: sid,
        slideLayoutReference: { predefinedLayout: 'TITLE_AND_BODY' },
        placeholderIdMappings: [
          { layoutPlaceholder: { type: 'TITLE', index: 0 }, objectId: `${sid}_t` },
          { layoutPlaceholder: { type: 'BODY', index: 0 }, objectId: `${sid}_b` },
        ],
      },
    })
    if (t) requests.push({ insertText: { objectId: `${sid}_t`, text: t } })
    if (b) requests.push({ insertText: { objectId: `${sid}_b`, text: b } })
  })
  if (requests.length) await ok(await api.call(`${SLIDES}/${id}:batchUpdate`, jsonInit('POST', { requests })), 'Slides write')
  if (folder) await moveToFolder(api, id, fileId(args, 'folder_id'))
  return { id, title, link: slidesLink(id), slides_added: raw.length, note: "Created in the card owner's Google Drive." }
}

export async function slidesRead(api: Authed, args: Args) {
  const id = fileId(args)
  const p = await ok<Presentation>(await api.call(`${SLIDES}/${id}`), 'Slides read')
  const slides = (p.slides ?? []).map((sl, i) => ({
    n: i + 1,
    text: (sl.pageElements ?? [])
      .map(pe => (pe.shape?.text?.textElements ?? []).map(te => te.textRun?.content ?? '').join(''))
      .filter(t => t.trim())
      .join('\n')
      .trim(),
  }))
  return { id, title: p.title ?? '', link: slidesLink(id), slides }
}

// ── Calendar (write) ──

interface GEvent { id: string; htmlLink?: string; summary?: string; start?: { dateTime?: string; date?: string }; end?: { dateTime?: string; date?: string } }

function eventOut(e: GEvent) {
  return { id: e.id, title: e.summary ?? '', start: e.start?.dateTime ?? e.start?.date ?? '', end: e.end?.dateTime ?? e.end?.date ?? '', link: e.htmlLink ?? '' }
}

const EMAIL = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/

export async function calendarCreateEvent(api: Authed, args: Args) {
  const title = need(args, 'title').slice(0, 500)
  const start = isoOf(args, 'start', true)!
  const end = isoOf(args, 'end', true)!
  if (Date.parse(end) <= Date.parse(start)) throw new GoogleArgError('end must be after start.')
  const attendees = (Array.isArray(args.attendees) ? args.attendees : [])
    .filter((a): a is string => typeof a === 'string' && EMAIL.test(a.trim()))
    .slice(0, 100)
    .map(email => ({ email: email.trim() }))
  const body = {
    summary: title,
    start: { dateTime: start },
    end: { dateTime: end },
    ...(s(args, 'description') ? { description: s(args, 'description') } : {}),
    ...(s(args, 'location') ? { location: s(args, 'location') } : {}),
    ...(attendees.length ? { attendees } : {}),
  }
  const e = await ok<GEvent>(await api.call(`${CALENDAR}?sendUpdates=none`, jsonInit('POST', body)), 'Calendar create')
  return { ...eventOut(e), note: 'On the card owner\'s calendar. Guests were not emailed.' }
}

export async function calendarUpdateEvent(api: Authed, args: Args) {
  const id = need(args, 'id')
  if (!/^[A-Za-z0-9_-]{3,1024}$/.test(id)) throw new GoogleArgError('id is not a valid event id.')
  const patch: Record<string, unknown> = {}
  if (s(args, 'title')) patch.summary = s(args, 'title')
  if (s(args, 'description')) patch.description = s(args, 'description')
  if (s(args, 'location')) patch.location = s(args, 'location')
  const start = isoOf(args, 'start', false)
  const end = isoOf(args, 'end', false)
  if (start) patch.start = { dateTime: start }
  if (end) patch.end = { dateTime: end }
  if (Object.keys(patch).length === 0) throw new GoogleArgError('Give at least one field to change.')
  const e = await ok<GEvent>(await api.call(`${CALENDAR}/${id}?sendUpdates=none`, jsonInit('PATCH', patch)), 'Calendar update')
  return { ...eventOut(e), note: 'Updated. Nobody was emailed.' }
}

// ── Forms ──

interface FormItem {
  itemId?: string
  title?: string
  questionItem?: { question?: { questionId?: string; required?: boolean; choiceQuestion?: { type?: string; options?: { value?: string }[] }; textQuestion?: { paragraph?: boolean } } }
}
interface FormDoc { formId: string; info?: { title?: string; description?: string; documentTitle?: string }; items?: FormItem[]; responderUri?: string }
interface FormResponse { responseId?: string; lastSubmittedTime?: string; respondentEmail?: string; answers?: Record<string, { textAnswers?: { answers?: { value?: string }[] } }> }

export async function formsRead(api: Authed, args: Args) {
  const id = fileId(args)
  const form = await ok<FormDoc>(await api.call(`${FORMS}/${id}`), 'Form read')
  const questions = (form.items ?? [])
    .filter(i => i.questionItem?.question)
    .map(i => {
      const q = i.questionItem!.question!
      return {
        id: q.questionId ?? '',
        title: i.title ?? '',
        kind: q.choiceQuestion ? (q.choiceQuestion.type ?? 'choice').toLowerCase() : q.textQuestion?.paragraph ? 'paragraph' : 'text',
        options: q.choiceQuestion?.options?.map(o => o.value ?? '') ?? undefined,
        required: !!q.required,
      }
    })
  const titleOf = new Map(questions.map(q => [q.id, q.title]))
  const responses: FormResponse[] = []
  let pageToken = ''
  for (let page = 0; page < 10 && responses.length < 500; page++) {
    const q = new URLSearchParams({ pageSize: '100' })
    if (pageToken) q.set('pageToken', pageToken)
    const r = await ok<{ responses?: FormResponse[]; nextPageToken?: string }>(await api.call(`${FORMS}/${id}/responses?${q}`), 'Form responses')
    responses.push(...(r.responses ?? []))
    if (!r.nextPageToken) break
    pageToken = r.nextPageToken
  }
  return {
    id,
    title: form.info?.title ?? '',
    link: formLink(id),
    answer_link: form.responderUri ?? '',
    questions,
    responses: responses.slice(0, 500).map(r => ({
      submitted: r.lastSubmittedTime ?? '',
      email: r.respondentEmail ?? '',
      answers: Object.fromEntries(
        Object.entries(r.answers ?? {}).map(([qid, a]) => [titleOf.get(qid) || qid, (a.textAnswers?.answers ?? []).map(x => x.value ?? '').join('; ')]),
      ),
    })),
  }
}

const FORM_KINDS = new Set(['text', 'paragraph', 'choice', 'checkbox'])

export async function formsCreate(api: Authed, args: Args) {
  const title = need(args, 'title').slice(0, 300)
  const raw = Array.isArray(args.questions) ? (args.questions as unknown[]) : []
  if (raw.length > 100) throw new GoogleArgError('At most 100 questions per call.')
  const items = raw.map((x, i) => {
    const o = (x && typeof x === 'object' ? x : {}) as Record<string, unknown>
    const qt = typeof o.title === 'string' ? o.title.trim() : ''
    if (!qt) throw new GoogleArgError(`questions[${i}].title is required.`)
    const kind = typeof o.kind === 'string' && FORM_KINDS.has(o.kind) ? o.kind : 'text'
    const options = Array.isArray(o.options) ? o.options.filter((v): v is string => typeof v === 'string' && !!v.trim()) : []
    if ((kind === 'choice' || kind === 'checkbox') && options.length === 0) {
      throw new GoogleArgError(`questions[${i}] needs options for a ${kind} question.`)
    }
    const question = kind === 'choice' || kind === 'checkbox'
      ? { required: o.required === true, choiceQuestion: { type: kind === 'choice' ? 'RADIO' : 'CHECKBOX', options: options.map(value => ({ value })) } }
      : { required: o.required === true, textQuestion: { paragraph: kind === 'paragraph' } }
    return { createItem: { item: { title: qt, questionItem: { question } }, location: { index: i } } }
  })
  const form = await ok<FormDoc>(await api.call(FORMS, jsonInit('POST', { info: { title, documentTitle: title } })), 'Form create')
  const requests: unknown[] = []
  if (s(args, 'description')) requests.push({ updateFormInfo: { info: { description: s(args, 'description') }, updateMask: 'description' } })
  requests.push(...items)
  if (requests.length) await ok(await api.call(`${FORMS}/${form.formId}:batchUpdate`, jsonInit('POST', { requests })), 'Form write')
  return {
    id: form.formId,
    title,
    link: formLink(form.formId),
    answer_link: form.responderUri ?? '',
    questions_added: items.length,
    note: "Created in the card owner's Google Drive.",
  }
}

/** Tool name → implementation. The broker looks a tool up here after its checks. */
export const WORKSPACE_TOOL_IMPLS: Record<string, (api: Authed, args: Args) => Promise<unknown>> = {
  drive_search: driveSearch,
  drive_list: driveList,
  drive_get_file: driveGetFile,
  docs_create: docsCreate,
  docs_read: docsRead,
  docs_append_text: docsAppendText,
  docs_replace_text: docsReplaceText,
  sheets_create: sheetsCreate,
  sheets_read: sheetsRead,
  sheets_append_rows: sheetsAppendRows,
  sheets_update_range: sheetsUpdateRange,
  slides_create: slidesCreate,
  slides_read: slidesRead,
  calendar_create_event: calendarCreateEvent,
  calendar_update_event: calendarUpdateEvent,
  forms_read: formsRead,
  forms_create: formsCreate,
}
