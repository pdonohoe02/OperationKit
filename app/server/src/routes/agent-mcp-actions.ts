/**
 * Board mutation and secret-broker MCP tools (objectives lifecycle, messages,
 * secret requests, and use-without-reveal secrets broker).
 */
import { AI_REVIEW_ITERATION_CAP } from '../services/poller-decisions.js'
import {
  ID_SCHEMA,
  MAX_TEXT_CHARS,
  OWNER_BOT_SCHEMA,
  SECRETS_BROKER_ROUTES,
  STATUSES,
  ToolError,
  WS_FILTER,
  cardUrl,
  clipMcp,
  compact,
  idArg,
  patchStatus,
  pick,
  qs,
  receipt,
  strArg,
  type McpTool,
} from './agent-mcp-helpers.js'

export const BOARD_ACTION_TOOLS: McpTool[] = [
  // ── board: write ──
  {
    name: 'create_objective',
    access: 'write',
    scope: 'board:write',
    description: 'Create a card in an explicit workspace. type=project lands in planning; bug/task land in queue. start=true also launches the session for a queued task/bug in the same call (needs board:start; the result says started or why not — a session_cap means the card EXISTS in queue: start it later, never re-create). ALWAYS pass idempotency_key (a fresh UUID per intended card, reused verbatim on retry) so a retry returns the original card. Read first: search_objectives so you do not duplicate work. owner_bot: set to your own exact Grok bot name so needs_agent wakes reach you via the General; null/omitted = unowned (CoS handles it). model omitted = the board default, the same model a card made in the app gets.',
    inputSchema: {
      type: 'object',
      required: ['title', 'workspace'],
      properties: {
        title: { type: 'string' },
        workspace: { type: 'string', description: 'REQUIRED workspace slug (see list_workspaces). There is no default.' },
        description: { type: 'string', description: 'The brief the coding agent will work from' },
project: { type: 'string', description: 'The card\'s project: a board project name or a registered repo name (or owner/repo) in THIS workspace (list_workspaces / list_projects show them). It is resolved to project_id and the repo the session runs in; a name that matches neither is refused (400) with the registered list, so the card is never filed unable to start. Omit for a card with no repo.' },
        project_id: { type: 'integer', description: 'Board project id in this workspace (the same id cards made in the app carry). Wins over project text. Must belong to the card\'s workspace.' },
        type: { type: 'string', enum: ['project', 'bug', 'task'] },
        agent_context: { type: 'string', description: 'Agent slug (see list_agents)' },
        parent_id: { type: 'integer' },
        completion_goal: { type: 'string', description: 'What "done" means, checkable' },
        create_pr: { type: 'boolean' },
        model: { type: 'string' },
        effort: { type: 'string', enum: ['normal', 'high', 'ultracode'] },
        start: { type: 'boolean', description: 'Create AND start the session (queued task/bug only)' },
        idempotency_key: { type: 'string', description: 'Sent as the Idempotency-Key header: same key + same arguments within 24h returns the original card instead of a new one' },
        owner_bot: OWNER_BOT_SCHEMA,
        queue_hold: { type: ['string', 'null'], description: 'Hold reason: the queue auto-starter never starts a held card (explicit start still works). null or "" clears.' },
        blocked_by: { type: ['integer', 'null'], description: 'Card id (same workspace) this card waits on: queue auto-start skips it until that card is done. null clears.' },
      },
    },
    run: async (a, rest) => {
      strArg(a, 'title', true)
      const workspace = strArg(a, 'workspace', true)!
      // Validate against what this caller can see, so a typo is a clear error
      // instead of a card filed under a workspace nobody watches.
      // A key without board:read cannot list them — then the REST create's own
      // membership + allowlist check is the only gate, which is still correct.
      const visible = await rest('GET', '/api/workspaces').catch(() => null)
      const slugs = (Array.isArray(visible) ? visible : []).map((w: Record<string, unknown>) => String(w.slug))
      if (visible && !slugs.includes(workspace)) {
        throw new ToolError(400, `Unknown or inaccessible workspace '${workspace}'. Use one of: ${slugs.join(', ') || '(none)'}`)
      }
      const idem = strArg(a, 'idempotency_key')
      const body = pick(a, ['title', 'description', 'workspace', 'project', 'project_id', 'type', 'agent_context', 'parent_id', 'completion_goal', 'create_pr', 'model', 'effort', 'start', 'owner_bot', 'queue_hold', 'blocked_by'])
      let row: Record<string, unknown>
      try {
        row = await rest('POST', '/api/objectives', body, idem ? { 'Idempotency-Key': idem } : undefined)
      } catch (err) {
        // 409 on create+start = the card WAS created, the session could not start.
        if (err instanceof ToolError && err.status === 409 && err.body?.objective?.id) {
          const card = err.body.objective
          const autoStart = err.body.start?.auto_start?.workspace_enabled === true
          const later = autoStart
            ? 'It is flagged to auto-start when a session slot frees — do not create or start it again.'
            : 'Start it later with start_objective — do not create it again.'
          return receipt(`Created #${card.id} "${card.title}" in ${card.workspace} but did NOT start it (${err.body.start?.reason ?? 'conflict'}): it is waiting in ${card.status}. ${later}`, card, { start: err.body.start })
        }
        throw err
      }
      const start = row.start as { started?: boolean; reason?: string } | undefined
      const how = start ? (start.started ? 'and started it' : `but did not start it (${start.reason})`) : `in ${row.status}`
      return receipt(`Created #${row.id} "${row.title}" in ${row.workspace} ${how}.`, row, {
        ...pick(row, ['type', 'project', 'project_id', 'model', 'agent_context', 'parent_id', 'origin', 'agent_key_label', 'owner_bot']),
        ...(start ? { start } : {}),
      })
    },
  },
  {
    name: 'update_objective',
    access: 'write',
    scope: 'board:write',
    description: 'Edit a card\'s fields (title, description, completion goal, agent, project, project_id, model, effort, owner_bot, create_pr, queue_hold, blocked_by). Only the fields you pass change. create_pr: true = the session opens its own pull request; it can only change before a session has started the card (409 create_pr_locked after). owner_bot: set to your own exact Grok bot name to claim the card; null clears it (unowned: the General handles its needs). Does not start, stop or move it — use update_status / start_objective for that.',
    inputSchema: {
      type: 'object',
      required: ['id'],
      properties: {
        id: ID_SCHEMA,
        title: { type: 'string' },
        description: { type: 'string' },
        completion_goal: { type: 'string' },
        agent_context: { type: 'string' },
        project: { type: 'string', description: 'The card\'s project: a board project name or a registered repo name (or owner/repo) in THIS workspace (list_workspaces / list_projects show them). It is resolved to project_id and the repo the session runs in; a name that matches neither is refused (400) with the registered list, so the card is never filed unable to start. ' },
        project_id: { type: 'integer', description: 'Board project id in this workspace (the same id cards made in the app carry). Wins over project text. Must belong to the card\'s workspace.' },
        model: { type: 'string' },
        effort: { type: 'string', enum: ['normal', 'high', 'ultracode'] },
        owner_bot: OWNER_BOT_SCHEMA,
        create_pr: { type: 'boolean', description: 'true = the coding session opens its own pull request. Only before a session has started the card (409 create_pr_locked after).' },
        queue_hold: { type: ['string', 'null'], description: 'Hold reason: the queue auto-starter never starts a held card (explicit start still works). null or "" clears.' },
        blocked_by: { type: ['integer', 'null'], description: 'Card id (same workspace) this card waits on: queue auto-start skips it until that card is done. null clears.' },
      },
    },
    run: async (a, rest) => {
      const id = idArg(a)
      const fields = pick(a, ['title', 'description', 'completion_goal', 'agent_context', 'project', 'project_id', 'model', 'effort', 'owner_bot', 'create_pr', 'queue_hold', 'blocked_by'])
      if (Object.keys(fields).length === 0) throw new ToolError(400, 'pass at least one field to change')
      const row = await rest('PUT', `/api/objectives/${id}`, fields)
      // obj 900309: owner_bot is echoed on EVERY update, not only when it was the
      // field being changed. A bot that just edited a card gets the authoritative
      // current owner back in the same round trip — explicit null means unowned —
      // so it never has to infer ownership from its own key or from card prose.
      return receipt(`Updated #${id} (${Object.keys(fields).join(', ')}).`, row, { owner_bot: row.owner_bot ?? null })
    },
  },
  {
    name: 'update_status',
    access: 'write',
    scope: 'board:write',
    description: 'Move a card. queue / planning park it; cancelled retires it (use for duplicates); working starts it (prefer start_objective); a done/cancelled card reopens by moving to queue. done is a HUMAN SIGNATURE (Operator\'s): only set done when Operator explicitly told you to sign off — never because the agent says it finished (a key without board:done gets missing_scope). Illegal transitions return an error; a 409 is the session cap, a branch lease, or the completion gate. ' +
      'A card with a pull request and no passing AI review is not set done without override_reason (409, code no_passing_review); with a reason it closes and the reason goes on the card audit trail (closed_over_review.reason).' +
      ' Stuck in review with a stale verdict (the PR moved since its AI review): request_ai_review.',
    inputSchema: {
      type: 'object',
      required: ['id', 'status'],
      properties: {
        id: ID_SCHEMA,
        status: { type: 'string', enum: STATUSES },
        // obj 901230: the same field PATCH /api/objectives/:id/status reads (obj 900952).
        override_reason: {
          type: 'string',
          maxLength: 1000,
          description: 'Only for status done on a card that has a pull request and no passing AI review: why it is being closed anyway. Non-empty text (up to 1,000 characters), kept with your key label on the card audit trail. Ignored on every other move. Never put a secret in it.',
        },
      },
    },
    run: async (a, rest) => {
      const id = idArg(a)
      const status = strArg(a, 'status', true)!
      const overrideReason = strArg(a, 'override_reason')
      const { row, retried } = await patchStatus(rest, id, status, overrideReason !== undefined ? { override_reason: overrideReason } : {})
      const closed = row.closed_over_review as { reason?: string | null } | null | undefined
      return receipt(
        `Moved #${id} to ${row.status}.${closed?.reason ? ' Closed without a passing review; the reason is on the audit trail.' : ''}`,
        row,
        { ...(retried ? { retried: true } : {}), ...(closed?.reason ? { closed_over_review: closed } : {}) },
      )
    },
  },
  {
    name: 'start_objective',
    access: 'write',
    scope: 'board:start',
    description: 'Start (or restart) the coding session on a card in queue, planning, ai_review or review — the same as update_status(working), but retried once automatically on a transient server error and never double-started. A done/cancelled card must be reopened first (update_status queue) and only if Operator asked. 409 = session cap full: a queued card is then flagged to auto-start when a slot frees if its workspace has queue auto-start on (auto_start.workspace_enabled), otherwise try later.',
    inputSchema: { type: 'object', required: ['id'], properties: { id: ID_SCHEMA } },
    run: async (a, rest) => {
      const id = idArg(a)
      const { row, retried } = await patchStatus(rest, id, 'working')
      return receipt(`Started #${id}; it is ${row.status}.`, row, retried ? { retried: true } : {})
    },
  },
  // obj 902256: ask for a fresh AI review without Full access or the internal route.
  {
    name: 'request_ai_review',
    access: 'write',
    scope: 'board:start',
    description: 'Ask for a fresh AI review of a card that sits in review with a pull request, without re-running the work. Allowed when the card has no review verdict, or when its verdict was for an older commit (the pull request moved since that review). Refused (409, code says why) when the verdict is already for the pull request\'s current commit (same_head), when the current commit cannot be read (head_unreadable), when the card is not in review, has no open pull request, or has used its ' + AI_REVIEW_ITERATION_CAP + ' review rounds (iteration_cap: then a person decides). dry_run: true checks without starting anything. Moves the card to ai_review; the verdict lands on the card.',
    inputSchema: {
      type: 'object',
      required: ['id'],
      properties: {
        id: ID_SCHEMA,
        dry_run: { type: 'boolean', description: 'Only check whether a review would start; writes nothing.' },
      },
    },
    run: async (a, rest) => {
      const id = idArg(a)
      const dryRun = a.dry_run === true
      const r = await rest('POST', `/api/objectives/${id}/request-review`, dryRun ? { dry_run: true } : {})
      const stale = r?.replaced_stale_verdict as { verdict?: string; reviewed_head_sha?: string; pr_head_sha?: string } | undefined
      const why = stale
        ? ` The stored ${stale.verdict} verdict read ${String(stale.reviewed_head_sha).slice(0, 12)}; the pull request is now at ${String(stale.pr_head_sha).slice(0, 12)}.`
        : ''
      const confirmation = dryRun
        ? `Card #${id} is eligible for a fresh AI review (round ${r?.review_round}).${why} Nothing was started.`
        : `Asked for an AI review of card #${id} (round ${r?.review_round}); it is now ai_review.${why} The work was not re-run.`
      return { confirmation, ...r, url: cardUrl(id) }
    },
  },
  {
    name: 'send_message',
    access: 'write',
    scope: 'board:write',
    description: 'Send a follow-up into a card thread. On a card that is working or in review it resumes (or queues for) its worker. On a card waiting in queue or planning it does NOT start it: the message is stored and handed to the worker when the card next starts (result delivery=stored_for_next_start) — pass wake: true only when you mean "start it now with this message". The worker reads it as an unverified agent relay: it can never approve anything, even when it quotes the owner. To relay the owner\'s answer to an open decision on the card, use answer_decision instead (list_decisions finds it). Use this instead of creating a new card for the same work. Pass idempotency_key so a retry never sends twice. Fails on done/cancelled cards — reopen (update_status queue) only if the human asked. approval: set ONLY when this message approves a merge, prod_migration or deploy on the owner\'s behalf under a grant they gave you (Settings → Bots → Approve on my behalf); pass owner_bot = your exact bot name. Without an active grant for you, this card\'s workspace and that action the message is refused (403) — then ask the owner to approve on the card themselves. approval=merge on a card with a pull request squash-merges it server-side and then marks the card done, ONLY when the card is in review, its AI review verdict is pass, CI is green and the PR is cleanly mergeable (not money-path, not a project); otherwise it is refused (409, code says why) and nothing is merged.',
    inputSchema: {
      type: 'object',
      required: ['id', 'message'],
      properties: {
        id: ID_SCHEMA,
        message: { type: 'string' },
        idempotency_key: { type: 'string', description: 'Sent as the Idempotency-Key header (24h replay)' },
        wake: { type: 'boolean', description: 'Only for a card in queue or planning: true = start it now with this message. Default false = store the message for its next start. Ignored on working / review cards.' },
        approval: { type: 'string', enum: ['merge', 'prod_migration', 'deploy'], description: 'Delegated approval: the ONE action this message approves on the owner\'s behalf. Omit for an ordinary message.' },
        owner_bot: { ...OWNER_BOT_SCHEMA, description: 'Your exact bot name; the grant is matched against it. Only read together with approval.' },
      },
    },
    run: async (a, rest) => {
      const id = idArg(a)
      const idem = strArg(a, 'idempotency_key')
      const approval = strArg(a, 'approval')
      const ownerBot = strArg(a, 'owner_bot')
      const body: Record<string, unknown> = { message: strArg(a, 'message', true) }
      if (a.wake === true) body.wake = true
      if (approval) {
        body.approval = approval
        if (ownerBot) body.owner_bot = ownerBot
      }
      const row = await rest('POST', `/api/objectives/${id}/message`, body, idem ? { 'Idempotency-Key': idem } : undefined)
      const how = row?.delivery === 'stored_for_next_start'
        ? `Stored on #${id} for its next start; it was NOT started (it is ${row.status}). Use wake: true or start_objective to start it now.`
        : `Sent to #${id}; it is ${row?.status ?? 'updated'}.`
      return receipt(how, row && typeof row === 'object' && row.id ? row : { ...row, id }, row?.delivery ? { delivery: row.delivery, woken: row.woken === true } : {})
    },
  },
  // ── secret requests (obj 719065) — write-only relay; no tool ever returns a value ──
  {
    name: 'list_secret_requests',
    access: 'read',
    scope: 'board:read',
    description: 'Open secret requests on cards you can see: request_id, card id, NAME, reason, suggested scope. A card waiting here is blocked until the secret arrives. Names only — values are never readable through this connector.',
    inputSchema: { type: 'object', properties: { workspace: WS_FILTER } },
    run: async (a, rest) => rest('GET', `/api/agent/secret-requests${qs({ workspace: strArg(a, 'workspace') })}`),
  },
  {
    name: 'fulfill_secret_request',
    access: 'write',
    scope: 'board:secrets_request',
    description: 'Relay one secret request. Returns a ONE-TIME, write-only upload (≈15 min, single use, only for that NAME). Ask Operator for the value in your own masked secret-request card, keep it in a host env var named NAME, then have your HOST run the returned `curl` (it reads $NAME, so the value never enters any model context or log). NEVER put the value in a tool argument or a chat message. The card resumes on its own once it lands. Alternative: send Operator owner_link — the card shows the same popup.',
    inputSchema: {
      type: 'object',
      required: ['request_id'],
      properties: {
        request_id: { type: 'string', description: 'From list_secret_requests / get_attention, e.g. sr-123-APIFY_API_TOKEN' },
        scope: { type: 'string', enum: ['workspace', 'global', 'workspace_user'], description: 'Where to store it. Default: the scope the card suggested. workspace = the card\'s organization; global = the whole install; workspace_user = this organization, your key owner only' },
      },
    },
    run: async (a, rest) => {
      const requestId = strArg(a, 'request_id', true)!
      const m = /^sr-(\d+)-[A-Z][A-Z0-9_]{1,63}$/.exec(requestId)
      if (!m) throw new ToolError(400, 'request_id must look like sr-<card id>-<NAME> (see list_secret_requests)')
      const scope = strArg(a, 'scope')
      return rest('POST', `/api/objectives/${m[1]}/secret-requests/${encodeURIComponent(requestId)}/upload-token`, scope ? { scope } : {})
    },
  },
  // ── use-without-reveal (obj 900749) — a bot names a secret, the server injects it ──
  // Both wrap /api/secrets-broker (scope secrets:use). No tool, argument or
  // result here ever carries a value: the bot writes {{secret:NAME}}, the broker
  // substitutes it on the outbound request only, and redacts the reply.
  {
    name: 'list_usable_secrets',
    access: 'read',
    scope: 'secrets:use',
    description: 'Names of the secrets this key may USE (never read), each with the destination hosts it may be sent to. usable=false means no host is allowed yet — ask Operator to turn on bot access for it in Settings → Secrets → Shared (the Bot access column on that secret row). Values are never returned by any tool.',
    inputSchema: { type: 'object', properties: { workspace: WS_FILTER } },
    run: async (a, rest) => {
      const r = await rest('GET', `${SECRETS_BROKER_ROUTES.list}${qs({ workspace: strArg(a, 'workspace') })}`)
      const items = Array.isArray(r?.secrets) ? r.secrets as Record<string, unknown>[] : []
      return {
        secrets: items.map(x => compact(pick(x, ['name', 'description', 'scope', 'workspace', 'allowed_hosts', 'allowed_methods', 'usable']), 300)),
        how_to_use: 'call_with_secret with {{secret:NAME}} in a header, the url or the body — e.g. headers: {"Authorization": "Bearer {{secret:NAME}}"}.',
      }
    },
  },
  {
    name: 'call_with_secret',
    access: 'write',
    scope: 'secrets:use',
    description: 'Make ONE HTTPS request that uses a named secret without ever seeing it. Put {{secret:NAME}} where the credential goes (a header value, the url path/query, or a body string); the server injects the value only on the outbound request, only to a host that secret allows, and returns the reply with every injected value redacted. Never ask anyone for a value and never paste one here — names only. Max 5 secrets per call; https only; binary replies are omitted.',
    inputSchema: {
      type: 'object',
      required: ['url'],
      properties: {
        method: { type: 'string', enum: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD'], description: 'Default GET' },
        url: { type: 'string', description: 'Absolute https:// URL. Placeholders are not allowed in the host.' },
        headers: { type: 'object', additionalProperties: { type: 'string' }, description: 'e.g. {"Authorization": "Bearer {{secret:STRIPE_KEY}}"}' },
        body: { description: 'JSON value or string. Placeholders allowed inside strings.' },
        workspace: { type: 'string', description: 'Pin to one workspace when the same NAME exists in several' },
      },
    },
    run: async (a, rest) => {
      const body: Record<string, unknown> = { url: strArg(a, 'url', true) }
      const method = strArg(a, 'method')
      if (method) body.method = method
      if (a.headers !== undefined) body.headers = a.headers
      if (a.body !== undefined) body.body = a.body
      const ws = strArg(a, 'workspace')
      if (ws) body.workspace = ws
      const r = await rest('POST', SECRETS_BROKER_ROUTES.http, body)
      // The broker already redacted; clip so one reply stays within a sane token budget.
      return { ...r, body: clipMcp(r?.body, MAX_TEXT_CHARS) }
    },
  },
  {
    name: 'stop_objective',
    access: 'write',
    scope: 'board:write',
    description: 'Kill the live session on a card and park it in review. requeue: true parks it back in queue instead, so it waits to be started again (the way to stop AND re-queue a card; update_status cannot move a working or review card to queue). Works on any card that is not done or cancelled; needs only board:write. Use only when the human asks or the worker is clearly stuck/looping.',
    inputSchema: {
      type: 'object',
      required: ['id'],
      properties: {
        id: ID_SCHEMA,
        requeue: { type: 'boolean', description: 'true = park the card in queue (not review) after stopping it.' },
      },
    },
    run: async (a, rest) => {
      const id = idArg(a)
      const requeue = a.requeue === true
      const row = await rest('POST', `/api/objectives/${id}/stop`, requeue ? { requeue: true } : undefined)
      const status = typeof row?.status === 'string' ? row.status : (requeue ? 'queue' : 'review')
      return receipt(`Stopped #${id}; parked in ${status}.`, { id, status })
    },
  },
]
