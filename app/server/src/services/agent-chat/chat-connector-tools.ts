/**
 * Async connector and outbound chat tools: mail/calendar drafts (obj 901331),
 * bot-to-bot messaging (obj 900859), secrets broker (obj 900749) and public web
 * search/fetch (obj 900671).
 */
import { getDb } from '../../db/index.js'
import { createDraft, type EmailDraft, type EventDraft } from './connectors.js'
import { callerForChat, executeHttp, listForCaller, recordBrokerUse } from '../secrets-broker.js'
import { botHasSecretsAccessInWorkspace, botSecretGrants } from './bot-secret-access.js'
import { rateLimit } from '../file-access.js'
import { userHasWorkspace } from '../../middleware/workspace.js'
import { webFetch, webSearch, WebToolError } from './web-tools.js'
import { botWorkspacesFor } from './bot-workspaces.js'
import { activeHelpers } from '../loops/core.js'
import { fullAccessActive, fullAccessAnywhere, refuseExclusion } from './bot-full-access.js'
import { exclusionGate, type OutboundCall } from './full-access-exclusions.js'
import { loopForChatTool } from './loop-tools.js'
import {
  BotMessageRefused,
  conversationInScope,
  conversationMessages,
  listConversations,
  sendBotMessage,
  type BotRef,
} from './bot-messaging.js'
import { owningTool } from './tool-specs.js'
import {
  MAX_READ_CHARS,
  ToolUseError,
  agentHasTool,
  effectiveTools,
  noWorkspaceMessage,
  reqStr,
  type ToolContext,
  type ToolOutcome,
} from './tool-types.js'

/** The mail + calendar tools (obj 901331): async, because a real mailbox is a network call. */
export const MAIL_CALENDAR_FNS: ReadonlySet<string> = new Set([
  'email_list_inbox', 'email_read', 'email_create_draft', 'calendar_list_events', 'calendar_draft_event',
])

export const BOT_MESSAGE_FNS: ReadonlySet<string> = new Set([
  'message_bot', 'list_bot_conversations', 'read_bot_conversation',
])

export const SECRET_FNS: ReadonlySet<string> = new Set(['secrets_list', 'secret_http'])

export const WEB_FNS: ReadonlySet<string> = new Set(['web_search', 'web_fetch'])

/**
 * Read the inbox / calendar and save DRAFTS. There is no send and no insert
 * here, by design: `ctx.connectors` has no such method. Delivery happens only
 * on the person's own click (routes/agent-chat.ts, the drafts send route).
 */
export async function runMailCalendarTool(ctx: ToolContext, fnName: string, args: Record<string, unknown>): Promise<ToolOutcome> {
  const tool = owningTool(fnName)
  if (!tool || !effectiveTools(ctx.agent).includes(tool)) throw new ToolUseError(`Tool "${fnName}" is not allowed for this agent.`)
  const now = ctx.now ?? (() => new Date())
  switch (fnName) {
    case 'email_list_inbox': {
      const mail = ctx.connectors.mail
      if (!mail) throw new ToolUseError('No email account is connected for this bot. Connect Google at Settings → Account → Google Workspace, and check its "Who can use it" list includes this bot.')
      const limit = Math.min(50, Math.max(1, Number(args.limit) || 10))
      const msgs = await mail.listInbox(limit, args.unread_only === true)
      return { result: { source: mail.label, messages: msgs }, summary: `Checked inbox (${msgs.length} emails)` }
    }
    case 'email_read': {
      const mail = ctx.connectors.mail
      if (!mail) throw new ToolUseError('No email account is connected for this bot. Connect Google at Settings → Account → Google Workspace, and check its "Who can use it" list includes this bot.')
      const m = await mail.read(reqStr(args, 'id', true))
      if (!m) throw new ToolUseError(`No email with id "${args.id}".`)
      return { result: m, summary: `Read email "${m.subject}"` }
    }
    case 'email_create_draft': {
      const mail = ctx.connectors.mail
      if (!mail) throw new ToolUseError('No email account is connected for this bot. Connect Google at Settings → Account → Google Workspace, and check its "Who can use it" list includes this bot.')
      const draft: EmailDraft = { to: reqStr(args, 'to', true), subject: reqStr(args, 'subject', true), body: reqStr(args, 'body', true), in_reply_to: reqStr(args, 'in_reply_to') || null }
      if (mail.saveDraft) draft.remote_id = (await mail.saveDraft(draft)).remote_id
      const row = createDraft(ctx.userId, ctx.agent.slug, 'email', mail.id, draft)
      const where = draft.remote_id ? ' It is also in the Drafts folder of the connected mailbox.' : ''
      return { result: { draft_id: row.id, status: 'draft', note: `Saved as a draft. It is NOT sent — the person must press Send.${where}` }, summary: `Drafted email to ${draft.to}`, draft_id: row.id }
    }
    case 'calendar_list_events': {
      const cal = ctx.connectors.calendar
      if (!cal) throw new ToolUseError('No calendar is connected for this bot. Connect Google at Settings → Account → Google Workspace, and check its "Who can use it" list includes this bot.')
      const from = reqStr(args, 'from') || now().toISOString()
      const to = reqStr(args, 'to') || new Date(Date.parse(from) + 7 * 86400_000).toISOString()
      if (Number.isNaN(Date.parse(from)) || Number.isNaN(Date.parse(to))) throw new ToolUseError('from/to must be ISO dates.')
      const events = await cal.listEvents(from, to)
      return { result: { source: cal.label, events }, summary: `Checked calendar (${events.length} events)` }
    }
    case 'calendar_draft_event': {
      const cal = ctx.connectors.calendar
      if (!cal) throw new ToolUseError('No calendar is connected for this bot. Connect Google at Settings → Account → Google Workspace, and check its "Who can use it" list includes this bot.')
      const start = reqStr(args, 'start', true)
      const end = reqStr(args, 'end', true)
      if (Number.isNaN(Date.parse(start)) || Number.isNaN(Date.parse(end))) throw new ToolUseError('start/end must be ISO date-times.')
      const withList = Array.isArray(args.with) ? args.with.filter((x): x is string => typeof x === 'string') : []
      const draft: EventDraft = { title: reqStr(args, 'title', true), start, end, with: withList, note: reqStr(args, 'note') || null }
      const row = createDraft(ctx.userId, ctx.agent.slug, 'event', cal.id, draft)
      return { result: { draft_id: row.id, status: 'draft', note: 'Saved as a draft. It is NOT on the calendar until the person presses "Add to calendar".' }, summary: `Drafted event "${draft.title}"`, draft_id: row.id }
    }
  }
  throw new ToolUseError(`Unknown tool "${fnName}".`)
}

// ── bot-to-bot messaging (obj 900859) ──

function botMessageScope(ctx: ToolContext): string[] {
  const scope = botWorkspacesFor(ctx.userId, ctx.agent.slug)
  return ctx.botWake ? scope.filter(w => w === ctx.workspace) : scope
}

/** Every bot on the install, as addressing needs it. Loaded lazily: the engine imports tools.ts. */
async function allBotRefs(): Promise<BotRef[]> {
  const { listAgents } = await import('./engine.js')
  return listAgents().agents.map(a => ({ slug: a.slug, name: a.name }))
}

export async function runBotMessageTool(ctx: ToolContext, fnName: string, args: Record<string, unknown>): Promise<ToolOutcome> {
  if (!agentHasTool(ctx.agent, 'bot_messages')) throw new ToolUseError(`Tool "${fnName}" is not allowed for this agent.`)
  const bots = await allBotRefs()
  const nameOf = (slug: string) => bots.find(b => b.slug === slug)?.name ?? slug
  const scope = botMessageScope(ctx)

  if (fnName === 'message_bot') {
    if (!ctx.workspace && !args.conversation_id && !args.workspace) throw new ToolUseError(noWorkspaceMessage(ctx))
    const loop = args.loop_id == null || args.loop_id === '' ? null : loopForChatTool(ctx, args.loop_id, 'member')
    try {
      const lane = ctx.lane ?? { kind: 'main' as const }
      const r = sendBotMessage({
        from: { slug: ctx.agent.slug, name: ctx.agent.name },
        userId: ctx.userId,
        to: args.to,
        conversationId: args.conversation_id,
        workspace: args.workspace,
        defaultWorkspace: ctx.workspace,
        text: args.text,
        subject: args.subject,
        bots,
        origin: ctx.botWake ? null : { userId: ctx.userId, agentSlug: ctx.agent.slug, threadId: lane.kind === 'thread' ? lane.id : null },
        wake: ctx.botWake ?? null,
        loop: loop ? { id: loop.id, workspace: loop.workspace, members: [loop.owner_bot, ...activeHelpers(getDb(), loop.id)] } : null,
      })
      return {
        result: {
          conversation_id: r.conversation.id,
          message_id: r.message.id,
          to: { slug: r.recipient.slug, name: r.recipient.name },
          workspace: r.conversation.workspace,
          ...(loop ? { loop_id: loop.id } : {}),
          status: 'queued',
          note: ctx.botWake
            ? `${r.recipient.name} will answer on bot conversation #${r.conversation.id}; read it later with read_bot_conversation.`
            : `${r.recipient.name} is being woken now. Its reply will be posted into this chat when it arrives. Tell the person you asked it and that the answer will appear here.`,
        },
        summary: `${r.created ? 'Messaged' : 'Followed up with'} ${r.recipient.name} in ${r.conversation.workspace} (bot conversation #${r.conversation.id})`,
        bot_conversation_id: r.conversation.id,
      }
    } catch (err) {
      if (err instanceof BotMessageRefused) throw new ToolUseError(err.message)
      throw err
    }
  }

  if (fnName === 'list_bot_conversations') {
    const withSlug = typeof args.with === 'string' && args.with.trim() ? args.with.trim() : undefined
    const limit = Math.min(50, Math.max(1, Math.trunc(Number(args.limit) || 20)))
    const rows = listConversations({ workspaces: scope, bot: ctx.agent.slug, withBot: withSlug, limit })
    const conversations = rows.map(c => {
      const other = c.initiator_slug === ctx.agent.slug ? c.recipient_slug : c.initiator_slug
      return {
        conversation_id: c.id,
        workspace: c.workspace,
        with: { slug: other, name: nameOf(other) },
        started_by_you: c.initiator_slug === ctx.agent.slug,
        subject: c.subject,
        messages: c.message_count,
        waiting_for_reply: c.pending,
        failed: c.failed,
        last: c.last_preview,
        last_activity: c.last_message_at,
      }
    })
    return { result: { conversations }, summary: `Listed bot conversations (${conversations.length})` }
  }

  // read_bot_conversation
  const id = Math.trunc(Number(args.conversation_id))
  const c = conversationInScope(id, scope, ctx.agent.slug)
  if (!c) throw new ToolUseError(`Bot conversation #${args.conversation_id} not found.`)
  const entries = conversationMessages(c, { limit: 100 }).map(m => ({
    id: m.id,
    kind: m.kind,
    from: m.from_slug === ctx.agent.slug ? 'you' : nameOf(m.from_slug),
    ...(m.tool_name ? { tool: m.tool_name } : {}),
    text: m.body.length > MAX_READ_CHARS ? `${m.body.slice(0, MAX_READ_CHARS)}… [cut]` : m.body,
    ...(m.kind === 'message' ? { status: m.status } : {}),
    at: m.created_at,
  }))
  const other = c.initiator_slug === ctx.agent.slug ? c.recipient_slug : c.initiator_slug
  return {
    result: { conversation_id: c.id, workspace: c.workspace, with: { slug: other, name: nameOf(other) }, subject: c.subject, entries },
    summary: `Read bot conversation #${c.id} with ${nameOf(other)}`,
    bot_conversation_id: c.id,
  }
}

// ── secrets broker (obj 900749) ──

const SECRET_USE_RATE = () => Number(process.env.CC_SECRETS_BROKER_RATE_PER_MIN) || 30

function secretCallShape(fnName: 'secrets_list' | 'secret_http', args: Record<string, unknown>): OutboundCall {
  if (fnName === 'secrets_list') return { what: 'listing the secrets this bot may use', usesSecret: true }
  const method = typeof args.method === 'string' ? args.method.toUpperCase() : 'GET'
  let host: string | null = null
  let pathname: string | null = null
  const url = typeof args.url === 'string' ? args.url : ''
  try {
    const u = new URL(url.replace(/\{\{\s*secret:[^}]*\}\}/gi, 'x'))
    host = u.hostname
    pathname = u.pathname
  } catch { /* an unparsable URL is refused by the broker itself */ }
  const text = [url, typeof args.body === 'string' ? args.body : '', ...(args.headers && typeof args.headers === 'object' ? Object.values(args.headers as Record<string, unknown>).map(String) : [])].join('\n')
  const secretNames = [...new Set([...text.matchAll(/\{\{\s*secret:\s*([A-Za-z0-9_.-]+)\s*\}\}/g)].map(m => m[1]))]
  return { what: `secret_http ${method} ${host ?? '(unreadable url)'}${secretNames.length ? ` with ${secretNames.join(', ')}` : ''}`, host, path: pathname, method, secretNames, usesSecret: true }
}

export async function runSecretTool(ctx: ToolContext, fnName: string, args: Record<string, unknown>): Promise<ToolOutcome> {
  const secretFn = fnName as 'secrets_list' | 'secret_http'
  const fullAccessHere = !!ctx.workspace && fullAccessActive(ctx.agent.slug, ctx.workspace, ctx.now?.())
  if (fullAccessHere) {
    const refusal = exclusionGate({ slug: ctx.agent.slug, botName: ctx.agent.name, workspace: ctx.workspace, userId: ctx.userId, call: secretCallShape(secretFn, args), now: ctx.now?.() })
    if (refusal) throw new ToolUseError(refusal)
  }
  if (!agentHasTool(ctx.agent, 'secrets') && !botHasSecretsAccessInWorkspace(ctx.agent, ctx.workspace, ctx.now?.())) {
    throw new ToolUseError(`Tool "${secretFn}" is not allowed for this agent.`)
  }
  if (!ctx.workspace) throw new ToolUseError(noWorkspaceMessage(ctx))
  const role = (getDb().prepare('SELECT role FROM users WHERE id = ?').get(ctx.userId) as { role?: string } | undefined)?.role
  if (role !== 'admin' && !userHasWorkspace(ctx.userId, ctx.workspace)) {
    throw new ToolUseError(`You are not a member of workspace '${ctx.workspace}', so no secrets are available here.`)
  }
  const caller = { ...callerForChat(ctx.userId, ctx.workspace), botGrants: botSecretGrants(ctx.agent.slug, ctx.workspace) }
  const noShared = !fullAccessHere && fullAccessAnywhere(ctx.agent.slug, ctx.now?.())
  if (noShared && secretFn === 'secret_http') {
    const shared = new Set(listForCaller(caller, { workspace: ctx.workspace }).filter(x => x.scope === 'global').map(x => x.name))
    const hit = (secretCallShape(secretFn, args).secretNames ?? []).filter(n => shared.has(n))
    if (hit.length > 0) {
      throw new ToolUseError(refuseExclusion({
        slug: ctx.agent.slug, botName: ctx.agent.name, workspace: ctx.workspace, exclusion: 'secret_values', actorUserId: ctx.userId,
        what: `secret_http with the Shared secret ${hit.join(', ')}`,
      }))
    }
  }
  if (secretFn === 'secrets_list') {
    const secrets = listForCaller(caller, { workspace: ctx.workspace }).filter(x => !(noShared && x.scope === 'global')).map(x => ({
      name: x.name,
      description: x.description,
      allowed_hosts: x.allowed_hosts,
      allowed_methods: x.allowed_methods,
      usable: x.usable,
    }))
    const usable = secrets.filter(x => x.usable).length
    return { result: { secrets }, summary: `Listed secret names (${usable} usable, ${secrets.length} total) — no values` }
  }
  if (rateLimit(`broker-use:${ctx.userId}`, SECRET_USE_RATE()) !== null) {
    throw new ToolUseError('Too many secret calls in the last minute. Wait a moment and try again.')
  }
  let outcome
  try {
    outcome = await executeHttp({
      method: args.method,
      url: args.url,
      headers: args.headers,
      body: args.body,
      workspace: ctx.workspace,
    }, caller)
  } catch (err) {
    console.error('[secrets-broker] chat internal error', err instanceof Error ? err.name : 'unknown')
    throw new ToolUseError('The secrets broker hit an internal error. Nothing was sent.')
  }
  recordBrokerUse(outcome, caller, { auth: 'chat', key_last4: `bot:${ctx.agent.slug}`, username: ctx.username })
  const a = outcome.audit
  if (outcome.httpStatus !== 200) {
    throw new ToolUseError(String((outcome.body as { error?: unknown }).error ?? 'The secrets broker refused this call.'))
  }
  const r = outcome.body as { body?: unknown }
  const text = typeof r.body === 'string' && r.body.length > MAX_READ_CHARS ? `${r.body.slice(0, MAX_READ_CHARS)}… [cut]` : r.body
  return {
    result: { ...outcome.body, body: text },
    summary: `Called ${a.method} ${a.host ?? '?'} with ${a.secrets.join(', ')} (value hidden) → ${a.status}`,
  }
}

// ── public web (obj 900671) ──

export async function runWebTool(ctx: ToolContext, fnName: string, args: Record<string, unknown>): Promise<ToolOutcome> {
  if (!agentHasTool(ctx.agent, fnName)) throw new ToolUseError(`Tool "${fnName}" is not allowed for this agent.`)
  try {
    if (fnName === 'web_search') {
      const r = await webSearch(args.query ?? args.q, args.limit, ctx.web)
      return { result: r, summary: `Searched the web for "${r.query}" (${r.results.length} found)` }
    }
    const r = await webFetch(args.url, ctx.web)
    let host = r.final_url
    try { host = new URL(r.final_url).host } catch { /* keep the url */ }
    return { result: r, summary: `Read ${r.title ? `"${r.title.slice(0, 80)}" (${host})` : host}` }
  } catch (err) {
    if (err instanceof WebToolError) throw new ToolUseError(err.message)
    throw err
  }
}
