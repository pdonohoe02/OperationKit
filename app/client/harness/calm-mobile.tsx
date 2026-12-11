/**
 * Fixture harness for Calm redesign 9/9 (obj 902317): every Calm screen at
 * phone and foldable sizes, drawn by the REAL <App /> (shell, bottom tabs,
 * pages) against sample data.
 *
 * Not part of the app bundle — `vite build` builds from index.html only.
 * `window.fetch` is stubbed below, so no server is involved and no live data is
 * read or written. Every name and number on screen is sample copy.
 *
 *   npx vite --port 5199
 *   http://localhost:5199/harness/calm-mobile.html?theme=dark&path=/needs-you
 *     &path=   any app route: /needs-you /chat /chat/example-cto / /feed /feed?loop=12 /loops/12 /agents /settings/branding /knowledge
 *     &open=1  open the first decision (Needs you)
 *     &brand=clay  the Clay alternate accent
 *     &decisions=many  seven decisions (five on cards with long titles), so View all shows
 *     &insets=0,44,20,0  stand in for the native shell's safe area (top,right,bottom,left; obj 902575):
 *              sends the same `ok-native-resize` event the iPhone app does, so a folded
 *              foldable's camera strip (44px on the right) can be shot in a desktop browser
 *
 * Unmatched API calls are collected on window.__missing for the screenshot script.
 */
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { LucideProvider } from 'lucide-react'
import { deriveAccent } from '@operationkit/shared'
import '../src/index.css'
import App from '../src/App'
import { AGENTS_FIXTURE, fixtureLoadFile } from '../src/components/AgentsPage.fixture'
import { invalidateBranding, DEFAULT_BRANDING, type Branding } from '../src/hooks/useBranding'
import icon from '../src/assets/brand/icon.svg'
import iconDark from '../src/assets/brand/icon-dark.svg'
import wordmark from '../src/assets/brand/wordmark.svg'
import wordmarkDark from '../src/assets/brand/wordmark-dark.svg'
import stacked from '../src/assets/brand/stacked.svg'
import stackedDark from '../src/assets/brand/stacked-dark.svg'

const params = new URLSearchParams(location.search)
const clay = params.get('brand') === 'clay'
const openFirst = params.get('open') === '1'
const startPath = params.get('path') ?? '/needs-you'

const tokens = clay
  ? { ...DEFAULT_BRANDING.tokens, accent: '#C8643F', accentHover: '#B35535', accentPress: '#9A4729', accentFg: deriveAccent('#C8643F').fg, accentTint: '#d977571f', accentText: '#b75939' } as typeof DEFAULT_BRANDING.tokens
  : DEFAULT_BRANDING.tokens
const KIT: Branding = {
  ...DEFAULT_BRANDING,
  tokens,
  icon_url: icon, icon_dark_url: iconDark, wordmark_url: wordmark, wordmark_dark_url: wordmarkDark,
  stacked_url: stacked, stacked_dark_url: stackedDark,
}

const now = Date.now()
const min = 60_000
const iso = (minAgo: number) => new Date(now - minAgo * min).toISOString()
const sqlAt = (minAgo: number) => iso(minAgo).replace('T', ' ').slice(0, 19)
const today = (h: number, m: number) => { const d = new Date(); d.setHours(h, m, 0, 0); return d.toISOString() }
const daysAgo = (n: number, h = 11, m = 2) => { const d = new Date(); d.setDate(d.getDate() - n); d.setHours(h, m, 0, 0); return d.toISOString() }
const WS = 'your-org'

/* ── Bots ── */
const bot = (slug: string, name: string, avatar: string, colour: string, description: string) => ({
  slug, name, file_name: name, description, avatar, colour, knowledge_folders: [], tools: ['create_objective'], model: null,
  provider: null, version: null, author: 'Sample', source: 'file', answered_by: { id: 'demo', model: 'scripted' },
})
const BOTS = [
  bot('general', 'General', 'CS', 'pink', 'Draft ready for approval'),
  bot('example-cto', 'Example CTO', 'AC', 'blue', 'Opened PR #998'),
  // obj 902575: Operator's bot, with Full access, so the narrow bot header can be shot as he saw it.
  { ...bot('operation-kit', 'Operation Kit Dev', 'OK', 'green', 'Waiting on checks'), full_access: { workspaces: [{ workspace: 'operationkit', expires_at: null }] } },
  bot('example-outbound', 'Example Outbound', 'AO', 'amber', 'Planning the December send'),
  bot('example-seo', 'Example SEO', 'AS', 'grey', 'Finished the copy audit'),
]
const last = (preview: string, minAgo: number) => ({ preview, role: 'assistant', created_at: sqlAt(minAgo), thread_title: null })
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
  'example-cto': { active: 3, needs_you: 1, review: 0, closed: 2 },
  'operation-kit': { active: 3, needs_you: 0, review: 1, closed: 5 },
  'example-seo': { active: 0, needs_you: 0, review: 0, closed: 3 },
}
const summaryFor = (owner: string | null) => {
  if (!owner) return { workspace: null, counts: { needs_you: 2, stuck: 0, working: 4, review: 2, closed: 11, dropped: 0 }, needs_person: 4, active: 8, truncated: false, by_owner: BY_OWNER }
  const o = BY_OWNER[owner as keyof typeof BY_OWNER] ?? { active: 0, needs_you: 0, review: 0, closed: 0 }
  return {
    workspace: null, counts: { needs_you: o.needs_you, stuck: 0, working: o.active - o.needs_you - o.review, review: o.review, closed: o.closed, dropped: 0 },
    needs_person: o.needs_you + o.review, active: o.active, truncated: false, by_owner: { [owner]: o },
  }
}
const msg = (id: number, role: string, content: string, extra: Record<string, unknown> = {}) => ({
  id, role, content, provider: role === 'user' ? null : 'demo', model: null, tool_name: null, meta: null, created_at: sqlAt(40 - id), ...extra,
})
const THREAD = {
  messages: [
    msg(1, 'user', 'Raise Pro for new customers.'),
    msg(2, 'tool', 'Started loop L-13: Pricing page refresh', { tool_name: 'start_loop', meta: { ok: true } }),
    msg(4, 'tool', 'Raised a decision on loop L-13', { tool_name: 'raise_decision', meta: { ok: true, decision_id: 1 } }),
    msg(5, 'assistant', 'On it. I changed the price, updated the page copy and opened PR #998. One decision is waiting for you in Needs you.', { meta: { provider_label: 'Claude' } }),
  ],
  drafts: [],
  cards: [{ id: 902184, title: 'Pricing page refresh', status: 'working', summary: null, pr_url: null, updated_at: '', url: '/o/902184' }],
}

/* ── Decisions (Needs you) ── */
function decision(id: number, over: Record<string, unknown>) {
  return {
    id, objective_id: null, loop_id: null, workspace: WS, agent_slug: null, source: 'bot', state: 'open', incomplete: false, flags: [],
    raw_note: null, chosen: null, decided_by: null, decided_at: null, decision_note: null, outcome: null, outcome_text: null, thread: [],
    created_at: iso(12), updated_at: iso(12), ...over,
  }
}
const pricingBriefing = {
  context: 'A yes or no on raising the Pro plan from $49 to $59. The bot has finished the page and is waiting to publish.',
  question: 'Approve the pricing change?',
  options: [
    { key: 'A', label: 'Raise Pro to $59 for new customers', pros: ['About $10 more per new customer; existing plans unchanged'], cons: ['Might slow sign-ups a little'], next: 'The new page goes live and PR #998 merges.' },
    { key: 'B', label: 'Keep Pro at $49 for now', pros: ['No risk to sign-ups'], cons: ['Lower margin while costs go up'], next: 'The page keeps $49; the copy changes still ship.' },
  ],
  recommended: 'A',
  recommended_why: 'Raise to $59 for new customers only. Existing customers keep $49 until they renew.',
}
let queue = [
  {
    decision: decision(1, { loop_id: 13, agent_slug: 'example-cto', created_at: iso(12), briefing: pricingBriefing }),
    card: null,
    loop: { id: 13, title: 'Pricing page refresh', state: 'open', workspace: WS, owner_bot: 'example-cto', owner_bot_name: 'Example CTO' },
    urgency: 'blocking',
  },
  {
    decision: decision(2, {
      loop_id: 46, agent_slug: 'general', created_at: iso(40),
      briefing: {
        context: '214 recipients, sends at 9:30 AM.',
        question: 'Send the Q4 recap?',
        options: [
          { key: 'A', label: 'Send at 9:30 AM', pros: ['Lands before the morning calls'], cons: ['No second read'], next: 'It sends on schedule.' },
          { key: 'B', label: 'Hold for a second read', pros: ['One more check of the numbers'], cons: ['Sends tomorrow'], next: 'I ask you to read it at 3 PM.' },
        ],
        recommended: 'A',
        recommended_why: 'The numbers were checked against the board yesterday.',
      },
    }),
    card: null,
    loop: { id: 46, title: 'Q4 recap to the client list', state: 'open', workspace: WS, owner_bot: 'general', owner_bot_name: 'General' },
    urgency: 'running',
  },
]
// &decisions=many: five more card decisions with long card titles, asked at different
// times, so Needs you shows "View all" and the asked-at time on narrow rows (obj 902545).
if (params.get('decisions') === 'many') {
  const cardAsk = (id: number, minAgo: number, question: string, title: string, bot: string, botName: string) => ({
    decision: decision(id, { objective_id: 901700 + id, agent_slug: bot, created_at: sqlAt(minAgo), briefing: { ...pricingBriefing, question, context: 'The work is ready; one choice decides what happens next.' } }),
    card: { id: 901700 + id, title, status: 'review', workspace: WS, project: null, bot, bot_name: botName },
    loop: null,
    urgency: 'blocking',
  })
  queue.push(
    cardAsk(40, 3 * 60, 'Publish the new outbound sequence?', 'Rebuild the December outbound sequence for the dealer list with new subject lines', 'example-outbound', 'Example GTM Engineer'),
    cardAsk(41, 9 * 60, 'Pause the Monday send for the holiday week?', 'Holiday send calendar for every active client workspace', 'example-outbound', 'Example GTM Engineer'),
    cardAsk(42, 26 * 60, 'Keep the old landing page as a fallback?', 'Landing page refresh for the pricing experiment and the new testimonials block', 'example-seo', 'Example SEO'),
    cardAsk(43, 3 * 24 * 60, 'Archive the unused intake form?', 'Clean up unused intake forms', 'example-cto', 'Example CTO'),
    cardAsk(44, 5, 'Approve the copy audit fixes?', 'Copy audit fixes', 'example-seo', 'Example SEO'),
  )
}

/* ── Loops ── */
const counts = (total: number, p: Record<string, number> = {}) => ({ needs_you: 0, working: 0, queued: 0, review: 0, done: 0, cancelled: 0, total, ...p })
const loopRow = (id: number, p: Record<string, unknown>) => ({
  id, ref: `L-${id}`, url: `/loops/${id}`, workspace: WS, title: '', goal: '', state: 'open', display_status: 'working', status_label: 'Working', health: 'ok',
  stuck_reason: null, owner_bot: 'example-cto', helpers: [], requested_by: { id: 1, username: 'operator' }, origin_kind: 'chat', open_decisions: 0,
  latest_update: null, last_activity_at: iso(12), last_bot_activity_at: iso(12), created_at: daysAgo(3), updated_at: iso(12),
  completed_at: null, closed_at: null, card_counts: counts(1), ...p,
})
const update = (actor: string, body: string, ago: number) => ({ id: 1, at: iso(ago), actor_type: 'bot', actor, kind: 'update', body })
const readyLoops = [
  loopRow(12, { title: 'PR chores, end to end', goal: 'Bots update branches, wait for checks and merge routine PRs without asking you.', state: 'review', display_status: 'review', status_label: 'Ready for review', owner_bot: 'operation-kit', completed_at: today(9, 41), card_counts: counts(3, { done: 3 }) }),
  loopRow(44, { title: 'Homepage story copy audit', goal: 'Rewrite the homepage so it tells the customer story, not a feature list.', state: 'review', display_status: 'review', status_label: 'Ready for review', owner_bot: 'example-seo', completed_at: daysAgo(1), card_counts: counts(2, { done: 2 }) }),
]
const runningLoops = [
  loopRow(13, { title: 'Pricing page refresh', goal: 'Raise Pro to $59 for new customers and update the pricing page.', display_status: 'needs_you', status_label: 'Needs you', open_decisions: 1, card_counts: counts(3, { working: 1, done: 2 }), latest_update: update('example-cto', 'Opened PR #998', 12) }),
  loopRow(45, { title: 'December outbound sequence', goal: 'A 3-step cold email sequence for December.', owner_bot: 'example-outbound', last_activity_at: iso(120), card_counts: counts(5, { working: 3, queued: 1, done: 1 }), latest_update: update('example-outbound', 'Drafted step 2', 120) }),
]
const closedLoops = [
  loopRow(47, { title: 'Mobile composer fix', goal: 'Stop the message box overflowing on small phones.', owner_bot: 'operation-kit', state: 'closed', display_status: 'closed', status_label: 'Closed', closed_at: daysAgo(3), card_counts: counts(1, { done: 1 }) }),
  loopRow(48, { title: 'Upgrade email provider SDK', goal: 'Move to the new email SDK with no change for customers.', state: 'closed', display_status: 'closed', status_label: 'Closed', closed_at: daysAgo(4), card_counts: counts(2, { done: 2 }) }),
]
const feedPinned = [
  { ...loopRow(46, { title: 'Q4 recap to the client list', goal: 'Send one clear Q4 recap to all 214 clients.', owner_bot: 'general', display_status: 'needs_you', status_label: 'Needs you', open_decisions: 1, last_activity_at: iso(40), card_counts: counts(2, { working: 1, done: 1 }) }), decision: { id: 2, question: 'Send the Q4 recap?', created_at: iso(40) } },
  { ...runningLoops[0], decision: { id: 1, question: 'Approve the pricing change?', created_at: iso(12) } },
]
const feedLoops = [
  ...runningLoops.slice(1).map(l => ({ ...l, group: 'active' })),
  ...readyLoops.map(l => ({ ...l, group: 'review' })),
  ...closedLoops.map(l => ({ ...l, group: 'closed' })),
]

/* ── Bot setup roster (obj 902414: Agents → Bots drill-in) ── */
const rosterBot = (slug: string, label: string, description: string, p: Record<string, unknown> = {}) => ({
  id: `persona:${slug}`, name: slug, filename: `${slug}.md`, slug, label, size: 2400, modifiedAt: null, assignable: true, kind: 'executive',
  source: 'persona', description, file_path: `agents/${slug}.md`, definition: null, open_href: `/chat/${slug}`, pack: null, note: null, ...p,
})
const ROSTER = {
  agents: [
    rosterBot('general', 'General', 'Hands each request to the right bot and keeps your decisions in one place.'),
    rosterBot('example-cto', 'Example CTO', 'Plans and reviews engineering work across the client repos.'),
    rosterBot('operation-kit', 'Operation Kit', 'Builds and fixes Operation Kit itself, PR only.'),
    rosterBot('example-outbound', 'Example Outbound', 'Writes and schedules cold email sequences.', { kind: 'routing-only' }),
    rosterBot('example-seo', 'Example SEO', 'Audits pages and drafts search-friendly copy.', { kind: 'routing-only' }),
  ],
  skills: [
    { name: 'weekly-client-report', dirname: 'weekly-client-report', description: 'Build the Friday client report from this week’s finished cards.', size: 900, fileCount: 1, parent: null },
    { name: 'pr-chores', dirname: 'pr-chores', description: 'Update a behind branch, wait for checks, merge a routine PR.', size: 700, fileCount: 1, parent: null },
  ],
}
const SKILL_GRAPH = {
  agents: { 'general': { always: ['weekly-client-report'], available: [] }, 'operation-kit': { always: ['pr-chores'], available: [] } },
  skills: {
    'weekly-client-report': { description: 'Build the Friday client report from this week’s finished cards.', agents_always: ['general'], agents_available: [], usage_count: 14, failure_count: 0, tools: ['search', 'write_doc'] },
    'pr-chores': { description: 'Update a behind branch, wait for checks, merge a routine PR.', agents_always: ['operation-kit'], agents_available: [], usage_count: 31, failure_count: 1, tools: ['github'] },
  },
}

const PR998 = 'https://github.com/example/app/pull/998'
const loop12 = {
  id: 12, ref: 'L-12', workspace: WS, title: 'PR chores, end to end',
  goal: 'Bots handle routine PR chores themselves instead of telling Operator to click.',
  context: null, state: 'review', display_status: 'review', status_label: 'Ready for review', health: 'ok', stuck_reason: null, stuck_since: null,
  owner_bot: 'operation-kit', helpers: [], requested_by: { id: 1, username: 'operator' }, origin_kind: 'chat', origin_ref: 'chat:501',
  origin_excerpt: 'Stop asking me to press Update branch. Do the PR chores yourselves and tell me when it is merged.',
  origin_why: 'Operator wants routine merges handled without a click from him.',
  card_counts: counts(3, { done: 3 }), open_decisions: 0,
  completion_summary: 'Added a routine-merge step. PR #998 merged. Bots ask you only about deploys and destructive steps.',
  completion_outcomes: [
    { criterion: 'Bots update a behind branch and wait for checks', evidence: 'Card #902197 done; PR #998 merged after checks passed.', card_ids: [902197], pr_urls: [PR998] },
  ],
  completed_at: today(9, 41), closed_at: null, closed_by: null, close_note: null, sent_back_count: 0, created_at: daysAgo(2), updated_at: today(9, 41),
  cards: [
    { id: 902197, title: 'Bots do routine PR chores themselves', status: 'done', group: 'done', needs_you: [], parent_id: null, pr_url: PR998, pr_number: 998, prs: [{ pr_number: 998, pr_url: PR998, repo: 'example/app', state: 'merged' }], final_summary: 'Routine merges run without a click.', inherited_from: null, linked_by: 'bot:operation-kit', linked_at: daysAgo(2), updated_at: today(9, 38) },
  ],
  hidden_cards: 0, decisions: [], hidden_decisions: 0, goal_changes: [],
  timeline: { events: [
    { id: 6, loop_id: 12, at: today(9, 41), actor_type: 'bot', actor: 'operation-kit', kind: 'marked_complete', body: 'Routine merges now run without asking.' },
    { id: 5, loop_id: 12, at: today(9, 38), actor_type: 'system', actor: 'loop-sweep', kind: 'card_status', objective_id: 902197, pr_url: PR998, meta: { to: 'review' } },
    { id: 3, loop_id: 12, at: today(8, 50), actor_type: 'bot', actor: 'operation-kit', kind: 'decision_raised', decision_id: 31 },
    { id: 1, loop_id: 12, at: daysAgo(2), actor_type: 'bot', actor: 'operation-kit', kind: 'created', body: null },
  ], next_before: null },
  viewer: { can_close: true, can_edit: true },
}
const decided31 = decision(31, {
  loop_id: 12, agent_slug: 'operation-kit', state: 'decided', chosen: 'A', decided_by: 'you', decided_at: today(8, 52), outcome: 'sent',
  briefing: { context: 'PR #998 is green.', question: 'Merge without a deploy?', options: [
    { key: 'A', label: 'Merge without deploying', pros: ['Ships the fix'], cons: ['Not live until a deploy'], next: 'I merge it.' },
    { key: 'B', label: 'Wait for the next deploy', pros: ['One step'], cons: ['Slower'], next: 'I hold it.' },
  ], recommended: 'A', recommended_why: 'Deploys are yours to run.' },
  created_at: today(8, 50), updated_at: today(8, 52),
})
const loop13 = {
  ...loop12, id: 13, ref: 'L-13', title: 'Pricing page refresh', owner_bot: 'example-cto',
  goal: 'Raise Pro to $59 for new customers and update the pricing page.', context: 'Existing customers keep $49 until renewal.',
  state: 'open', display_status: 'needs_you', status_label: 'Needs you', completion_summary: null, completion_outcomes: null, completed_at: null,
  origin_excerpt: 'Raise Pro for new customers.', origin_why: null, open_decisions: 1,
  decisions: [{ id: 1, objective_id: null, loop_id: 13, created_at: iso(12) }],
  card_counts: counts(3, { working: 1, done: 2 }),
  cards: [{ ...loop12.cards[0], id: 902184, title: 'Update the pricing page copy', status: 'working', group: 'working', final_summary: null, prs: [{ pr_number: 998, pr_url: PR998, repo: 'example/app', state: 'open' }] }],
  timeline: { events: [
    { id: 13, loop_id: 13, at: iso(12), actor_type: 'bot', actor: 'example-cto', kind: 'decision_raised', decision_id: 1 },
    { id: 12, loop_id: 13, at: iso(14), actor_type: 'bot', actor: 'example-cto', kind: 'update', body: 'Opened PR #998.' },
    { id: 11, loop_id: 13, at: daysAgo(0, 9, 14), actor_type: 'bot', actor: 'example-cto', kind: 'created', body: null },
  ], next_before: null },
}

/* ── Board cards ── */
const card = (id: number, title: string, status: string, bot: string, minAgo: number, extra: Record<string, unknown> = {}) => ({
  id, title, description: '', status, agent_context: bot, workspace: WS, project: null, project_id: null, category: 'general', parent_id: null, depth: 0,
  assigned_user_id: 1, routine_id: null, created_by: 1, session_id: null, transcript_path: null, last_session_summary: null, session_count: 1,
  total_cost_usd: 0, total_tokens: 0, has_blockers: false, delegate_mode: false, is_strategy: false, trust_stage: 0, origin: 'agent_chat',
  owner_bot: null, type: 'task', create_pr: false, pr_url: null, created_at: sqlAt(minAgo + 600), updated_at: sqlAt(minAgo), ...extra,
})
const CARDS = [
  card(902201, 'Weekly board summary for Operator', 'planning', 'general', 30),
  card(902199, 'Redesign settings page', 'planning', 'operation-kit', 90),
  card(902197, 'Bots do routine PR chores themselves', 'working', 'operation-kit', 5),
  card(902184, 'Pricing page refresh', 'working', 'example-cto', 12),
  card(902191, 'Memory vault sync', 'working', 'operation-kit', 50),
  card(902205, 'Approve the pricing change', 'review', 'example-cto', 12, { has_blockers: true }),
  card(902196, 'PR chores, end to end', 'review', 'operation-kit', 70, { ai_review_verdict: 'pass', pr_url: PR998 }),
  card(902170, 'Homepage copy audit', 'review', 'example-seo', 300, { ai_review_verdict: 'pass' }),
  card(902150, 'Fix mobile composer overflow', 'done', 'operation-kit', 3000),
]

/* ── Fetch stub ── */
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { 'Content-Type': 'application/json' } })
let costFailures = 0
const missing: string[] = ((window as unknown as { __missing: string[] }).__missing = [])
const realFetch = window.fetch.bind(window)
window.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
  const u = new URL(raw, location.origin)
  const p = u.pathname
  if (!p.startsWith('/api/')) return realFetch(input, init)
  const method = init?.method ?? 'GET'
  const owner = u.searchParams.get('owner_bot')
  if (p === '/api/auth/me') return json({ id: 1, username: 'operator', role: 'admin', workspaces: [{ workspace: WS, role: 'admin' }] })
  if (p === '/api/workspaces') return json({ workspaces: [{ slug: WS, name: 'Example Growth' }] })
  if (p === '/api/admin/workspaces') return json([{ slug: WS, name: 'Example Growth' }])
  if (p === '/api/branding') return json(KIT)
  if (p === '/api/decisions/queue/count') {
    // obj 902547: the same decisions split by bot (card bot, else loop owner), the rest "other".
    const by_bot: Record<string, number> = {}
    const bot_of: Record<string, string | null> = {}
    let other = 0
    for (const i of queue as Array<{ decision: { id: number }; card?: { bot?: string | null } | null; loop?: { owner_bot?: string } | null }>) {
      const b = i.card?.bot || i.loop?.owner_bot || null
      bot_of[String(i.decision.id)] = b
      if (b) by_bot[b] = (by_bot[b] ?? 0) + 1
      else other++
    }
    return json({ count: queue.length, ids: queue.map(i => i.decision.id), by_bot, other, bot_of })
  }
  if (p === '/api/decisions/queue') return json({ items: queue, count: queue.length, cleared: 0 })
  if (p.startsWith('/api/decisions/queue/history')) return json({ items: [] })
  const decide = p.match(/^\/api\/decisions\/(\d+)\/decide$/)
  if (decide && method === 'POST') {
    const id = Number(decide[1])
    const it = queue.find(q => q.decision.id === id)!
    const body = JSON.parse(String(init?.body ?? '{}'))
    queue = queue.filter(q => q.decision.id !== id)
    return json({ decision: { ...it.decision, state: 'decided', chosen: body.choice }, outcome: 'delivered', outcome_text: `You chose ${body.choice}. Sent to the bot.`, can_reopen: false })
  }
  const oneDecision = p.match(/^\/api\/decisions\/(\d+)$/)
  if (oneDecision) {
    const d = queue.find(q => q.decision.id === Number(oneDecision[1]))?.decision ?? decided31
    return json({ decision: d })
  }
  if (p === '/api/decisions' && u.searchParams.get('loop_id') === '13') return json({ loop_id: 13, decisions: [queue[0]?.decision].filter(Boolean) })
  if (p === '/api/decisions' && u.searchParams.get('loop_id') === '12') return json({ loop_id: 12, decisions: [decided31] })
  if (p === '/api/loops/status') return json({ enabled: true })
  if (p === '/api/loops/summary') return json(summaryFor(owner))
  if (p === '/api/loops/feed') return json({ pinned: u.searchParams.get('cursor') ? null : feedPinned, pinned_total: feedPinned.length, loops: u.searchParams.get('cursor') ? [] : feedLoops, next_cursor: null, limit: 20 })
  if (p === '/api/loops/by-cards') return json({ loops: {} })
  if (p === '/api/loops') {
    if (u.searchParams.get('helper_bot')) return json({ loops: [], next_before: null })
    const s = u.searchParams.get('status') ?? ''
    let list = s.includes('closed') ? closedLoops : s.includes('review') ? readyLoops : s.includes('open') ? runningLoops : [...readyLoops, ...runningLoops]
    if (owner) list = list.filter(l => l.owner_bot === owner)
    return json({ loops: list, next_before: null })
  }
  if (p === '/api/loops/12') return json(loop12)
  if (p === '/api/loops/13') return json(loop13)
  const anyLoop = p.match(/^\/api\/loops\/(\d+)$/)
  if (anyLoop) {
    // Any other loop in the lists: loop 13's shape with that row's words.
    const row = [...feedPinned, ...readyLoops, ...runningLoops, ...closedLoops].find(l => l.id === Number(anyLoop[1]))
    if (row) return json({ ...loop13, ...row, decisions: row.open_decisions ? loop13.decisions : [], open_decisions: row.open_decisions, context: null, origin_excerpt: null })
  }
  if (p === '/api/kb-ingest/enabled') return json({ enabled: false })
  if (p === '/api/docs/tree') return json({ root: '/kb', folders: [{ path: '/kb', label: 'Knowledge base' }], tree: [
    { name: 'decisions', path: '/kb/decisions', type: 'dir', children: [
      { name: '2026-12-05-feed-drill-in.md', path: '/kb/decisions/2026-12-05-feed-drill-in.md', type: 'file' },
      { name: '2026-12-04-pricing.md', path: '/kb/decisions/2026-12-04-pricing.md', type: 'file' },
    ] },
    { name: 'runbooks', path: '/kb/runbooks', type: 'dir', children: [{ name: 'deploy.md', path: '/kb/runbooks/deploy.md', type: 'file' }] },
    { name: 'index.md', path: '/kb/index.md', type: 'file' },
  ] })
  if (p === '/api/agents/board-layer') return json(AGENTS_FIXTURE)
  if (p === '/api/agents/layer-file') return json(await fixtureLoadFile(u.searchParams.get('kind') as 'agent', u.searchParams.get('slug') ?? ''))
  if (p === '/api/admin/agents') return json(ROSTER)
  if (p === '/api/admin/skill-graph') return json(SKILL_GRAPH)
  if (p === '/api/admin/file') return json({ content: `---\nname: ${u.searchParams.get('path')}\n---\nSample instructions for the harness.` })
  if (p === '/api/agent-chat/agents') return json({ agents: BOTS, demo: false, providers: { demo: true }, default_provider: null, tool_catalog: [] })
  if (p === '/api/agent-chat/sidebar') return json(SIDEBAR)
  if (p === '/api/agent-chat/bot-status') return json({
    bots: { 'operation-kit': { slug: 'operation-kit', state: 'waiting', line: 'Needs you on #902199', focus_id: 902199, counts: { running: 3, review: 1, queued: 1, done: 5, needs_you: 1, review_only: 0 } } },
    needs_you_total: 1, review_only_total: 0,
  })
  if (p.endsWith('/threads')) return json({ threads: [], max_open: 10 })
  if (p.endsWith('/messages')) return json(p.includes('/example-cto/') ? THREAD : { messages: [], drafts: [], cards: [] })
  if (p === '/api/sessions') return json({ workspace: WS, sessions: [] })
  if (p === '/api/objectives') return json(CARDS)
  // obj 902678: the card page (/o/<id>) for a sample card: its row, and empty lists for the rest.
  const cardMatch = /^\/api\/objectives\/(\d+)(\/.*)?$/.exec(p)
  if (cardMatch && method === 'GET') {
    const found = CARDS.find(c => c.id === Number(cardMatch[1]))
    if (found && !cardMatch[2]) return json({ ...found, description: 'When a branch falls behind main, the bot updates it, waits for the checks and merges once they pass. A person is asked only about deploys and destructive steps.', completion_goal: 'A behind PR is updated, checked and merged with no person clicking Update branch.', last_session_summary: 'Added the routine-merge step and its tests. Opened PR 998; checks are running.' })
  }
  if (p.startsWith('/api/alerts')) return json({ alerts: [], unacked_count: 0 })
  // obj 902560: today's usage as Operator saw it on 2026-12-07 ($106.14, 284.3M tokens), for the
  // sidebar pill (admins) and System → Estimated cost. &costs=fail makes the first cost calls fail (a restart; two, because StrictMode mounts twice).
  if (p === '/api/admin/accounts') return json({ accounts: [], untrackedToday: { cost: 106.1440584, tokens: 284_328_269, sessions: 34 }, queue: [], earliestReset: null })
  if (p === '/api/costs/range') {
    if (params.get('costs') === 'down') return json({ error: 'Could not load the cost totals for that window.', code: 'costs_range_failed' }, 500)
    if (params.get('costs') === 'fail' && costFailures < 2) { costFailures++; return new Response('Bad Gateway', { status: 502 }) }
    const start = u.searchParams.get('start') ?? '', end = u.searchParams.get('end') ?? ''
    return json({ start, end, tz: 'America/New_York', today: end, totals: { cost_usd: 106.1441, tokens: 284_328_269, sessions: 34 }, all_time_usd: 41234.5, all_time_tokens: 0, daily: [],
      by_account: [{ account_id: 'a', cost_usd: 60.12, tokens: 150_000_000, sessions: 20 }, { account_id: 'unknown', cost_usd: 46.02, tokens: 134_328_269, sessions: 14 }], by_model: [], by_objective: [] })
  }
  missing.push(`${method} ${p}${u.search}`)
  return json({ error: 'not in the harness' }, 404)
}) as typeof fetch
class NoSocket { readyState = 3; close() {} send() {} addEventListener() {} removeEventListener() {} }
;(window as unknown as { WebSocket: unknown }).WebSocket = NoSocket

void invalidateBranding(KIT)
history.replaceState(null, '', startPath)

// obj 902575: the native shell's safe-area report, for a device a desktop browser cannot be.
const insets = params.get('insets')?.split(',').map(Number)
if (insets && insets.length === 4 && insets.every(Number.isFinite)) {
  const [top, right, bottom, left] = insets
  const send = () => window.dispatchEvent(new CustomEvent('ok-native-resize', {
    detail: { width: window.innerWidth, height: window.innerHeight, top, right, bottom, left },
  }))
  send()
  window.addEventListener('resize', send)
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <LucideProvider strokeWidth={1.75}>
      <App />
    </LucideProvider>
  </StrictMode>,
)

if (openFirst) {
  const tryOpen = () => {
    const btn = document.querySelector<HTMLButtonElement>('[data-testid="decision-item"] button[aria-label^="Review"]')
    if (btn) btn.click()
    else setTimeout(tryOpen, 100)
  }
  setTimeout(tryOpen, 300)
}
