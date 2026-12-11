/**
 * The Google Workspace tools a card session gets through the host broker
 * (obj 901743, widened in obj 902591).
 *
 * Pure data + pure functions, no DB and no network, so the broker
 * (services/connector-broker.ts), the worker prompt (services/prompt-builder.ts)
 * and the Settings status (connectors/defs/google-workspace.ts) all read ONE
 * list and cannot drift apart.
 *
 * Before obj 902591 the broker exposed four tools (Gmail list/read/draft and
 * Calendar list) while the owner's grant already covered Drive, Docs, Sheets,
 * Slides and Calendar writes. Workers then told people they "lack full access"
 * and reached for other people's saved logins. Every tool here runs as the card
 * owner's OWN Google account; the token never leaves the host.
 *
 * Kinds:
 *   read   — needs mode `read_and_drafts`; results reach the model framed as
 *            untrusted content (boundary 19).
 *   draft  — allowed in both modes (`drafts_only` and `read_and_drafts`).
 *   write  — creates or edits a file / event in the owner's own account; needs
 *            `read_and_drafts`. Gmail has NO send tool: mail stays draft-only.
 *
 * Mode `search_and_read_only` (obj 902821) is a third, narrower mode: Gmail
 * query search and thread read and nothing else (`SEARCH_READ_ONLY_TOOLS`). No
 * draft tool, no Calendar, Drive, Docs, Sheets, Slides or Forms. A card gets it
 * only through an explicit per-bot, per-workspace, per-mailbox grant
 * (services/google-search-read-grants.ts). The two search tools are marked
 * `onlyIn` that mode, so adding them widened no other bot or card.
 *
 * `scopes` lists the OAuth scopes a tool needs as groups: every group must be
 * matched by at least ONE granted scope. A tool whose groups are not covered is
 * refused with a structured "add permission" error before any Google request.
 */

export type GoogleToolKind = 'read' | 'draft' | 'write'
export type GoogleMode = 'drafts_only' | 'read_and_drafts' | 'search_and_read_only'
export type GoogleArea = 'gmail' | 'calendar' | 'drive' | 'docs' | 'sheets' | 'slides' | 'forms'

export interface GoogleToolDef {
  name: string
  area: GoogleArea
  needs: GoogleToolKind
  description: string
  /** Each inner list is an any-of group; all groups must be satisfied. */
  scopes: readonly (readonly string[])[]
  inputSchema: Record<string, unknown>
  /** When set, the tool exists ONLY in these modes (never in any other, whatever its kind). */
  onlyIn?: readonly GoogleMode[]
}

const S = 'https://www.googleapis.com/auth/'
export const SCOPE = {
  mail: 'https://mail.google.com/',
  gmailModify: `${S}gmail.modify`,
  gmailReadonly: `${S}gmail.readonly`,
  gmailCompose: `${S}gmail.compose`,
  calendar: `${S}calendar`,
  calendarReadonly: `${S}calendar.readonly`,
  calendarEvents: `${S}calendar.events`,
  drive: `${S}drive`,
  driveReadonly: `${S}drive.readonly`,
  driveFile: `${S}drive.file`,
  documents: `${S}documents`,
  documentsReadonly: `${S}documents.readonly`,
  spreadsheets: `${S}spreadsheets`,
  spreadsheetsReadonly: `${S}spreadsheets.readonly`,
  presentations: `${S}presentations`,
  presentationsReadonly: `${S}presentations.readonly`,
  formsBody: `${S}forms.body`,
  formsBodyReadonly: `${S}forms.body.readonly`,
  formsResponsesReadonly: `${S}forms.responses.readonly`,
} as const

const MAIL_READ = [SCOPE.mail, SCOPE.gmailModify, SCOPE.gmailReadonly]
const MAIL_COMPOSE = [SCOPE.mail, SCOPE.gmailModify, SCOPE.gmailCompose]
const CAL_READ = [SCOPE.calendar, SCOPE.calendarReadonly, SCOPE.calendarEvents]
const CAL_WRITE = [SCOPE.calendar, SCOPE.calendarEvents]
const DRIVE_READ = [SCOPE.drive, SCOPE.driveReadonly]
const DOCS_READ = [SCOPE.documents, SCOPE.documentsReadonly, SCOPE.drive, SCOPE.driveReadonly]
const SHEETS_READ = [SCOPE.spreadsheets, SCOPE.spreadsheetsReadonly, SCOPE.drive, SCOPE.driveReadonly]
const SLIDES_READ = [SCOPE.presentations, SCOPE.presentationsReadonly, SCOPE.drive, SCOPE.driveReadonly]

const str = (description: string) => ({ type: 'string', description })
const folderId = str('Drive folder id to put the new file in (optional; default: My Drive).')
const rowsSchema = {
  type: 'array',
  description: 'Rows of cell values, e.g. [["Name","Email"],["Ada","ada@example.com"]].',
  items: { type: 'array', items: { type: ['string', 'number', 'boolean', 'null'] } },
}

export const GOOGLE_TOOLS: readonly GoogleToolDef[] = [
  // ── Gmail (draft-only: there is no send tool) ──
  {
    name: 'gmail_list_inbox', area: 'gmail', needs: 'read', scopes: [MAIL_READ],
    description: "List recent messages in the card owner's Gmail inbox (sender, subject, date, preview).",
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'number', description: 'How many messages (1-50, default 20).' },
        unread_only: { type: 'boolean', description: 'Only unread messages.' },
      },
    },
  },
  {
    name: 'gmail_read_message', area: 'gmail', needs: 'read', scopes: [MAIL_READ],
    description: 'Read one Gmail message by id (from gmail_list_inbox).',
    inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
  },
  {
    name: 'gmail_search', area: 'gmail', needs: 'read', scopes: [MAIL_READ], onlyIn: ['search_and_read_only'],
    description:
      "Search the card owner's Gmail with a Gmail search query (after:, before:, from:, to:, newer_than:, free text, OR, \"quoted phrases\"). Read-only. Returns per match: thread_id, message_id, subject, from, to, date, snippet.",
    inputSchema: {
      type: 'object',
      properties: {
        query: str('Gmail search query, passed to Gmail as written (e.g. from:someone@example.com newer_than:7d).'),
        max_results: { type: 'number', description: 'How many matches (1-50, default 20).' },
      },
      required: ['query'],
    },
  },
  {
    name: 'gmail_read_thread', area: 'gmail', needs: 'read', scopes: [MAIL_READ], onlyIn: ['search_and_read_only'],
    description:
      'Read one whole Gmail thread by thread_id (from gmail_search). Read-only. For every message: id, from, to, cc, date, subject, message_id and in_reply_to (the mail headers) and the plain-text body (HTML-only mail is converted to text on the server).',
    inputSchema: { type: 'object', properties: { thread_id: str('Gmail thread id (from gmail_search).') }, required: ['thread_id'] },
  },
  {
    name: 'gmail_create_draft', area: 'gmail', needs: 'draft', scopes: [MAIL_COMPOSE],
    description: "Save an email DRAFT in the card owner's Gmail Drafts folder. Nothing is sent; the owner sends it.",
    inputSchema: {
      type: 'object',
      properties: {
        to: { type: 'string' },
        subject: { type: 'string' },
        body: { type: 'string' },
        in_reply_to: { type: 'string', description: 'Gmail message id this replies to (optional).' },
      },
      required: ['to', 'subject', 'body'],
    },
  },
  // ── Calendar ──
  {
    name: 'calendar_list_events', area: 'calendar', needs: 'read', scopes: [CAL_READ],
    description: "List events on the card owner's primary Google Calendar between two ISO times.",
    inputSchema: {
      type: 'object',
      properties: { from: { type: 'string' }, to: { type: 'string' } },
      required: ['from', 'to'],
    },
  },
  {
    name: 'calendar_create_event', area: 'calendar', needs: 'write', scopes: [CAL_WRITE],
    description:
      "Create an event on the card owner's primary Google Calendar. Guests are listed but Google emails nobody (sendUpdates=none). Returns the event link.",
    inputSchema: {
      type: 'object',
      properties: {
        title: str('Event title.'),
        start: str('Start, ISO date-time (e.g. 2026-12-08T15:00:00-05:00).'),
        end: str('End, ISO date-time.'),
        description: str('Event description (optional).'),
        location: str('Location (optional).'),
        attendees: { type: 'array', items: { type: 'string' }, description: 'Guest email addresses (optional; not emailed).' },
      },
      required: ['title', 'start', 'end'],
    },
  },
  {
    name: 'calendar_update_event', area: 'calendar', needs: 'write', scopes: [CAL_WRITE],
    description: "Change an event on the card owner's primary calendar (only the fields given). Nobody is emailed.",
    inputSchema: {
      type: 'object',
      properties: {
        id: str('Event id (from calendar_list_events or calendar_create_event).'),
        title: str('New title.'),
        start: str('New start, ISO date-time.'),
        end: str('New end, ISO date-time.'),
        description: str('New description.'),
        location: str('New location.'),
      },
      required: ['id'],
    },
  },
  // ── Drive ──
  {
    name: 'drive_search', area: 'drive', needs: 'read', scopes: [DRIVE_READ],
    description: "Search the card owner's Google Drive by words in the name or content. Returns id, name, type, link.",
    inputSchema: {
      type: 'object',
      properties: {
        query: str('Words to look for.'),
        type: { type: 'string', enum: ['any', 'doc', 'sheet', 'slides', 'form', 'folder', 'pdf'], description: 'Only this kind of file (default any).' },
        limit: { type: 'number', description: '1-50, default 20.' },
      },
      required: ['query'],
    },
  },
  {
    name: 'drive_list', area: 'drive', needs: 'read', scopes: [DRIVE_READ],
    description: "List files in a Drive folder (default: the newest files in the owner's Drive).",
    inputSchema: {
      type: 'object',
      properties: { folder_id: str('Folder id (optional).'), limit: { type: 'number', description: '1-50, default 20.' } },
    },
  },
  {
    name: 'drive_get_file', area: 'drive', needs: 'read', scopes: [DRIVE_READ],
    description:
      'Get one Drive file: metadata plus its text (Docs and Slides as plain text, Sheets as CSV of the first tab, text files as-is; capped at 50,000 characters).',
    inputSchema: { type: 'object', properties: { id: str('Drive file id.') }, required: ['id'] },
  },
  // ── Docs ──
  {
    name: 'docs_create', area: 'docs', needs: 'write', scopes: [[SCOPE.documents]],
    description: "Create a Google Doc in the card owner's Drive, optionally with starting text. Returns the link.",
    inputSchema: {
      type: 'object',
      properties: { title: str('Document title.'), text: str('Starting text (optional, plain text).'), folder_id: folderId },
      required: ['title'],
    },
  },
  {
    name: 'docs_read', area: 'docs', needs: 'read', scopes: [DOCS_READ],
    description: 'Read a Google Doc as plain text.',
    inputSchema: { type: 'object', properties: { id: str('Document id (from the URL or drive_search).') }, required: ['id'] },
  },
  {
    name: 'docs_append_text', area: 'docs', needs: 'write', scopes: [[SCOPE.documents]],
    description: 'Add plain text at the end of a Google Doc.',
    inputSchema: {
      type: 'object',
      properties: { id: str('Document id.'), text: str('Text to add.') },
      required: ['id', 'text'],
    },
  },
  {
    name: 'docs_replace_text', area: 'docs', needs: 'write', scopes: [[SCOPE.documents]],
    description: 'Replace every occurrence of some text in a Google Doc.',
    inputSchema: {
      type: 'object',
      properties: {
        id: str('Document id.'),
        find: str('Text to find.'),
        replace: str('Replacement text.'),
        match_case: { type: 'boolean', description: 'Case-sensitive (default true).' },
      },
      required: ['id', 'find', 'replace'],
    },
  },
  // ── Sheets ──
  {
    name: 'sheets_create', area: 'sheets', needs: 'write', scopes: [[SCOPE.spreadsheets]],
    description: "Create a Google Sheet in the card owner's Drive, optionally filled with rows. Returns the link.",
    inputSchema: {
      type: 'object',
      properties: { title: str('Spreadsheet title.'), rows: rowsSchema, folder_id: folderId },
      required: ['title'],
    },
  },
  {
    name: 'sheets_read', area: 'sheets', needs: 'read', scopes: [SHEETS_READ],
    description: 'Read cells from a Google Sheet (default: the whole first tab). Also lists the tab names.',
    inputSchema: {
      type: 'object',
      properties: { id: str('Spreadsheet id.'), range: str("A1 range, e.g. 'Sheet1!A1:D50' (optional).") },
      required: ['id'],
    },
  },
  {
    name: 'sheets_append_rows', area: 'sheets', needs: 'write', scopes: [[SCOPE.spreadsheets]],
    description: 'Append rows after the last row of a tab (values are entered as if typed).',
    inputSchema: {
      type: 'object',
      properties: { id: str('Spreadsheet id.'), range: str("Tab or range, e.g. 'Sheet1' (default: first tab)."), rows: rowsSchema },
      required: ['id', 'rows'],
    },
  },
  {
    name: 'sheets_update_range', area: 'sheets', needs: 'write', scopes: [[SCOPE.spreadsheets]],
    description: 'Overwrite a range of cells starting at the given A1 range (values are entered as if typed).',
    inputSchema: {
      type: 'object',
      properties: { id: str('Spreadsheet id.'), range: str("A1 range, e.g. 'Sheet1!A1'."), rows: rowsSchema },
      required: ['id', 'range', 'rows'],
    },
  },
  // ── Slides ──
  {
    name: 'slides_create', area: 'slides', needs: 'write', scopes: [[SCOPE.presentations]],
    description: "Create a Google Slides deck in the card owner's Drive, optionally with title+body slides. Returns the link.",
    inputSchema: {
      type: 'object',
      properties: {
        title: str('Deck title.'),
        slides: {
          type: 'array',
          description: 'Slides to add (optional), each with a title and body text.',
          items: { type: 'object', properties: { title: { type: 'string' }, body: { type: 'string' } } },
        },
        folder_id: folderId,
      },
      required: ['title'],
    },
  },
  {
    name: 'slides_read', area: 'slides', needs: 'read', scopes: [SLIDES_READ],
    description: 'Read the text of every slide in a Google Slides deck.',
    inputSchema: { type: 'object', properties: { id: str('Presentation id.') }, required: ['id'] },
  },
  // ── Forms ──
  {
    name: 'forms_read', area: 'forms', needs: 'read',
    scopes: [[SCOPE.formsBody, SCOPE.formsBodyReadonly], [SCOPE.formsResponsesReadonly]],
    description: 'Read a Google Form: its questions and its responses (up to 500).',
    inputSchema: { type: 'object', properties: { id: str('Form id (from the edit URL).') }, required: ['id'] },
  },
  {
    name: 'forms_create', area: 'forms', needs: 'write', scopes: [[SCOPE.formsBody]],
    description: "Create a Google Form in the card owner's Drive with questions. Returns the edit and answer links.",
    inputSchema: {
      type: 'object',
      properties: {
        title: str('Form title.'),
        description: str('Text shown under the title (optional).'),
        questions: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              title: { type: 'string' },
              kind: { type: 'string', enum: ['text', 'paragraph', 'choice', 'checkbox'], description: 'Default text.' },
              options: { type: 'array', items: { type: 'string' }, description: 'For choice / checkbox.' },
              required: { type: 'boolean' },
            },
            required: ['title'],
          },
        },
      },
      required: ['title'],
    },
  },
]

export function findGoogleTool(name: string): GoogleToolDef | undefined {
  return GOOGLE_TOOLS.find(t => t.name === name)
}

/**
 * The ONLY tools of mode `search_and_read_only` (obj 902821): Gmail query
 * search, whole-thread read and single-message read. Enforced by name at the
 * dispatch layer too (services/connector-broker.ts), so a call to anything
 * else — send, delete, trash, label, archive, settings, a draft, another
 * Google service — is refused before any Google request.
 */
export const SEARCH_READ_ONLY_TOOLS: readonly string[] = ['gmail_search', 'gmail_read_thread', 'gmail_read_message']

/**
 * True when the mode permits the tool. Enforced before ANY upstream request.
 * `readAreas` (obj 902662): on a drafts-only card, the services the card owner
 * opened READ-ONLY to this bot; only `read` tools of those areas pass, never a
 * `write` tool.
 */
export function googleModeAllows(
  mode: GoogleMode,
  tool: Pick<GoogleToolDef, 'needs' | 'area'> & Partial<Pick<GoogleToolDef, 'name' | 'onlyIn'>>,
  readAreas: readonly string[] = [],
): boolean {
  if (mode === 'search_and_read_only') {
    return !!tool.name && SEARCH_READ_ONLY_TOOLS.includes(tool.name) && tool.needs === 'read' && tool.area === 'gmail'
  }
  if (tool.onlyIn && !tool.onlyIn.includes(mode)) return false
  if (tool.needs === 'draft' || mode === 'read_and_drafts') return true
  return tool.needs === 'read' && readAreas.includes(tool.area)
}

export function googleToolsForMode(mode: GoogleMode, readAreas: readonly string[] = []): GoogleToolDef[] {
  return GOOGLE_TOOLS.filter(t => googleModeAllows(mode, t, readAreas))
}

function scopeSet(granted: string | readonly string[] | null | undefined): Set<string> {
  const list = typeof granted === 'string' ? granted.split(/\s+/) : [...(granted ?? [])]
  return new Set(list.filter(Boolean))
}

/**
 * The scopes to ASK for so the tool works: for every group the grant does not
 * cover, the group's first (preferred) scope. Empty = the grant covers it.
 */
export function missingScopesFor(tool: Pick<GoogleToolDef, 'scopes'>, granted: string | readonly string[] | null | undefined): string[] {
  const have = scopeSet(granted)
  const out: string[] = []
  for (const group of tool.scopes) {
    if (!group.some(s => have.has(s))) out.push(group[0])
  }
  return out
}

/** Short human name for a scope ("Forms", "Drive"), for buttons and Settings. */
export function scopeLabel(scope: string): string {
  const s = scope.replace('https://www.googleapis.com/auth/', '')
  if (s.startsWith('forms.responses')) return 'Forms responses'
  if (s.startsWith('forms')) return 'Forms'
  if (s.startsWith('drive')) return 'Drive'
  if (s.startsWith('documents')) return 'Docs'
  if (s.startsWith('spreadsheets')) return 'Sheets'
  if (s.startsWith('presentations')) return 'Slides'
  if (s.startsWith('calendar')) return 'Calendar'
  if (s.startsWith('gmail') || scope === SCOPE.mail) return 'Gmail'
  return s
}

const AREA_LABEL: Record<GoogleArea, string> = {
  gmail: 'Gmail', calendar: 'Calendar', drive: 'Drive', docs: 'Docs', sheets: 'Sheets', slides: 'Slides', forms: 'Forms',
}

/**
 * Per tool area, whether the grant covers EVERY tool in it. Used by Settings
 * (what agents can do now / what needs "Add Google permission").
 */
export function googleAreaCoverage(granted: string | null | undefined): { area: string; ok: boolean; missing: string[] }[] {
  const areas = [...new Set(GOOGLE_TOOLS.map(t => t.area))]
  return areas.map(area => {
    const missing = new Set<string>()
    for (const t of GOOGLE_TOOLS.filter(x => x.area === area)) for (const s of missingScopesFor(t, granted)) missing.add(s)
    return { area: AREA_LABEL[area], ok: missing.size === 0, missing: [...missing] }
  })
}

// ── Why a session has no Google (obj 902591 D) ─────────────────────────────

export const GOOGLE_ABSENT_REASONS = [
  'not_connected',
  'client_unknown',
  'token_unreadable',
  'access_rule',
  'bot_scope',
  'delegated_card',
] as const
export type GoogleAbsentReason = (typeof GOOGLE_ABSENT_REASONS)[number]

/** What the worker tells the user, once, for each absent reason. */
export const GOOGLE_ABSENT_TEXT: Record<GoogleAbsentReason, string> = {
  not_connected: 'the card owner has not connected Google. They click "Connect Google" on the card (or Settings → Connectors → Google Workspace).',
  client_unknown: "the owner's Google connection was made with a sign-in app this server no longer has. They click \"Connect Google\" on the card to connect again.",
  token_unreadable: "the owner's saved Google sign-in could not be read. They click \"Connect Google\" on the card to connect again.",
  access_rule: "the owner's \"Who can use it\" rule for Google Workspace leaves this agent or workspace out. They change it in Settings → Connectors → Google Workspace.",
  bot_scope: "this bot's session pack does not include Google Workspace. An admin changes the bot's access.",
  delegated_card: 'someone else assigned this card to the owner, and the owner has not allowed their Google on work assigned by others. They turn on "work assigned by others" in Settings → Connectors → Google Workspace → Who can use it.',
}

export function isGoogleAbsentReason(v: unknown): v is GoogleAbsentReason {
  return typeof v === 'string' && (GOOGLE_ABSENT_REASONS as readonly string[]).includes(v)
}

/** Text a refused tool call returns when the grant lacks a scope. Worker reports it once and stops. */
export const GOOGLE_SCOPE_MISSING_CODE = 'GOOGLE_PERMISSION_MISSING'

// ── Worker prompt lines (prompt-builder.ts) ─────────────────────────────────

function toolLine(mode: GoogleMode, readAreas: readonly string[]): string {
  const byArea = new Map<string, string[]>()
  for (const t of googleToolsForMode(mode, readAreas)) {
    const k = AREA_LABEL[t.area]
    byArea.set(k, [...(byArea.get(k) ?? []), t.name])
  }
  return [...byArea.entries()].map(([a, names]) => `${a}: ${names.map(n => `\`${n}\``).join(', ')}`).join('; ')
}

/**
 * The Google lines of the worker prompt's Identity block. `mode` is the card's
 * connector mode (a scoped bot's pack, else read_and_drafts).
 */
export function googleIdentityPromptLines(mode: GoogleMode, readAreas: readonly string[] = []): string[] {
  const extra = mode === 'drafts_only' ? readAreas.filter((a): a is GoogleArea => a in AREA_LABEL) : []
  return [
    `- \`GOOGLE_WORKSPACE_CONNECTION=user\` + \`USER_GOOGLE_EMAIL\` — you act in Google ONLY as that address, through the \`google-workspace\` MCP tools (brokered by the host; no Google credential is in your env or on disk). This card's Google mode is \`${mode}\`${extra.length ? ` plus read-only ${extra.map(a => AREA_LABEL[a]).join(', ')}` : ''}; its tools are — ${toolLine(mode, extra)}.`,
    mode === 'search_and_read_only'
      ? '  This card may only SEARCH and READ Gmail (the owner granted this bot read-only search on this one mailbox). It has no draft tool and cannot send, delete, trash, label or archive mail, change settings, or touch Calendar, Drive, Docs, Sheets, Slides or Forms; the broker refuses those calls. Say so plainly if asked.'
      : mode === 'read_and_drafts'
      ? '  Use these for Docs, Sheets, Slides, Drive, Forms and Calendar work: create, read and edit files and events in the owner\'s own account, and give the user the link the tool returns. Do NOT tell the user you lack Google access when a tool above covers the job. Gmail is draft-only: save a draft, never send.'
      : extra.length
        ? `  This card may save Gmail drafts and READ ${extra.map(a => AREA_LABEL[a]).join(', ')} (the owner allowed read-only access for this bot). It cannot create or edit files or events, and cannot read any other Google service. Say so plainly if asked.`
        : '  This card may only save Gmail drafts; it cannot read mail or touch Drive, Docs, Sheets, Slides, Forms or Calendar. Say so plainly if asked.',
    '  Never use another person\'s saved Google login, a platform or shared Google credential, a credential file, or any other workaround to do Google work. If a tool call is refused, quote the refusal reason to the user ONCE and stop that line of work. Do not retry it, do not file other cards to get around it. A `GOOGLE_PERMISSION_MISSING` refusal already put an "Add Google permission" button on this card for the owner.',
    '- `GOOGLE_WORKSPACE_CONNECTION=absent` — no Google for this session; `GOOGLE_WORKSPACE_ABSENT_REASON` says why (not_connected, client_unknown, token_unreadable, access_rule, bot_scope, delegated_card). Do NOT send email. When the work needs Google, put ONE Connect prompt on the card with `curl -s -X POST "${CC_CONNECTOR_BROKER_URL:-http://localhost:3002/api/session-broker}/google/needs-access" -H "X-CC-Session-Token: $CC_SESSION_TOKEN"`, tell the user in one sentence what the reason means and what to click, and stop that line of work.',
  ]
}
