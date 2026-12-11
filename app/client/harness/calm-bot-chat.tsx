/**
 * Fixture harness for Calm redesign 7/9 (obj 902315): the bot list + chat and
 * Settings › Branding, drawn by the REAL page components against sample data.
 *
 * Not part of the app bundle — `vite build` builds from index.html only.
 * `window.fetch` is stubbed below, so no server is involved and no live data is
 * read or written. Every name and number on screen is sample copy.
 *
 *   npx vite --port 5199  →  http://localhost:5199/harness/calm-bot-chat.html?theme=dark&view=chat
 *
 * view = chat | drag | attached | runs | loops | thread | wakes | branding | secret
 * (obj 902617: secret = request_secret forms — a token, a login and a saved one.)
 * (obj 902441: runs / loops open the Work panel, thread the "Research" side
 * thread, wakes expands the folded card wakes.)
 * (obj 902646: reply-activity = a "Reply in thread" thread on an early message got
 * a new reply, shown as the last row of the chat; reply-activity-open = that row
 * clicked; reply-activity-before = the same data as the page drew it before.)
 * (obj 902772: auto-thread = interactive main feed with an existing read thread
 * and an existing unread thread; typing a new top-level question auto-creates a
 * thread with an unread bot reply; manual Reply in thread on older messages and
 * mobile long-press menu also work interactively.)
 */
import { createRoot } from 'react-dom/client'
import { MemoryRouter, Routes, Route } from 'react-router-dom'
import '../src/index.css'
import type { ReactNode } from 'react'
import { AuthProvider, useAuth } from '../src/context/AuthContext'
import { AgentChatPage } from '../src/components/agent-chat/AgentChatPage'
import { BrandingPanel } from '../src/components/settings/BrandingPanel'
import { invalidateBranding, DEFAULT_BRANDING, type Branding } from '../src/hooks/useBranding'
import icon from '../src/assets/brand/icon.svg'
import iconDark from '../src/assets/brand/icon-dark.svg'
import wordmark from '../src/assets/brand/wordmark.svg'
import wordmarkDark from '../src/assets/brand/wordmark-dark.svg'

const params = new URLSearchParams(location.search)
const view = params.get('view') ?? 'chat'

// ?brand=clay swaps in the Clay alternate accent (Figma 40:532) to show the one-token white-label.
const tokens = params.get('brand') === 'clay'
  ? { ...DEFAULT_BRANDING.tokens, accent: '#C8643F', accentHover: '#B35535', accentPress: '#9A4729', accentFg: '#FFFFFF' }
  : DEFAULT_BRANDING.tokens
const KIT: Branding = { ...DEFAULT_BRANDING, tokens, icon_url: icon, icon_dark_url: iconDark, wordmark_url: wordmark, wordmark_dark_url: wordmarkDark }
void invalidateBranding(KIT)

const bot = (slug: string, name: string, avatar: string, colour: string, description: string) => ({
  slug, name, file_name: name, description, avatar, colour, knowledge_folders: [], tools: ['create_objective'], model: null,
  provider: null, version: null, author: 'Sample', source: 'file', answered_by: { id: 'demo', model: 'scripted' },
})
const BOTS = [
  bot('general', 'General', 'CS', 'pink', 'Draft ready for approval'),
  bot('example-cto', 'Example CTO', 'AC', 'blue', 'Opened PR #998'),
  bot('operation-kit', 'Operation Kit', 'OK', 'green', 'Waiting on checks'),
  bot('example-outbound', 'Example Outbound', 'AO', 'amber', 'Planning the December send'),
  bot('example-seo', 'Example SEO', 'AS', 'grey', 'Finished the copy audit'),
]
const at = (minAgo: number) => new Date(Date.now() - minAgo * 60_000).toISOString().replace('T', ' ').slice(0, 19)
const last = (preview: string, minAgo: number) => ({ preview, role: 'assistant', created_at: at(minAgo), thread_title: null })
const SIDEBAR = {
  sections: [], max_pins: 12, max_sections: 20,
  bots: {
    'general': { pinned: false, hidden: false, section_id: null, pin_position: 0, marked_unread: false, unread_count: 1, unread: true, last_message: last('Draft ready for approval', 30) },
    'example-cto': { pinned: false, hidden: false, section_id: null, pin_position: 1, marked_unread: false, unread_count: 0, unread: false, last_message: last('Opened PR #998', 12) },
    'operation-kit': { pinned: false, hidden: false, section_id: null, pin_position: 2, marked_unread: false, unread_count: 0, unread: false, last_message: last('Waiting on checks', 50) },
    'example-outbound': { pinned: false, hidden: false, section_id: null, pin_position: 3, marked_unread: false, unread_count: 0, unread: false, last_message: last('Planning the December send', 120) },
    'example-seo': { pinned: false, hidden: false, section_id: null, pin_position: 4, marked_unread: false, unread_count: 0, unread: false, last_message: last('Finished the copy audit', 600) },
  },
}
const BY_OWNER = {
  'general': { active: 2, needs_you: 1, review: 0, closed: 1 },
  'example-cto': { active: 3, needs_you: 1, review: 1, closed: 2 },
  'operation-kit': { active: 3, needs_you: 0, review: 1, closed: 5 },
  'example-seo': { active: 0, needs_you: 0, review: 0, closed: 3 },
}
const summaryFor = (owner: string | null) => {
  if (!owner) return { workspace: null, counts: { needs_you: 2, stuck: 0, working: 5, review: 2, closed: 11, dropped: 0 }, needs_person: 4, active: 8, truncated: false, by_owner: BY_OWNER }
  const o = BY_OWNER[owner as keyof typeof BY_OWNER] ?? { active: 0, needs_you: 0, review: 0, closed: 0 }
  return {
    workspace: null, counts: { needs_you: o.needs_you, stuck: 0, working: o.active - o.needs_you - o.review, review: o.review, closed: o.closed, dropped: 0 },
    needs_person: o.needs_you + o.review, active: o.active, truncated: false, by_owner: { [owner]: o },
  }
}
const msg = (id: number, role: string, content: string, extra: Record<string, unknown> = {}) => ({
  id, role, content, provider: role === 'user' ? null : 'demo', model: null, tool_name: null, meta: null, created_at: at(40 - id), ...extra,
})
const THREAD = {
  messages: [
    msg(1, 'user', 'Raise Pro for new customers and update the pricing page.'),
    msg(2, 'tool', 'Started loop L-12: Pricing page refresh', { tool_name: 'start_loop', meta: { ok: true } }),
    msg(3, 'tool', 'Created card #902184: Pricing page refresh', { tool_name: 'create_objective', meta: { ok: true, objective_id: 902184 } }),
    msg(4, 'tool', 'Raised a decision on card #902205', { tool_name: 'raise_decision', meta: { ok: true, decision_id: 9 } }),
    msg(5, 'assistant', 'On it. I changed the price, updated the page copy and opened PR #998. One decision is waiting for you in Needs you.', { meta: { provider_label: 'Claude' } }),
    // obj 902441: card-wake answers posted in the main chat fold into one row.
    msg(6, 'assistant', 'Card #902190 is merged and closed.', { meta: { kind: 'card_wake_reply', objective_id: 902190 } }),
    msg(7, 'assistant', 'Card #902191 passed review; the merge is queued.', { meta: { kind: 'card_wake_reply', objective_id: 902191 } }),
    msg(8, 'assistant', 'Card #902192 answered its decision and carried on.', { meta: { kind: 'card_wake_reply', objective_id: 902192 } }),
    msg(9, 'user', 'Thanks. What is left for today?'),
    msg(10, 'assistant', 'One decision on the pricing loop, then the December send plan.', { meta: { provider_label: 'Claude' } }),
  ],
  drafts: [],
  cards: [{ id: 902184, title: 'Pricing page refresh', status: 'working', summary: null, pr_url: null, updated_at: '', url: '/o/902184' }],
}
const DECISION = {
  id: 9, objective_id: 902205, loop_id: 12, workspace: 'your-org', agent_slug: 'example-cto', source: 'bot', state: 'open', incomplete: false, flags: [],
  briefing: { context: 'The page is ready.', question: 'Approve the pricing change?', options: [], recommended: null, recommended_why: null },
  raw_note: null, chosen: null, decided_by: null, decided_at: null, decision_note: null, outcome: null, outcome_text: null, thread: [],
  created_at: at(12), updated_at: at(12),
}
const SIDE_THREADS = {
  threads: [
    { id: 55, title: 'Card wakes', pinned: true, archived: false, last_active_at: at(30), created_at: at(600), updated_at: at(30), message_count: 4987 },
    { id: 56, title: 'Research', pinned: false, archived: false, last_active_at: at(20), created_at: at(35), updated_at: at(20), message_count: 3 },
  ],
  max_open: 10,
}
const LANE = {
  messages: [
    msg(41, 'user', 'Compare our Pro price with the three closest competitors.'),
    msg(42, 'assistant', 'Two of the three charge more for the same seats; one is cheaper but caps projects at 5.', { meta: { provider_label: 'Claude' } }),
  ],
  drafts: [], cards: [],
}
// 3 cards in Needs you, 2 of them only waiting for a review sign-off.
const STATUS = {
  bots: { 'example-cto': { slug: 'example-cto', state: 'waiting', line: 'Needs you on #902205', focus_id: 902205, counts: { running: 2, review: 3, queued: 1, done: 2, needs_you: 3, review_only: 2 } } },
  needs_you_total: 3, review_only_total: 2,
}
const card = (id: number, title: string, status: string, group: string, needs: string[], stage: string, over: Record<string, unknown> = {}) => ({
  id, title, status, workspace: 'your-org', group, pr_url: null, spent_usd: 2.4, ceiling_usd: 10, ceiling_source: 'default:normal', ceiling_is_default: true,
  needs_you: needs, review_stage: stage, review_only: stage === 'sign_off', is_wake: false, updated_at: at(15), ...over,
})
const WORK = {
  slug: 'example-cto', owner_token: 'bot:example-cto', workspaces: ['your-org'],
  groups: {
    running: [card(902184, 'Pricing page refresh', 'working', 'running', [], 'not_review'), card(902186, 'December send plan', 'working', 'running', [], 'not_review')],
    review: [
      card(902205, 'Approve the pricing change', 'review', 'review', ['decision'], 'review_escalated'),
      card(902190, 'Pricing copy', 'review', 'review', ['decision'], 'sign_off', { pr_url: 'https://github.com/acme/site/pull/998' }),
      card(902191, 'Price table component', 'review', 'review', ['decision'], 'sign_off'),
    ],
    queued: [card(902210, 'Annual plan banner', 'queue', 'queued', [], 'not_review')],
    done: [],
  },
  counts: STATUS.bots['example-cto'].counts, state: 'waiting', line: 'Needs you on #902205',
}
// obj 902617: view=secret — a bot asks for a token and a login through the masked form.
const sr = (id: number, over: Record<string, unknown>) => ({
  id, agent_slug: 'example-cto', workspace: 'your-org', name: 'APIFY_API_TOKEN', label: 'Apify API token',
  description: 'Find it in the Apify console under Settings → Integrations.', kind: 'token',
  fields: [{ key: '', label: 'Value', sensitive: true, optional: false }], status: 'pending', store_names: ['APIFY_API_TOKEN'],
  existing: [], tail: null, saved_scope: null, origin: 'bot', created_at: at(5), resolved_at: null, ...over,
})
const LOGIN_FIELDS = [
  { key: 'URL', label: 'Site or login URL', sensitive: false, optional: true },
  { key: 'USERNAME', label: 'Username or email', sensitive: false, optional: false },
  { key: 'PASSWORD', label: 'Password', sensitive: true, optional: false },
  { key: 'TOTP', label: 'TOTP seed (2FA), if any', sensitive: true, optional: true },
]
const SECRET_REQUESTS: Record<number, unknown> = {
  71: sr(71, { status: 'saved', tail: '••••Yc4N', saved_scope: 'workspace:your-org', name: 'HUNTER_API_KEY', label: 'Hunter API key', description: 'For email lookups on the new leads.', store_names: ['HUNTER_API_KEY'] }),
  72: sr(72, {}),
  73: sr(73, { name: 'ACME_PORTAL', label: 'Acme reseller portal login', description: 'The login you use for the Acme reseller portal. I only need it to download the monthly invoice CSV.', kind: 'login', fields: LOGIN_FIELDS, store_names: ['ACME_PORTAL_URL', 'ACME_PORTAL_USERNAME', 'ACME_PORTAL_PASSWORD', 'ACME_PORTAL_TOTP'] }),
}
const SECRET_THREAD = {
  messages: [
    msg(1, 'user', 'Enrich the 40 new leads and pull last month\'s Acme invoices.'),
    msg(2, 'tool', 'Asked for Hunter API key through a secure form', { tool_name: 'request_secret', meta: { ok: true, secret_request_id: 71 } }),
    msg(3, 'tool', 'Saved HUNTER_API_KEY to the secrets store (workspace:your-org). The value is not in this chat.', { tool_name: 'request_secret', meta: { ok: true, kind: 'secret_saved', secret_request_id: 71 } }),
    msg(4, 'tool', 'Asked for Apify API token through a secure form', { tool_name: 'request_secret', meta: { ok: true, secret_request_id: 72 } }),
    msg(5, 'tool', 'Asked for Acme reseller portal login through a secure form', { tool_name: 'request_secret', meta: { ok: true, secret_request_id: 73 } }),
    msg(6, 'assistant', 'Hunter is saved, thanks. I put two secure forms above: the Apify token for the enrichment run, and your Acme portal login for the invoices. What you type goes straight to the encrypted secrets store; I only get the names.', { meta: { provider_label: 'Claude' } }),
  ],
  drafts: [], cards: [],
}
// obj 902646: a reply thread on message 5 (far up the chat) whose newest reply is newer than everything in Main.
const REPLY_THREAD_ID = 60
const REPLY_LANE = {
  messages: [
    msg(20, 'user', 'Does the new Pro price apply to customers on annual plans too?', { created_at: at(9) }),
    msg(21, 'assistant', 'No. Annual customers keep their price until renewal; I added that line to the pricing page FAQ and to PR #998.', { created_at: at(2), meta: { provider_label: 'Claude' } }),
  ],
  drafts: [], cards: [],
}
let replyUnread = 1
const replyActivity = () => ({
  thread_id: REPLY_THREAD_ID, parent_message_id: 5, parent_role: 'assistant',
  parent_preview: 'On it. I changed the price, updated the page copy and opened PR #998. One decision is waiting for you in Needs you.',
  reply_count: 2, unread_count: replyUnread,
  last_reply: { id: 21, role: 'assistant', preview: REPLY_LANE.messages[1].content, created_at: at(2) },
})
const replyViews = view.startsWith('reply-activity')
const autoThreadView = view === 'auto-thread'
// obj 902772: stateful in-memory store for interactive browser verification of c1-c5.
type HarnessMsg = ReturnType<typeof msg>
const autoMain: HarnessMsg[] = [
  msg(1, 'user', 'Raise Pro for new customers and update the pricing page.'),
  msg(2, 'assistant', 'On it. I changed the price, updated the page copy and opened PR #998.', { meta: { provider_label: 'Claude' } }),
  msg(3, 'user', 'Did the annual plan banner card start?'),
  msg(4, 'assistant', 'It is queued behind the pricing page card and starts when that one merges.', { meta: { provider_label: 'Claude' } }),
]
const autoThreads: Record<number, { parentId: number; messages: HarnessMsg[]; unread: number }> = {
  70: {
    parentId: 2,
    messages: [
      msg(30, 'user', 'Does Pro apply to annual plans?', { created_at: at(10) }),
      msg(31, 'assistant', 'No. Annual customers keep their price until renewal.', { created_at: at(8), meta: { provider_label: 'Claude' } }),
    ],
    unread: 0,
  },
  71: {
    parentId: 4,
    messages: [
      msg(32, 'assistant', 'Update: PR #998 merged, so the annual plan banner card just started.', { created_at: at(3), meta: { provider_label: 'Claude' } }),
    ],
    unread: 1,
  },
}
let nextAutoMsgId = 100
let nextAutoThreadId = 80
const autoActivity = () =>
  Object.entries(autoThreads)
    .filter(([, t]) => t.messages.length > 0)
    .map(([id, t]) => {
      const parent = autoMain.find(m => m.id === t.parentId)!
      const last = t.messages[t.messages.length - 1]
      return {
        thread_id: Number(id),
        parent_message_id: parent.id,
        parent_role: parent.role,
        parent_preview: parent.content,
        reply_count: t.messages.length,
        unread_count: t.unread,
        last_reply: { id: last.id, role: last.role, preview: last.content, created_at: last.created_at },
      }
    })
    .sort((a, b) => a.last_reply.id - b.last_reply.id)
const autoReplyThreads = () =>
  Object.fromEntries(
    autoActivity().map(a => [
      a.parent_message_id,
      { thread_id: a.thread_id, reply_count: a.reply_count, last_reply_at: a.last_reply.created_at, unread_count: a.unread_count },
    ]),
  )
const autoUnreadTotal = () => Object.values(autoThreads).reduce((n, t) => n + t.unread, 0)
// A day of ordinary chat after the threaded message, so the parent is far up the conversation.
const LATER = [
  msg(11, 'user', 'Start the December send plan.'),
  msg(12, 'assistant', 'Started. I pulled last December\'s numbers: 41% open rate, 3.2% click rate. I will draft three subject lines.', { meta: { provider_label: 'Claude' } }),
  msg(13, 'user', 'Keep the subject lines under 45 characters.'),
  msg(14, 'assistant', 'Done. All three are under 45 characters and the draft is in the loop for review.', { meta: { provider_label: 'Claude' } }),
  msg(15, 'user', 'Did the annual plan banner card start?'),
  msg(16, 'assistant', 'It is queued behind the pricing page card and starts when that one merges.', { meta: { provider_label: 'Claude' } }),
  msg(17, 'user', 'Good. Anything blocked?'),
  msg(18, 'assistant', 'Nothing is blocked. Two cards are running and one waits for your decision.', { meta: { provider_label: 'Claude' } }),
]
const mainThread = () => {
  if (!replyViews) return THREAD
  const THREAD_LONG = { ...THREAD, messages: [...THREAD.messages, ...LATER] }
  const summary = { thread_id: REPLY_THREAD_ID, reply_count: 2, last_reply_at: at(2) }
  // "before": the answer an older server gave, drawn as the page drew it then.
  if (view === 'reply-activity-before') return { ...THREAD_LONG, reply_threads: { 5: summary } }
  return { ...THREAD_LONG, reply_threads: { 5: { ...summary, unread_count: replyUnread } }, thread_activity: [replyActivity()] }
}
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { 'Content-Type': 'application/json' } })

window.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
  const u = new URL(url, location.origin)
  const p = u.pathname
  if (p === '/api/auth/me') return json({ id: 1, username: 'operator', role: 'admin', workspaces: [{ workspace: 'your-org', role: 'admin' }] })
  if (p === '/api/branding') return json(KIT)
  if (p === '/api/agent-chat/agents') return json({ agents: BOTS, demo: false, providers: { demo: true }, default_provider: null, tool_catalog: [] })
  if (p.startsWith('/api/agent-chat/sidebar')) {
    if (autoThreadView) {
      const n = autoUnreadTotal()
      const cto = { ...SIDEBAR.bots['example-cto'], unread_count: n, thread_unread_count: n, unread: n > 0 }
      return json({ ...SIDEBAR, bots: { ...SIDEBAR.bots, 'example-cto': cto } })
    }
    if (!replyViews || view === 'reply-activity-before') return json(SIDEBAR)
    const cto = { ...SIDEBAR.bots['example-cto'], unread_count: replyUnread, thread_unread_count: replyUnread, unread: replyUnread > 0 }
    return json({ ...SIDEBAR, bots: { ...SIDEBAR.bots, 'example-cto': cto } })
  }
  if (autoThreadView) {
    const openMatch = init?.method === 'POST' && /\/messages\/(\d+)\/thread$/.exec(p)
    if (openMatch) {
      const pid = Number(openMatch[1])
      const parent = autoMain.find(m => m.id === pid)
      if (!parent) return json({ error: 'Message not found' }, 404)
      let found = Object.entries(autoThreads).find(([, t]) => t.parentId === pid)
      if (!found) {
        const tid = nextAutoThreadId++
        autoThreads[tid] = { parentId: pid, messages: [], unread: 0 }
        found = [String(tid), autoThreads[tid]]
      }
      return json({
        thread: { id: Number(found[0]), title: 'Thread', pinned: false, archived: false, last_active_at: at(0), created_at: at(0), updated_at: at(0), message_count: found[1].messages.length, parent_message_id: pid },
        parent, drafts: [], cards: [],
      })
    }
    const readMatch = init?.method === 'POST' && /\/threads\/(\d+)\/read$/.exec(p)
    if (readMatch) {
      const t = autoThreads[Number(readMatch[1])]
      if (t) t.unread = 0
      return json({ ok: true })
    }
    if (init?.method === 'POST' && p.endsWith('/messages')) {
      const body = JSON.parse(String(init.body ?? '{}')) as { text?: string; thread_id?: number; auto_thread?: boolean; client_msg_id?: string }
      const text = String(body.text ?? '').trim()
      if (body.thread_id) {
        const t = autoThreads[body.thread_id]
        if (!t) return json({ error: 'Thread not found' }, 404)
        const u = msg(nextAutoMsgId++, 'user', text, { created_at: at(0), meta: { client_msg_id: body.client_msg_id } })
        const a = msg(nextAutoMsgId++, 'assistant', `Got it — following up in this thread on: "${text}"`, { created_at: at(0), meta: { provider_label: 'Claude' } })
        t.messages.push(u, a)
        return json({ messages: [u, a], drafts: [], cards: [], turn: { running: false, queued: 0 }, reply_threads: {} })
      }
      if (body.auto_thread) {
        const u = msg(nextAutoMsgId++, 'user', text, { created_at: at(0), meta: { client_msg_id: body.client_msg_id } })
        autoMain.push(u)
        const tid = nextAutoThreadId++
        const a = msg(nextAutoMsgId++, 'assistant', `Auto-threaded answer for "${text}": Q3 pipeline is $420k across 12 deals.`, { created_at: at(0), meta: { provider_label: 'Claude' } })
        autoThreads[tid] = { parentId: u.id, messages: [a], unread: 1 }
        return json({
          messages: [u], drafts: [], cards: [], turn: { running: false, queued: 0 },
          auto_thread: { thread_id: tid, parent_message_id: u.id },
          reply_threads: autoReplyThreads(), thread_activity: autoActivity(),
        })
      }
    }
    if (p.endsWith('/messages') && u.searchParams.get('thread_id')) {
      const tid = Number(u.searchParams.get('thread_id'))
      return json({ messages: autoThreads[tid]?.messages ?? [], drafts: [], cards: [], turn: { running: false, queued: 0 }, reply_threads: {} })
    }
    if (p.endsWith('/messages')) {
      return json({ messages: [...autoMain], drafts: [], cards: [], turn: { running: false, queued: 0 }, reply_threads: autoReplyThreads(), thread_activity: autoActivity() })
    }
  }
  if (replyViews && init?.method === 'POST' && p.endsWith('/messages/5/thread')) {
    return json({ thread: { id: REPLY_THREAD_ID, title: 'Thread', pinned: false, archived: false, last_active_at: at(2), created_at: at(9), updated_at: at(2), message_count: 2, parent_message_id: 5 }, parent: THREAD.messages[4], drafts: [], cards: [] })
  }
  if (replyViews && init?.method === 'POST' && p.endsWith(`/threads/${REPLY_THREAD_ID}/read`)) {
    replyUnread = 0
    return json({ ok: true })
  }
  if (replyViews && p.endsWith('/messages') && u.searchParams.get('thread_id') === String(REPLY_THREAD_ID)) return json(REPLY_LANE)
  if (p.endsWith('/threads')) return json(p.includes('/example-cto/') ? SIDE_THREADS : { threads: [], max_open: 10 })
  if (p.endsWith('/messages') && u.searchParams.get('thread_id')) return json(LANE)
  if (p.endsWith('/messages')) return json(p.includes('/example-cto/') ? (view === 'secret' ? SECRET_THREAD : mainThread()) : { messages: [], drafts: [], cards: [] })
  const srm = /^\/api\/agent-chat\/secret-requests\/(\d+)$/.exec(p)
  if (srm && SECRET_REQUESTS[Number(srm[1])]) return json({ request: SECRET_REQUESTS[Number(srm[1])] })
  if (p === '/api/agent-chat/bot-status') return json(STATUS)
  if (p === '/api/agent-chat/agents/example-cto/work') return json(WORK)
  if (p === '/api/decisions/9') return json({ decision: DECISION })
  if (p === '/api/loops/status') return json({ enabled: true })
  if (p === '/api/loops/summary') return json(summaryFor(u.searchParams.get('owner_bot')))
  if (p === '/api/loops') return json({ loops: [], next_before: null })
  return json({ error: 'not in this harness' }, 404)
}) as typeof fetch
// Sessions talk over a socket in the app; the harness has none.
;(window as unknown as { WebSocket: unknown }).WebSocket = class { close() {} send() {} readyState = 3; addEventListener() {} removeEventListener() {} }

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='
const png = (name: string) => new File([Uint8Array.from(atob(PNG), c => c.charCodeAt(0))], name, { type: 'image/png' })
function drag(type: string, files: File[] = []) {
  const box = document.querySelector('[data-testid="chat-composer"]')
  if (!box) return false
  const ev = new Event(type, { bubbles: true, cancelable: true })
  Object.defineProperty(ev, 'dataTransfer', { value: { files, types: ['Files'], dropEffect: 'none' } })
  box.dispatchEvent(ev)
  return true
}
// Drive the composer through the real drag events once the chat is on screen.
if (view === 'drag' || view === 'attached') {
  const t = setInterval(() => {
    if (!document.querySelector('[data-testid="chat-composer"]')) return
    clearInterval(t)
    drag('dragenter')
    if (view === 'attached') drag('drop', [png('pricing-v2.png'), png('screenshot.png')])
  }, 100)
}

/** The app renders pages only once someone is signed in; do the same here. */
function SignedIn({ children }: { children: ReactNode }) {
  const { user, loading } = useAuth()
  return loading || !user ? null : <>{children}</>
}

if (view === 'wakes') {
  const t = setInterval(() => {
    const b = document.querySelector<HTMLButtonElement>('[data-testid="folded-card-wakes"] button[aria-expanded]')
    if (!b) return
    clearInterval(t)
    b.click()
  }, 100)
}
if (view === 'reply-activity-open') {
  const t = setInterval(() => {
    const b = document.querySelector<HTMLButtonElement>('[data-testid="thread-activity-row"]')
    if (!b) return
    clearInterval(t)
    b.click()
  }, 100)
}
const path = view === 'runs' ? '/chat/example-cto?view=work' : view === 'loops' ? '/chat/example-cto?view=loops' : view === 'thread' ? '/chat/example-cto?thread=56' : '/chat/example-cto'
createRoot(document.getElementById('root')!).render(
  <AuthProvider><SignedIn>
    {view === 'branding' ? (
      <div className="mx-auto max-w-[1200px] p-6">
        <h1 className="mb-1 text-title text-primary">Branding</h1>
        <p className="mb-6 text-body-sm text-secondary">Your product name, logos and the one accent colour.</p>
        <BrandingPanel />
      </div>
    ) : (
      <MemoryRouter initialEntries={[path]}>
        <div className="h-screen">
          <Routes>
            <Route path="/chat/:slug" element={<AgentChatPage workspace="your-org" />} />
          </Routes>
        </div>
      </MemoryRouter>
    )}
  </SignedIn></AuthProvider>,
)
