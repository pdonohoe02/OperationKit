/**
 * Read-only board, workspace, agent and chat-agent MCP tools.
 */
import {
  ID_SCHEMA,
  MAX_TEXT_CHARS,
  SEARCH_CARDS_SCHEMA,
  STATUSES,
  WS_FILTER,
  cardUrl,
  clipMcp,
  compact,
  getCard,
  idArg,
  limitArg,
  pick,
  qs,
  searchCards,
  slimCard,
  strArg,
  type McpTool,
} from './agent-mcp-helpers.js'
import { LOOPS_MODEL, attentionLoops } from './agent-mcp-loops.js'

export const BOARD_TOOLS: McpTool[] = [
  // ── board: read ──
  {
    name: 'whoami',
    access: 'read',
    scope: null,
    description: 'Who this connector is: the key label, its scopes, and the workspaces it may touch. Call once per conversation before writing. ' +
      'A key with no workspace list acts as its person: it sees what that person sees (an admin every workspace, a member the workspaces they are in), never more. ' +
      LOOPS_MODEL,
    inputSchema: { type: 'object', properties: {} },
    run: async (_a, rest) => {
      const me = await rest('GET', '/api/auth/me')
      const memberOf = (Array.isArray(me.workspaces) ? me.workspaces : []).map((w: Record<string, unknown>) => w.workspace ?? w.slug).filter(Boolean)
      const key = me.api_key ?? null
      return compact({
        user: me.username,
        role: me.role,
        key_kind: key?.kind ?? 'session',
        key_label: key?.label,
        scopes: key?.scopes,
        workspaces: key?.workspaces ?? memberOf,
        can_write_via_mcp: key?.kind !== 'legacy',
      })
    },
  },
  {
    name: 'get_attention',
    access: 'read',
    scope: 'board:read',
    description: 'START HERE each turn. Compact brief of cards that need a human decision: secrets a worker is blocked on (kind needs_secret, with secret_requests[].request_id — ask Operator in your own masked secret card, then fulfill_secret_request; or he fills it in the card UI), failed AI reviews, blockers, cards awaiting review, workers that look stuck. Each item has id, kind, a one-line why and age_min.',
    inputSchema: {
      type: 'object',
      properties: {
        workspace: WS_FILTER,
        stale_min: { type: 'integer', minimum: 1, maximum: 10080, description: 'Minutes idle before a working card counts as stuck. Default 30' },
        limit: { type: 'integer', minimum: 1, maximum: 50, description: 'Default 15' },
      },
    },
    run: async (a, rest) => {
      const workspace = strArg(a, 'workspace')
      const r = await rest('GET', `/api/agent/attention${qs({
        workspace,
        stale_min: Number.isInteger(Number(a.stale_min)) && Number(a.stale_min) > 0 ? Number(a.stale_min) : undefined,
        limit: a.limit === undefined ? undefined : limitArg(a, 15, 50),
      })}`)
      // obj 902218: loops that need the person, are stuck or wait for review (left out while loops are off).
      const loops = await attentionLoops(rest, workspace)
      return loops && r && typeof r === 'object' && !Array.isArray(r) ? { ...r, loops } : r
    },
  },
  {
    name: 'get_seat_pool',
    access: 'read',
    scope: 'board:read',
    description: 'Subscription seat pool state (read-only, no secrets): per engine (claude, codex, grok) how many seats exist, how many can take work now, how many are cooling down or parked, and next_reset_at — when the earliest cooling seat frees up. Plus each seat\'s label, health and cooldown_until. Use it to explain why a card is queued.',
    inputSchema: { type: 'object', properties: {} },
    run: async (_a, rest) => rest('GET', '/api/agent/seats'),
  },
  {
    name: 'get_changes',
    access: 'read',
    scope: 'board:read',
    description: 'What changed since your last poll: created, status moves, entered_review, AI verdicts, session ends, PR opened/merged/closed, deletes. Pass since = the next_cursor from your previous call (store it); omit it only on the very first poll (last 24h). Loop while has_more is true.',
    inputSchema: {
      type: 'object',
      properties: {
        since: { type: 'string', description: 'next_cursor from the previous get_changes call' },
        workspace: WS_FILTER,
        limit: { type: 'integer', minimum: 1, maximum: 500, description: 'Default 100' },
      },
    },
    run: async (a, rest) => {
      const since = a.since === undefined || a.since === null || a.since === '' ? undefined : String(a.since)
      return rest('GET', `/api/agent/changes${qs({ since, workspace: strArg(a, 'workspace'), limit: a.limit === undefined ? undefined : limitArg(a, 100, 500) })}`)
    },
  },
  {
    name: 'board_briefing',
    access: 'read',
    scope: 'board:read',
    description: 'Wider snapshot of the board you can see (prefer get_attention + get_changes for routine polling): cards working, blocked, and in review (needs the human), the open task list, and loops that need the person, are stuck or wait for review.',
    inputSchema: { type: 'object', properties: {} },
    run: async (_a, rest) => {
      const b = await rest('GET', '/api/briefing/briefing')
      const rows = (xs: Record<string, unknown>[] = []) => xs.map(r => compact(pick(r, ['id', 'title', 'workspace', 'updated_at']), 200))
      const loops = await attentionLoops(rest)
      return {
        asOf: b.asOf,
        working: rows(b.board?.inProgress),
        blocked: rows(b.board?.blocked),
        needs_review: rows(b.board?.needsReview),
        open_loops: clipMcp(b.openLoops, 3000),
        ...(loops ? { loops } : {}),
      }
    },
  },
  {
    name: 'list_objectives',
    access: 'read',
    scope: 'board:read',
    description: 'List cards (slim rows, newest first). Default is the live pipeline only (excludes done and cancelled); pass status to read one column. Use get_objective for the full card.',
    inputSchema: {
      type: 'object',
      properties: {
        workspace: WS_FILTER,
        status: { type: 'string', enum: STATUSES },
        limit: { type: 'integer', minimum: 1, maximum: 200, description: 'Default 25' },
        offset: { type: 'integer', minimum: 0 },
      },
    },
    run: async (a, rest) => {
      const offset = Number.isInteger(Number(a.offset)) && Number(a.offset) > 0 ? Number(a.offset) : undefined
      const rows = await rest('GET', `/api/objectives${qs({ workspace: strArg(a, 'workspace'), status: strArg(a, 'status'), limit: limitArg(a, 25, 200), offset })}`)
      const list = Array.isArray(rows) ? rows : []
      return { count: list.length, objectives: list.map(slimCard) }
    },
  },
  {
    name: 'search_objectives',
    access: 'read',
    scope: 'board:read',
    description: 'Keyword search over every card INCLUDING done/cancelled. Use it before create_objective to avoid duplicating existing or finished work.',
    inputSchema: SEARCH_CARDS_SCHEMA,
    run: searchCards,
  },
  {
    name: 'get_objective',
    access: 'read',
    scope: 'board:read',
    description: 'Full card: description, completion goal, plan, last session summary, AI review findings, PR link (pr_url), card url. Long prose is clipped. Read this before update_status or send_message. Stuck in review with a stale verdict (the PR moved since its AI review): request_ai_review.',
    inputSchema: { type: 'object', required: ['id'], properties: { id: ID_SCHEMA } },
    run: getCard,
  },
  {
    name: 'get_progress',
    access: 'read',
    scope: 'board:read',
    description: '"How is it going?" for a running card, cheaper than get_output: the worker\'s latest step/label/note, a transcript-derived fallback (last tool, last message, elapsed), a children roll-up for fan-outs, `tree` (one status for the card and everything below it: check `tree.settled` before calling a parent finished), and who/what last (re)started it.',
    inputSchema: {
      type: 'object',
      required: ['id'],
      properties: { id: ID_SCHEMA, limit: { type: 'integer', minimum: 1, maximum: 100, description: 'Progress events to include. Default 5' } },
    },
    run: async (a, rest) => {
      const id = idArg(a)
      const p = await rest('GET', `/api/objectives/${id}/progress${qs({ limit: limitArg(a, 5, 100) })}`)
      return compact({
        id,
        url: cardUrl(id),
        status: p.status,
        progress_source: p.progress_source,
        latest: p.latest ? compact(p.latest, 800) : null,
        events: (p.events ?? []).map((e: Record<string, unknown>) => compact(pick(e, ['step', 'total_steps', 'label', 'note', 'created_at']), 300)),
        transcript: p.transcript ? compact(p.transcript, 800) : null,
        children: p.children,
        // obj 901519: the whole tree below the card in one status (settled / failed / needs_you).
        tree: p.tree ?? null,
        session_starts: (p.session_starts ?? []).slice(0, 3),
        // obj 900625: who/what last started it ('queue_autostart' = the queue auto-starter).
        last_start_reason: p.last_start_reason ?? null,
        last_start_at: p.last_start_at ?? null,
        // obj 902605: why the last run stopped early (oom / time_limit / budget / usage_limit / crash / startup_failure / no_output).
        end_reason: p.end_reason ?? null,
        queue_autostart: p.queue_autostart ?? null,
        // obj 719065: what the card is blocked on — relay with fulfill_secret_request.
        secret_requests: p.secret_requests ?? [],
      }, 1500)
    },
  },
  {
    name: 'get_output',
    access: 'read',
    scope: 'board:read',
    description: 'Read a card thread. view=recent (default) returns the last `limit` messages with tool payloads stripped; view=timeline returns the collapsed summary/question/divider segments — the cheapest way to see what a worker concluded. session_id reads ONE earlier run (list them with view=sessions: each run with its end reason).',
    inputSchema: {
      type: 'object',
      required: ['id'],
      properties: {
        id: ID_SCHEMA,
        view: { type: 'string', enum: ['recent', 'timeline', 'sessions'] },
        session_id: { type: 'string', description: 'One run of the card (from view=sessions). Default: every run, concatenated.' },
        limit: { type: 'integer', minimum: 1, maximum: 100, description: 'Default 20' },
      },
    },
    run: async (a, rest) => {
      const id = idArg(a)
      const limit = limitArg(a, 20, 100)
      if (a.view === 'sessions') {
        const r = await rest('GET', `/api/objectives/${id}/sessions`)
        return { sessions: (r.sessions ?? []).slice(-limit) }
      }
      const sid = strArg(a, 'session_id')
      const sidQs = sid ? `&session_id=${encodeURIComponent(sid)}` : ''
      if (a.view === 'timeline') {
        const t = await rest('GET', `/api/objectives/${id}/output?view=timeline${sidQs}`)
        const segs: Record<string, unknown>[] = (t.segments ?? []).filter((s: Record<string, unknown>) => s.type !== 'actions')
        return { status: t.status, total: t.total, segments: segs.slice(-limit).map(s => compact(s, 1500)) }
      }
      const o = await rest('GET', `/api/objectives/${id}/output?limit=${limit}${sidQs}`)
      const messages = (o.messages ?? []).map((m: Record<string, unknown>) =>
        compact({ type: m.type, tool: m.toolName, text: m.text, timestamp: m.timestamp }, 1500))
      return { status: o.status, total: o.total, truncated: !!o.truncated, messages }
    },
  },
  {
    name: 'get_artifacts',
    access: 'read',
    scope: 'board:read',
    description: 'A card\'s deliverables written so far (ARTIFACT.md, live/ partial outputs). Omit path to list them; pass path (relative, from the list) to read one. Text is secret-redacted; tail_bytes reads the end of a growing log.',
    inputSchema: {
      type: 'object',
      required: ['id'],
      properties: {
        id: ID_SCHEMA,
        path: { type: 'string', description: 'Relative path from the listing, e.g. ARTIFACT.md' },
        tail_bytes: { type: 'integer', minimum: 1 },
      },
    },
    run: async (a, rest) => {
      const id = idArg(a)
      const rel = strArg(a, 'path')
      if (!rel) {
        const l = await rest('GET', `/api/objectives/${id}/artifacts`)
        return { id, status: l.status, entries: l.entries, truncated: l.truncated }
      }
      const tail = Number.isInteger(Number(a.tail_bytes)) && Number(a.tail_bytes) > 0 ? Number(a.tail_bytes) : undefined
      const f = await rest('GET', `/api/objectives/${id}/artifacts/file${qs({ path: rel, tail_bytes: tail })}`)
      return { ...compact(f, MAX_TEXT_CHARS) }
    },
  },
  {
    name: 'list_workspaces',
    access: 'read',
    scope: 'board:read',
    description: 'Org workspaces you can see (slug + name). Use the slug for workspace arguments.',
    inputSchema: { type: 'object', properties: {} },
    run: async (_a, rest) => {
      const ws = await rest('GET', '/api/workspaces')
      return { workspaces: (Array.isArray(ws) ? ws : []).map((w: Record<string, unknown>) => pick(w, ['slug', 'name'])) }
    },
  },
  {
    name: 'list_agents',
    access: 'read',
    scope: 'board:read',
    description: 'Agent roster (slug, label, kind, assignable). Use an assignable slug as agent_context in create_objective.',
    inputSchema: { type: 'object', properties: {} },
    run: async (_a, rest) => {
      const ags = await rest('GET', '/api/agents')
      return { agents: (Array.isArray(ags) ? ags : []).map((g: Record<string, unknown>) => pick(g, ['slug', 'label', 'kind', 'assignable'])) }
    },
  },

  // ── built-in chat agents (obj 719987): the same agents the in-app chat uses ──
  {
    name: 'list_chat_agents',
    access: 'read',
    scope: 'vault:read',
    description: 'The chat agents on this install (personal assistant, librarian, …): slug, name, description, knowledge folders and tools. Load one with get_chat_agent to act as it here.',
    inputSchema: { type: 'object', properties: {} },
    run: async (_a, rest) => {
      const r = await rest('GET', '/api/agent-chat/agents')
      return {
        agents: (Array.isArray(r.agents) ? r.agents : []).map((g: Record<string, unknown>) =>
          pick(g, ['slug', 'name', 'description', 'knowledge_folders', 'tools', 'version', 'author'])),
      }
    },
  },
  {
    name: 'get_chat_agent',
    access: 'read',
    scope: 'vault:read',
    description: 'One chat agent\'s full definition, including its instructions. To work as this agent: follow its instructions, keep to its knowledge folders (search / read_file / write_doc under them), and hand bigger jobs to the board with create_objective. Email and calendar stay draft-only.',
    inputSchema: { type: 'object', required: ['slug'], properties: { slug: { type: 'string' } } },
    run: async (a, rest) => {
      const r = await rest('GET', `/api/agent-chat/agents/${encodeURIComponent(strArg(a, 'slug', true)!)}`)
      return r.agent
    },
  },
]
