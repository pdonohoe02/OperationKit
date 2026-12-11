/**
 * Loop MCP tools (obj 902218, card 2 of docs/design/LOOPS.md §5.3).
 *
 * Each loop tool wraps exactly ONE REST route under /api/loops.
 */
import {
  ID_SCHEMA,
  ToolError,
  WS_FILTER,
  compact,
  intArg,
  limitArg,
  pick,
  qs,
  strArg,
  type Args,
  type McpTool,
  type Method,
  type RestCall,
} from './agent-mcp-helpers.js'

/**
 * The loops model in one paragraph (obj 902335), on the whoami description so a
 * fresh assistant that has never seen this install learns it from the connector.
 * docs/api/README.md "Loops model" says the same.
 */
export const LOOPS_MODEL =
  'Loops model: a loop is ONE goal in ONE workspace, owned by ONE bot, holding the cards that do the work. ' +
  'display_status is needs_you (a person must decide), stuck, working, review (the owner bot marked it complete; a person checks it), closed or dropped. ' +
  'Bots start, edit, link cards and complete_loop; only a person closes, sends back, drops or reopens one, in the web app (no tool does). ' +
  'Decisions can attach to a loop. A bot acts with as_bot = its chat slug (checked by the server, never taken from the key). ' +
  'Loops can be switched off: loops_status tells "off" from "no loops". ' +
  'To browse loops the way the Feed page shows them, use loop_feed (loops needing a decision first, then by recent work; page with next_cursor). ' +
  'High Agency = a bot\'s hourly self-directed wake (get_high_agency, where this install has it).'

/**
 * Each loop tool wraps exactly ONE REST route under /api/loops, named here as
 * data so `agent-mcp-loops.test.ts` can assert, per tool, that the route
 * exists on the loops router, sits on the agent surface with the tool's scope,
 * is in the OpenAPI spec, and is the only call the tool makes. The REST route
 * is the one permission check. Closing, sending back, dropping and reopening a
 * loop have NO tool: they are a person's click in the browser (§10.2).
 */
export const LOOP_TOOL_ROUTES = {
  list_loops: { method: 'GET', path: '/api/loops' },
  get_loop: { method: 'GET', path: '/api/loops/:id' },
  start_loop: { method: 'POST', path: '/api/loops' },
  post_loop_update: { method: 'POST', path: '/api/loops/:id/updates' },
  link_loop_cards: { method: 'POST', path: '/api/loops/:id/cards' },
  unlink_loop_card: { method: 'DELETE', path: '/api/loops/:id/cards/:cardId' },
  add_loop_helper: { method: 'POST', path: '/api/loops/:id/helpers' },
  remove_loop_helper: { method: 'DELETE', path: '/api/loops/:id/helpers/:slug' },
  handoff_loop: { method: 'POST', path: '/api/loops/:id/handoff' },
  complete_loop: { method: 'POST', path: '/api/loops/:id/complete' },
  // obj 902335: the rest of the lifecycle a bot may drive, plus the switch probe.
  update_loop: { method: 'PATCH', path: '/api/loops/:id' },
  loop_summary: { method: 'GET', path: '/api/loops/summary' },
  get_loop_timeline: { method: 'GET', path: '/api/loops/:id/timeline' },
  loops_status: { method: 'GET', path: '/api/loops/status' },
  // obj 902338: the Feed page's paged feed (obj 902316), for browsing every loop.
  loop_feed: { method: 'GET', path: '/api/loops/feed' },
} as const satisfies Record<string, { method: Method; path: string }>
export type LoopToolName = keyof typeof LOOP_TOOL_ROUTES

/** Fill a LOOP_TOOL_ROUTES template and call it. */
function loopRest(rest: RestCall, tool: LoopToolName, params: Record<string, string | number> = {}, query = '', body?: unknown): Promise<any> {
  const r = LOOP_TOOL_ROUTES[tool]
  const path = r.path.replace(/:([a-zA-Z]+)/g, (_, k: string) => encodeURIComponent(String(params[k])))
  return rest(r.method, `${path}${query}`, body)
}

/** A loop id: 12, "12" or "L-12". */
function loopIdArg(args: Args): number {
  const raw = args.id
  const m = typeof raw === 'number' ? (Number.isInteger(raw) && raw > 0 ? raw : null) : typeof raw === 'string' ? /^\s*(?:L-?)?(\d{1,12})\s*$/i.exec(raw)?.[1] : null
  const n = Number(m)
  if (!m || !Number.isSafeInteger(n) || n <= 0) throw new ToolError(400, 'id must be a loop number (12 or "L-12")')
  return n
}

const LOOP_ID_SCHEMA = { type: ['integer', 'string'], description: 'Loop number: 12 or "L-12" (from list_loops / start_loop)' }
const AS_BOT_SCHEMA = {
  type: 'string',
  description: 'Your bot\'s chat slug, when you act as a bot (the loop\'s owner or a helper). A registered outside bot may give its registry name instead (e.g. "Acme Assistant", stored as its registry slug acme-assistant). Checked by the server: the bot must be installed (or registered) and allowed in the loop\'s workspace. Never taken from your key. Omit to act as the person who owns this key.',
}

function withAsBot(a: Args, body: Record<string, unknown> = {}): Record<string, unknown> {
  const asBot = strArg(a, 'as_bot')
  return asBot ? { ...body, as_bot: asBot } : body
}

const LOOP_ROW = ['id', 'ref', 'url', 'workspace', 'title', 'goal', 'state', 'display_status', 'status_label', 'owner_bot', 'helpers', 'requested_by', 'card_counts', 'open_decisions', 'stuck_reason', 'last_activity_at'] as const
function slimLoop(l: Record<string, unknown>): Record<string, unknown> {
  const u = l.latest_update as Record<string, unknown> | null | undefined
  return compact({
    ...pick(l, LOOP_ROW),
    latest_update: u ? compact(pick(u, ['at', 'actor', 'kind', 'body']), 300) : undefined,
  }, 400)
}

function loopReceipt(confirmation: string, r: Record<string, unknown>, extra: Record<string, unknown> = {}): Record<string, unknown> {
  const loop = (r.loop ?? {}) as Record<string, unknown>
  return compact({
    confirmation,
    id: loop.id ?? r.loop_id,
    ref: loop.ref ?? r.ref,
    url: loop.url ?? r.url,
    ...pick(loop, ['title', 'state', 'display_status', 'owner_bot', 'workspace']),
    ...extra,
  }, 600)
}

/**
 * The `loops` block of get_attention / board_briefing (§5.3): loops this caller
 * can see that need the person, are stuck, or wait for review. Best effort:
 * with loops switched off (or no access) the block is left out, never an error.
 */
export async function attentionLoops(rest: RestCall, workspace?: string): Promise<Record<string, unknown>[] | undefined> {
  try {
    const r = await rest('GET', `/api/loops${qs({ status: 'needs_you,stuck,review', workspace, limit: 20 })}`)
    return Array.isArray(r?.loops) ? r.loops.map((l: Record<string, unknown>) => slimLoop(l)) : undefined
  } catch {
    return undefined
  }
}

export const LOOP_TOOLS: McpTool[] = [
  {
    name: 'list_loops',
    access: 'read',
    scope: 'board:read',
    description: 'List loops: bot-owned projects with ONE goal that hold the cards doing the work; a person signs them off. Newest activity first. Each row: ref (L-12), title, goal, display_status (needs_you, stuck, working, review = complete and waiting for sign-off, closed, dropped), owner bot, helpers, card counts and the latest update. Default: open and in-review loops. Page with before = next_before. Use this to FILTER (status, helper, words); to BROWSE every loop in the Feed page\'s order (decisions first, then recent work, closed last) use loop_feed.',
    inputSchema: {
      type: 'object',
      properties: {
        workspace: WS_FILTER,
        owner_bot: { type: 'string', description: 'Only loops this bot owns (chat slug)' },
        helper_bot: { type: 'string', description: 'Only loops this bot helps on' },
        status: { type: 'string', description: 'Comma list: needs_you, stuck, working, review, closed, dropped, active (default: open + review), open, needs_person (needs_you + review), all' },
        requested_by: { type: ['integer', 'string'], description: 'A user id, or "me"' },
        q: { type: 'string', description: 'Words in the title or goal' },
        before: { type: 'string', description: 'next_before from the previous page' },
        limit: { type: 'integer', minimum: 1, maximum: 50, description: 'Default 20' },
        as_bot: AS_BOT_SCHEMA,
      },
    },
    run: async (a, rest) => {
      const r = await loopRest(rest, 'list_loops', {}, qs({
        workspace: strArg(a, 'workspace'), owner_bot: strArg(a, 'owner_bot'), helper_bot: strArg(a, 'helper_bot'),
        status: strArg(a, 'status'), requested_by: a.requested_by === undefined || a.requested_by === null || a.requested_by === '' ? undefined : String(a.requested_by),
        q: strArg(a, 'q'), before: strArg(a, 'before'), limit: a.limit === undefined ? undefined : limitArg(a, 20, 50), as_bot: strArg(a, 'as_bot'),
      }))
      return { loops: (r.loops ?? []).map((l: Record<string, unknown>) => slimLoop(l)), next_before: r.next_before ?? null }
    },
  },
  {
    name: 'get_loop',
    access: 'read',
    scope: 'board:read',
    description: 'One loop in full: goal, context, who asked and the quoted request, owner and helpers, the linked cards you can open (with status, PR and merged state; the rest as a count), open decisions, the completion summary and outcomes when it is in review, and the newest timeline items.',
    inputSchema: { type: 'object', required: ['id'], properties: { id: LOOP_ID_SCHEMA, as_bot: AS_BOT_SCHEMA } },
    run: async (a, rest) => {
      const r = await loopRest(rest, 'get_loop', { id: loopIdArg(a) }, qs({ as_bot: strArg(a, 'as_bot') }))
      const timeline = (r.timeline ?? {}) as { events?: Record<string, unknown>[]; next_before?: unknown }
      return {
        ...compact({ ...r, timeline: undefined, cards: undefined }, 2000),
        cards: (r.cards ?? []).map((c: Record<string, unknown>) => compact(c, 300)),
        timeline: (timeline.events ?? []).slice(0, 30).map(e => compact(e, 600)),
      }
    },
  },
  {
    name: 'start_loop',
    access: 'write',
    scope: 'board:write',
    description: 'Start a loop for a piece of WORK (not for a question): one loop per separate goal. Give a short title, ONE checkable goal (what is true when it is done) and optionally the cards that already do the work (their child cards come along). Acting as a bot (as_bot), you own the loop; acting as the person, name owner_bot. If an open loop already covers it, this answers possible_duplicate and starts nothing: post an update on that loop instead, or call again with file_anyway: true for genuinely different work. Always pass a fresh idempotency_key and reuse it verbatim on retry.',
    inputSchema: {
      type: 'object',
      required: ['title', 'goal'],
      properties: {
        workspace: { type: 'string', description: 'Workspace slug (required unless you reach exactly one workspace; the error lists the ones you may use)' },
        title: { type: 'string', maxLength: 200 },
        goal: { type: 'string', maxLength: 2000, description: 'ONE checkable statement: what is true when the loop is done' },
        context: { type: 'string', maxLength: 4000, description: 'Why, constraints, what was agreed' },
        origin_why: { type: 'string', maxLength: 500, description: 'One line: why this was asked' },
        card_ids: { type: 'array', items: { type: 'integer' }, maxItems: 100, description: 'Cards to link now' },
        include_children: { type: 'boolean', description: 'Link each card\'s child cards too (default true)' },
        owner_bot: { type: 'string', description: 'Acting as the person: the chat slug of the bot that will own the loop, or the name of a registered outside bot (e.g. "Acme Assistant"). Unknown names are refused. Acting as a bot: omit (you own it).' },
        idempotency_key: { type: 'string', description: '1-120 printable characters, no spaces. Same key = the same loop back.' },
        file_anyway: { type: 'boolean', description: 'Start it even though a near-identical open loop exists' },
        as_bot: AS_BOT_SCHEMA,
      },
    },
    run: async (a, rest) => {
      const body: Record<string, unknown> = { title: strArg(a, 'title', true), goal: strArg(a, 'goal', true) }
      for (const k of ['workspace', 'context', 'origin_why', 'owner_bot', 'idempotency_key'] as const) {
        const v = strArg(a, k)
        if (v !== undefined) body[k] = v
      }
      if (a.card_ids !== undefined) body.card_ids = a.card_ids
      if (typeof a.include_children === 'boolean') body.include_children = a.include_children
      if (a.file_anyway === true) body.file_anyway = true
      try {
        const r = await loopRest(rest, 'start_loop', {}, '', withAsBot(a, body))
        if (r.reused) return loopReceipt(`${r.ref} already exists for this idempotency_key; nothing new was started.`, r, { reused: true })
        return loopReceipt(`Started ${r.ref} "${(r.loop as Record<string, unknown>)?.title ?? body.title}".`, r, r.cards ? { cards: r.cards } : {})
      } catch (err) {
        if (err instanceof ToolError && err.status === 409 && err.body?.code === 'possible_duplicate') {
          return { started: false, possible_duplicate: err.body.possible_duplicate, note: err.message }
        }
        throw err
      }
    },
  },
  {
    name: 'post_loop_update',
    access: 'write',
    scope: 'board:write',
    description: 'Post ONE progress note on a loop after something moved it: what is done, what is pending, what is next. No update when nothing changed. The owner bot\'s note is an update; a helper bot\'s is a helper reply. Max 2,000 characters.',
    inputSchema: { type: 'object', required: ['id', 'body'], properties: { id: LOOP_ID_SCHEMA, body: { type: 'string', maxLength: 2000 }, as_bot: AS_BOT_SCHEMA } },
    run: async (a, rest) => {
      const id = loopIdArg(a)
      const r = await loopRest(rest, 'post_loop_update', { id }, '', withAsBot(a, { body: strArg(a, 'body', true) }))
      return compact({ confirmation: `Posted a${r.kind === 'helper_reply' ? ' helper reply' : 'n update'} on ${r.ref}.`, id, ref: r.ref, url: r.url, kind: r.kind, event_id: r.event_id })
    },
  },
  {
    name: 'link_loop_cards',
    access: 'write',
    scope: 'board:write',
    description: 'Link cards to a loop (owner bot or a person). A card is in at most one loop: a card in another loop is refused with that loop\'s id unless move: true (a bot may only move a card between two loops it owns). Child cards come along unless include_children is false. Same workspace only.',
    inputSchema: {
      type: 'object',
      required: ['id', 'card_ids'],
      properties: {
        id: LOOP_ID_SCHEMA,
        card_ids: { type: 'array', items: { type: 'integer' }, minItems: 1, maxItems: 100 },
        include_children: { type: 'boolean', description: 'Default true' },
        move: { type: 'boolean', description: 'Move cards that are in another loop' },
        as_bot: AS_BOT_SCHEMA,
      },
    },
    run: async (a, rest) => {
      const id = loopIdArg(a)
      const body: Record<string, unknown> = { card_ids: a.card_ids }
      if (typeof a.include_children === 'boolean') body.include_children = a.include_children
      if (a.move === true) body.move = true
      const r = await loopRest(rest, 'link_loop_cards', { id }, '', withAsBot(a, body))
      return compact({ confirmation: `Linked ${r.linked?.length ?? 0} card(s) to ${r.ref}${r.inherited?.length ? ` (+${r.inherited.length} child cards)` : ''}.`, id, ref: r.ref, url: r.url, linked: r.linked, already: r.already, inherited: r.inherited, skipped_children: r.skipped_children })
    },
  },
  {
    name: 'unlink_loop_card',
    access: 'write',
    scope: 'board:write',
    description: 'Take a card out of a loop (owner bot or a person). Its child cards stay unless include_children is true.',
    inputSchema: { type: 'object', required: ['id', 'card_id'], properties: { id: LOOP_ID_SCHEMA, card_id: ID_SCHEMA, include_children: { type: 'boolean' }, as_bot: AS_BOT_SCHEMA } },
    run: async (a, rest) => {
      const id = loopIdArg(a)
      const cardId = intArg(a, 'card_id', true) as number
      const r = await loopRest(rest, 'unlink_loop_card', { id, cardId }, qs({ as_bot: strArg(a, 'as_bot'), include_children: a.include_children === true ? 'true' : undefined }))
      return compact({ confirmation: `Unlinked #${cardId} from ${r.ref}.`, id, ref: r.ref, unlinked: r.unlinked })
    },
  },
  {
    name: 'add_loop_helper',
    access: 'write',
    scope: 'board:write',
    description: 'Bring a helper bot onto a loop (owner bot or a person). A helper can read the loop and post updates; only the owner links cards, hands off or marks complete. The helper must be allowed in the loop\'s workspace.',
    inputSchema: { type: 'object', required: ['id', 'bot'], properties: { id: LOOP_ID_SCHEMA, bot: { type: 'string', description: 'The helper\'s chat slug' }, as_bot: AS_BOT_SCHEMA } },
    run: async (a, rest) => {
      const id = loopIdArg(a)
      const bot = strArg(a, 'bot', true)
      const r = await loopRest(rest, 'add_loop_helper', { id }, '', withAsBot(a, { bot }))
      return compact({ confirmation: r.added ? `Added ${bot} as a helper on ${r.ref}.` : `${bot} already helps on ${r.ref}.`, id, ref: r.ref, added: r.added })
    },
  },
  {
    name: 'remove_loop_helper',
    access: 'write',
    scope: 'board:write',
    description: 'Remove a helper bot from a loop (owner bot or a person; a helper may remove itself).',
    inputSchema: { type: 'object', required: ['id', 'bot'], properties: { id: LOOP_ID_SCHEMA, bot: { type: 'string' }, as_bot: AS_BOT_SCHEMA } },
    run: async (a, rest) => {
      const id = loopIdArg(a)
      const bot = strArg(a, 'bot', true) as string
      const r = await loopRest(rest, 'remove_loop_helper', { id, slug: bot }, qs({ as_bot: strArg(a, 'as_bot') }))
      return compact({ confirmation: r.removed ? `Removed ${bot} from ${r.ref}.` : `${bot} was not a helper on ${r.ref}.`, id, ref: r.ref, removed: r.removed })
    },
  },
  {
    name: 'handoff_loop',
    access: 'write',
    scope: 'board:write',
    description: 'Give a loop to another bot (e.g. the work turned out to be legal, not dev). The new owner must be installed and allowed in the loop\'s workspace. The old owner stays as a helper unless keep_old_owner_as_helper is false.',
    inputSchema: {
      type: 'object',
      required: ['id', 'to_bot'],
      properties: { id: LOOP_ID_SCHEMA, to_bot: { type: 'string' }, note: { type: 'string', maxLength: 2000 }, keep_old_owner_as_helper: { type: 'boolean' }, as_bot: AS_BOT_SCHEMA },
    },
    run: async (a, rest) => {
      const id = loopIdArg(a)
      const body: Record<string, unknown> = { to_bot: strArg(a, 'to_bot', true) }
      const note = strArg(a, 'note')
      if (note !== undefined) body.note = note
      if (typeof a.keep_old_owner_as_helper === 'boolean') body.keep_old_owner_as_helper = a.keep_old_owner_as_helper
      const r = await loopRest(rest, 'handoff_loop', { id }, '', withAsBot(a, body))
      return loopReceipt(`Handed ${(r.loop as Record<string, unknown>)?.ref ?? `L-${id}`} to ${body.to_bot}.`, r)
    },
  },
  {
    name: 'complete_loop',
    access: 'write',
    scope: 'board:write',
    description: 'Owner bot only: mark a loop complete when its goal is met. It then waits for a person to close it or send it back; you never close a loop. Give a summary and one outcome line per part of the goal, each pointing at its evidence (card numbers, PR links with their merged state checked on GitHub, a doc path). Refused while a linked card is queued or running, or a decision on the loop or a linked card is open: finish, cancel or unlink those first.',
    inputSchema: {
      type: 'object',
      required: ['id', 'summary', 'outcomes', 'as_bot'],
      properties: {
        id: LOOP_ID_SCHEMA,
        summary: { type: 'string', maxLength: 4000 },
        outcomes: {
          type: 'array',
          minItems: 1,
          maxItems: 20,
          items: {
            type: 'object',
            required: ['criterion', 'evidence'],
            properties: {
              criterion: { type: 'string', maxLength: 500 },
              evidence: { type: 'string', maxLength: 2000 },
              card_ids: { type: 'array', items: { type: 'integer' } },
              pr_urls: { type: 'array', items: { type: 'string' } },
            },
          },
        },
        fyi: { type: 'boolean', description: 'true ONLY when the loop shipped no change (read-only work: no pull request, nothing written, sent or spent outside the cards). The loop is archived as Completed (FYI) and nobody has to close it. The server checks the cards and refuses (409 fyi_not_allowed) when one has a pull request, waits for a sign-off, or may have changed something.' },
        as_bot: AS_BOT_SCHEMA,
      },
    },
    run: async (a, rest) => {
      const id = loopIdArg(a)
      const r = await loopRest(rest, 'complete_loop', { id }, '', withAsBot(a, { summary: strArg(a, 'summary', true), outcomes: a.outcomes, ...(a.fyi === undefined ? {} : { fyi: a.fyi }) }))
      return loopReceipt(`Marked ${(r.loop as Record<string, unknown>)?.ref ?? `L-${id}`} complete; it now waits for a person to review it.`, r)
    },
  },
  // ── obj 902335: edit, counts, older timeline pages, and the on/off switch ──
  {
    name: 'update_loop',
    access: 'write',
    scope: 'board:write',
    description: 'Edit a loop\'s title, goal or context (owner bot or a person). Only the fields you pass change. A goal change is recorded on the timeline with the old and new goal, so say why in a post_loop_update. Refused on a closed or dropped loop (not_active). Closing, sending back, dropping or reopening a loop has no tool: that is a person\'s click in the web app.',
    inputSchema: {
      type: 'object',
      required: ['id'],
      properties: {
        id: LOOP_ID_SCHEMA,
        title: { type: 'string', maxLength: 200 },
        goal: { type: 'string', maxLength: 2000, description: 'ONE checkable statement: what is true when the loop is done' },
        context: { type: 'string', maxLength: 4000, description: 'Why, constraints, what was agreed. "" clears it.' },
        as_bot: AS_BOT_SCHEMA,
      },
    },
    run: async (a, rest) => {
      const id = loopIdArg(a)
      const body: Record<string, unknown> = {}
      for (const k of ['title', 'goal'] as const) {
        const v = strArg(a, k)
        if (v !== undefined) body[k] = v
      }
      if (typeof a.context === 'string') body.context = a.context
      if (Object.keys(body).length === 0) throw new ToolError(400, 'pass at least one of title, goal or context')
      const r = await loopRest(rest, 'update_loop', { id }, '', withAsBot(a, body))
      return loopReceipt(`Updated ${(r.loop as Record<string, unknown>)?.ref ?? `L-${id}`} (${Object.keys(body).join(', ')}).`, r, { goal: (r.loop as Record<string, unknown> | undefined)?.goal })
    },
  },
  {
    name: 'loop_summary',
    access: 'read',
    scope: 'board:read',
    description: 'How many loops you can see per display status: needs_you, stuck, working, review (complete, waiting for a person), closed, dropped; plus needs_person (needs_you + review) and active. One call instead of paging list_loops. Optional workspace and owner_bot narrow it.',
    inputSchema: {
      type: 'object',
      properties: {
        workspace: WS_FILTER,
        owner_bot: { type: 'string', description: 'Only loops this bot owns (chat slug)' },
        as_bot: AS_BOT_SCHEMA,
      },
    },
    run: async (a, rest) => loopRest(rest, 'loop_summary', {}, qs({ workspace: strArg(a, 'workspace'), owner_bot: strArg(a, 'owner_bot'), as_bot: strArg(a, 'as_bot') })),
  },
  {
    name: 'get_loop_timeline',
    access: 'read',
    scope: 'board:read',
    description: 'Older pages of a loop\'s timeline (get_loop shows the newest items). Newest first; pass before = next_before from the previous page; next_before null = no older items. An item about a card you cannot open keeps its kind, actor and time but has no card id or text.',
    inputSchema: {
      type: 'object',
      required: ['id'],
      properties: {
        id: LOOP_ID_SCHEMA,
        before: { type: ['integer', 'string'], description: 'next_before from get_loop\'s timeline or the previous page' },
        as_bot: AS_BOT_SCHEMA,
      },
    },
    run: async (a, rest) => {
      const id = loopIdArg(a)
      const before = a.before === undefined || a.before === null || a.before === '' ? undefined : String(a.before)
      const r = await loopRest(rest, 'get_loop_timeline', { id }, qs({ before, as_bot: strArg(a, 'as_bot') }))
      return { loop_id: r.loop_id ?? id, events: (r.events ?? []).map((e: Record<string, unknown>) => compact(e, 600)), next_before: r.next_before ?? null }
    },
  },
  {
    name: 'loop_feed',
    access: 'read',
    scope: 'board:read',
    description: 'The loops Feed, in the same order as the Feed page: the first page leads with pinned = loops waiting on a decision (newest decision first, each with that decision\'s id and question; pinned_total = how many in all), then loops = every other loop, open first, then ready for review, then closed and dropped, each group by most recent work. Pass cursor = next_cursor from the previous page, verbatim, to get the next older loops (pinned is null on later pages, and no loop repeats); next_cursor null = the end. Optional workspace, owner_bot and requested_by narrow it; limit 1-50, default 20. Read-only.',
    inputSchema: {
      type: 'object',
      properties: {
        workspace: WS_FILTER,
        owner_bot: { type: 'string', description: 'Only loops this bot owns (chat slug)' },
        requested_by: { type: ['integer', 'string'], description: 'A user id, or "me"' },
        cursor: { type: 'string', description: 'next_cursor from the previous loop_feed page, passed back unchanged. Omit for the first page.' },
        limit: { type: 'integer', minimum: 1, maximum: 50, description: 'Loops per page (pinned loops are extra). Default 20, max 50.' },
      },
    },
    run: async (a, rest) => {
      const r = await loopRest(rest, 'loop_feed', {}, qs({
        workspace: strArg(a, 'workspace'), owner_bot: strArg(a, 'owner_bot'),
        requested_by: a.requested_by === undefined || a.requested_by === null || a.requested_by === '' ? undefined : String(a.requested_by),
        cursor: strArg(a, 'cursor'), limit: limitArg(a, 20, 50),
      }))
      const pinned = Array.isArray(r?.pinned)
        ? r.pinned.map((l: Record<string, unknown>) => {
          const d = l.decision as Record<string, unknown> | null | undefined
          return { ...slimLoop(l), decision: d ? compact(pick(d, ['id', 'question', 'created_at']), 400) : null }
        })
        : null
      return {
        pinned,
        pinned_total: r?.pinned_total ?? null,
        loops: (r?.loops ?? []).map((l: Record<string, unknown>) => ({ ...slimLoop(l), group: l.group })),
        next_cursor: r?.next_cursor ?? null,
        limit: r?.limit,
      }
    },
  },
  {
    name: 'loops_status',
    access: 'read',
    scope: 'board:read',
    description: 'Are loops switched on for this install? { enabled: true|false }. Works while loops are off, so call it when a loop tool answers loops_disabled, or before telling anyone "there are no loops": enabled false means the feature is off, not that nothing exists.',
    inputSchema: { type: 'object', properties: {} },
    run: async (_a, rest) => {
      const r = await loopRest(rest, 'loops_status')
      const enabled = r?.enabled === true
      return { enabled, note: enabled ? 'Loops are on.' : 'Loops are switched off on this install (settings.loops_enabled). Loop tools answer 403 loops_disabled until an admin turns them on.' }
    },
  },
]
