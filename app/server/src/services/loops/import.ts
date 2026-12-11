/**
 * Import the old loops into the new model (obj 902225, card 8 of
 * docs/design/LOOPS.md, §12.2). Three steps, each its own function:
 *
 *   1. {@link buildImportProposal} — the DRY RUN. Reads, writes nothing. Per bot
 *      that keeps `workspaces/<ws>/bots/<slug>/open-loops.md`: the bot's open
 *      owned cards grouped by their top parent (each group = one proposed loop
 *      with its cards), plus the file's open lines matched to those groups by
 *      card number. Lines that name no card are listed, never imported. Also
 *      the open operator `loops/` to-dos (listed only, never imported on their
 *      own) and the "Knowledge base update" example loop.
 *   2. {@link raiseLoopImport} — creates the Knowledge base update loop (the
 *      FIRST loop: 902177 + 902180–902191 + the calls-and-recordings card, owned
 *      by Operation Kit Dev, requester the person, origin card 902177), then a
 *      loop for the import itself whose timeline carries the full numbered
 *      list, and raises ONE decision on it. The proposal is frozen in
 *      `loop_import_runs`, so what the person approves is what the apply makes.
 *   3. {@link applyLoopImport} — runs when the person answers that decision
 *      (`maybeApplyLoopImport`, called by the decide route). Creates the chosen
 *      loops with `origin_kind = import`, `origin_ref = import:<path>#L<n>`.
 *
 * Vault files are only ever READ here (lstat + realpath containment, no
 * symlinks): nothing is edited, moved or deleted, and the event log keeps every
 * old `note.open_loop` row. The old `services/loops.ts` reader is deliberately
 * not used: its list call migrates (rewrites) files, and card 9 deletes it.
 *
 * Choosing in the ONE decision (a decision has at most four options, so the
 * per-line pick is by number):
 *   A           import every proposed loop (P1…Pn); M numbers named in the note
 *               also start a loop for those old to-dos
 *   B           import every proposed loop AND start a loop for every old to-do
 *   own answer  exactly the P / M numbers the answer names ("P1 P3 M2")
 *   deny        import nothing (the two loops made at raise time stay)
 */
import fs from 'node:fs'
import path from 'node:path'
import type Database from 'better-sqlite3'
import { clip, DENY_CHOICE, OWN_ANSWER_CHOICE, type DecisionOutcome, type DecisionView } from '@operationkit/shared'
import { formatLoopId, LOOP_UPDATE_MAX_CHARS } from '../../../../shared/loops.js'
import { initLoopImportSchema } from '../../db/schema/loops-import.js'
import { cardOwnerResolver, ownerHasSlug, type CardOwnerOptions } from '../bots/card-owner.js'
import { raiseDecision, setOutcome, getDecision } from '../decisions.js'
import { LoopError, loopsEnabled, getLoop, type LoopActor } from './core.js'
import { createLoop } from './create.js'
import { appendLoopEvent } from './events.js'
import { loopIdOfCard } from './cards.js'

type Db = Database.Database

// ── constants ──

export const IMPORT_JOB = 'loops-import'
const SYSTEM: LoopActor = { type: 'system', job: IMPORT_JOB }
export const OPEN_LOOPS_FILE_NAME = 'open-loops.md'
/** The operator vault tracker's folder (design §2.A). Listed, never imported on its own. */
export const OLD_LOOPS_WORKSPACE_DEFAULT = 'operator'
export const DEFAULT_IMPORT_OWNER = 'operation-kit-dev'

/** The design's example loop (§12.2), created first. Install-specific card numbers, by the design. */
export const KB_UPDATE_EXAMPLE = {
  title: 'Knowledge base update',
  parentCard: 902177,
  childCards: Array.from({ length: 12 }, (_, i) => 902180 + i), // 902180–902191
  ownerBot: 'operation-kit-dev',
  fallbackGoal:
    'The event-log memory in docs/design/EVENT-LOG-MEMORY.md is built: every card in this loop is done or cancelled, and the result can be seen live.',
} as const

const IMPORT_LOOP_TITLE = 'Move the old open-loops lists into loops'
const MAX_FILE_BYTES = 500_000
const LINE_TEXT_MAX = 600
const TIMELINE_LINE_MAX = 160
const TITLE_MAX = 200
const GOAL_MAX = 2000
const CONTEXT_MAX = 4000
const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/
const WS_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i
const CLOSED_HEADING = /\b(closed|done|archive[d]?|dropped)\b/i
const LIST_ITEM = /^\s*(?:\d+[.)]|[-*+])\s+(.+)$/
const NOT_A_CARD_BEFORE = /(?:\bPR|\bpull|\bissues?|\bpublic|\bpublic issue|\bpublic PR)\s*$/i

// ── shapes ──

export interface ImportLine {
  /** 1-based line number in the file. */
  line: number
  /** The line's text, trimmed (cut to LINE_TEXT_MAX). */
  text: string
  section: string | null
  /** `#N` tokens that are cards in this workspace. */
  cards: number[]
}

export interface ProposedLoop {
  /** P1, P2, … across the whole run. */
  key: string
  bot: string
  /** KB-relative path of the bot's open-loops file. */
  path: string
  root_card_id: number
  title: string
  goal: string
  context: string
  /** The bot's open owned cards in this group, not already in a loop. Children come along on apply. */
  card_ids: number[]
  lines: ImportLine[]
  origin_ref: string
  origin_excerpt: string | null
}

export interface BotProposal {
  bot: string
  path: string
  /** Null when the bot may own loops here; else why not (nothing is proposed for it). */
  refused: string | null
  open_owned_cards: number
  loops: ProposedLoop[]
  /** Open lines that name no card: listed, not imported. */
  lines_without_card: ImportLine[]
  /** Open lines whose cards are in no proposed group (all done, not this bot's, …): listed, not imported. */
  lines_without_group: ImportLine[]
  /** Lines whose cards are covered by the Knowledge base update loop or an existing loop. */
  lines_covered: Array<ImportLine & { loop: string }>
  /** Owned open cards already in a loop (left where they are). */
  cards_in_loops: Array<{ id: number; loop_id: number }>
}

export interface OldTodo {
  /** M1, M2, … */
  key: string
  path: string
  line: number
  title: string
  status: string
  party: string
  project: string
  due: string
}

export interface KbExamplePlan {
  /** Null = it can be made; else why not. */
  skipped: string | null
  existing_loop_id: number | null
  title: string
  goal: string
  owner_bot: string
  card_ids: number[]
  calls_card: { id: number | null; candidates: Array<{ id: number; title: string }>; reason: string }
}

export interface ImportProposal {
  version: 1
  workspace: string
  generated_at: string
  bots: BotProposal[]
  old_todos: OldTodo[]
  old_todos_path: string | null
  kb_example: KbExamplePlan
  totals: { bots: number; loops: number; cards: number; lines_without_card: number; old_todos: number }
}

export interface ImportBotDeps {
  installedBotSlugs: () => string[]
  botMayUseWorkspace: (slug: string, workspace: string) => boolean
}

export interface BuildProposalOptions {
  workspace: string
  kbRoot: string
  bots: ImportBotDeps
  /** A number, 'none', or undefined = detect (exactly one candidate is taken). */
  callsCard?: number | 'none'
  /** Folder of the old vault tracker; null = do not list it. */
  oldLoopsWorkspace?: string | null
  cardOwner?: CardOwnerOptions
  now?: Date
}

// ── small helpers ──

function hasColumn(db: Db, table: string, col: string): boolean {
  try {
    return (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).some(c => c.name === col)
  } catch {
    return false
  }
}

const clipLine = (s: string, max: number): string => clip(s, max, { collapseWhitespace: true })

/** Read a file inside the knowledge base: no symlink, contained by realpath, size-capped. Null = not readable. */
export function readKbFile(kbRoot: string, rel: string): string | null {
  try {
    const abs = path.join(kbRoot, rel)
    const st = fs.lstatSync(abs)
    if (!st.isFile() || st.isSymbolicLink() || st.size > MAX_FILE_BYTES) return null
    const realRoot = fs.realpathSync(kbRoot)
    const relReal = path.relative(realRoot, fs.realpathSync(abs))
    if (!relReal || relReal.startsWith('..') || path.isAbsolute(relReal)) return null
    return fs.readFileSync(abs, 'utf8')
  } catch {
    return null
  }
}

function listDir(kbRoot: string, rel: string): string[] {
  try {
    const abs = path.join(kbRoot, rel)
    const st = fs.lstatSync(abs)
    if (!st.isDirectory() || st.isSymbolicLink()) return []
    return fs.readdirSync(abs).sort()
  } catch {
    return []
  }
}

/** The open lines of an open-loops file: list items outside a Closed / Done section. */
export function parseOpenLines(text: string): Array<{ line: number; text: string; section: string | null }> {
  const out: Array<{ line: number; text: string; section: string | null }> = []
  let section: string | null = null
  let closed = false
  const lines = text.replace(/\r\n/g, '\n').split('\n')
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]
    const h = /^\s{0,3}#{1,6}\s+(.*)$/.exec(raw)
    if (h) {
      section = h[1].trim()
      closed = CLOSED_HEADING.test(section)
      continue
    }
    if (closed) continue
    const m = LIST_ITEM.exec(raw)
    if (!m) continue
    const body = m[1].trim()
    if (!body || /^~~.*~~$/.test(body)) continue
    out.push({ line: i + 1, text: clipLine(body, LINE_TEXT_MAX), section })
  }
  return out
}

/** `#N` tokens in a line, minus ones that read as a PR / issue number. */
export function cardTokens(text: string): number[] {
  const out: number[] = []
  const re = /(^|[^\w/#])#(\d{1,9})\b/g
  let m: RegExpExecArray | null
  while ((m = re.exec(text))) {
    const before = text.slice(Math.max(0, m.index - 16), m.index + m[1].length)
    if (NOT_A_CARD_BEFORE.test(before)) continue
    const n = Number(m[2])
    if (n > 0 && !out.includes(n)) out.push(n)
  }
  return out
}

interface CardRow {
  id: number
  title: string
  status: string
  parent_id: number | null
  owner_bot: string | null
  agent_context: string | null
  completion_goal: string | null
}

const OPEN = (s: string) => s !== 'done' && s !== 'cancelled'

function loadWorkspaceCards(db: Db, workspace: string): Map<number, CardRow> {
  const del = hasColumn(db, 'objectives', 'deleted_at') ? ' AND deleted_at IS NULL' : ''
  const goal = hasColumn(db, 'objectives', 'completion_goal') ? 'completion_goal' : 'NULL AS completion_goal'
  const owner = hasColumn(db, 'objectives', 'owner_bot') ? 'owner_bot' : 'NULL AS owner_bot'
  const rows = db.prepare(
    `SELECT id, title, status, parent_id, ${owner}, agent_context, ${goal} FROM objectives WHERE workspace = ?${del}`,
  ).all(workspace) as CardRow[]
  return new Map(rows.map(r => [r.id, r]))
}

/** The top parent inside this workspace (cycle-safe). */
function rootOf(cards: Map<number, CardRow>, id: number): number {
  const seen = new Set<number>()
  let cur = id
  for (;;) {
    seen.add(cur)
    const p = cards.get(cur)?.parent_id
    if (p == null || !cards.has(p) || seen.has(p)) return cur
    cur = p
  }
}

/** The card and all its descendants inside the workspace. */
function subtreeOf(cards: Map<number, CardRow>, id: number): Set<number> {
  const kids = new Map<number, number[]>()
  for (const c of cards.values()) if (c.parent_id != null) kids.set(c.parent_id, [...(kids.get(c.parent_id) ?? []), c.id])
  const out = new Set<number>()
  const stack = [id]
  while (stack.length) {
    const n = stack.pop() as number
    if (out.has(n) || !cards.has(n)) continue
    out.add(n)
    stack.push(...(kids.get(n) ?? []))
  }
  return out
}

// ── the KB example ──

function planKbExample(db: Db, workspace: string, cards: Map<number, CardRow>, callsCard: BuildProposalOptions['callsCard']): KbExamplePlan {
  const ex = KB_UPDATE_EXAMPLE
  const parent = cards.get(ex.parentCard)
  const existing = db.prepare("SELECT id FROM loops WHERE workspace = ? AND origin_ref = ? ORDER BY id LIMIT 1")
    .get(workspace, `card:${ex.parentCard}`) as { id: number } | undefined
  const base: KbExamplePlan = {
    skipped: null,
    existing_loop_id: existing?.id ?? null,
    title: ex.title,
    goal: clipLine(parent?.completion_goal?.trim() || ex.fallbackGoal, GOAL_MAX),
    owner_bot: ex.ownerBot,
    card_ids: [],
    calls_card: { id: null, candidates: [], reason: '' },
  }
  if (!parent) return { ...base, skipped: `card #${ex.parentCard} is not in workspace ${workspace}` }
  const named = new Set<number>([ex.parentCard, ...ex.childCards.filter(id => cards.has(id))])
  const tree = subtreeOf(cards, ex.parentCard)

  // The earlier calls-and-recordings card: given, or found by title (exactly one candidate).
  const candidates = [...cards.values()]
    .filter(c => c.id < ex.parentCard && !named.has(c.id) && !tree.has(c.id) && /\bcalls?\b/i.test(c.title) && /record|transcript/i.test(c.title))
    .sort((a, b) => b.id - a.id)
    .slice(0, 5)
    .map(c => ({ id: c.id, title: clipLine(c.title, 120) }))
  let calls: KbExamplePlan['calls_card']
  if (callsCard === 'none') calls = { id: null, candidates, reason: 'left out (--calls-card none)' }
  else if (typeof callsCard === 'number') {
    calls = cards.has(callsCard)
      ? { id: callsCard, candidates, reason: 'given' }
      : { id: null, candidates, reason: `card #${callsCard} is not in workspace ${workspace}` }
  } else if (candidates.length === 1) calls = { id: candidates[0].id, candidates, reason: 'found by title (one candidate)' }
  else calls = { id: null, candidates, reason: candidates.length ? `${candidates.length} candidates: pick one with --calls-card` : 'no candidate found by title: pass --calls-card <id> or --calls-card none' }
  if (calls.id != null) named.add(calls.id)
  return { ...base, card_ids: [...named].sort((a, b) => a - b), calls_card: calls }
}

/** Every card the KB loop will hold (named + their subtrees). */
function kbCoverage(cards: Map<number, CardRow>, plan: KbExamplePlan): Set<number> {
  const out = new Set<number>()
  if (plan.skipped) return out
  for (const id of plan.card_ids) for (const c of subtreeOf(cards, id)) out.add(c)
  return out
}

// ── the old operator to-dos ──

function frontmatter(raw: string): Record<string, string> {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(raw)
  const out: Record<string, string> = {}
  if (!m) return out
  for (const l of m[1].split(/\r?\n/)) {
    const kv = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(l)
    if (!kv) continue
    let v = kv[2].trim()
    if (v.startsWith('"')) { try { v = JSON.parse(v) } catch { v = v.replace(/^"|"$/g, '') } }
    else if (v.startsWith("'") && v.endsWith("'")) v = v.slice(1, -1)
    out[kv[1]] = String(v)
  }
  return out
}

/** Open to-dos of the old vault tracker (status not done / closed). Read only. */
export function listOldTodos(kbRoot: string, oldWorkspace: string): { path: string; todos: Omit<OldTodo, 'key'>[] } {
  const dir = `workspaces/${oldWorkspace}/loops`
  const todos: Omit<OldTodo, 'key'>[] = []
  if (!WS_RE.test(oldWorkspace)) return { path: dir, todos }
  for (const f of listDir(kbRoot, dir)) {
    if (!/^[A-Za-z0-9._-]+\.md$/.test(f)) continue
    const rel = `${dir}/${f}`
    const raw = readKbFile(kbRoot, rel)
    if (raw == null) continue
    const fm = frontmatter(raw)
    const status = (fm.status || 'queued').toLowerCase()
    if (status === 'done' || status === 'closed') continue
    const titleLine = raw.split(/\r?\n/).findIndex(l => /^title:/.test(l))
    todos.push({
      path: rel,
      line: titleLine >= 0 ? titleLine + 1 : 1,
      title: clipLine(fm.title || f.replace(/\.md$/, ''), TITLE_MAX),
      status,
      party: clipLine(fm.party || '', 80),
      project: clipLine(fm.project || '', 40),
      due: clipLine(fm.due || '', 20),
    })
  }
  return { path: dir, todos }
}

// ── 1. the dry run ──

export function buildImportProposal(db: Db, opts: BuildProposalOptions): ImportProposal {
  initLoopImportSchema(db)
  const workspace = String(opts.workspace ?? '').trim()
  if (!WS_RE.test(workspace)) throw new LoopError('invalid_input', 'workspace is required')
  const cards = loadWorkspaceCards(db, workspace)
  const kb = planKbExample(db, workspace, cards, opts.callsCard)
  const kbCards = kbCoverage(cards, kb)
  const kbLabel = kb.existing_loop_id != null ? formatLoopId(kb.existing_loop_id) : `the ${KB_UPDATE_EXAMPLE.title} loop`
  const owner = cardOwnerResolver(db, opts.cardOwner ?? {})
  const installed = new Set(opts.bots.installedBotSlugs().map(s => s.toLowerCase()))

  const bots: BotProposal[] = []
  let p = 0
  const botsDir = `workspaces/${workspace}/bots`
  for (const slug of listDir(opts.kbRoot, botsDir)) {
    const rel = `${botsDir}/${slug}/${OPEN_LOOPS_FILE_NAME}`
    const text = readKbFile(opts.kbRoot, rel)
    if (text == null) continue
    const bp: BotProposal = {
      bot: slug, path: rel, refused: null, open_owned_cards: 0, loops: [],
      lines_without_card: [], lines_without_group: [], lines_covered: [], cards_in_loops: [],
    }
    bots.push(bp)
    const lines: ImportLine[] = parseOpenLines(text).map(l => ({ ...l, cards: cardTokens(l.text).filter(id => cards.has(id)) }))
    if (!SLUG_RE.test(slug)) bp.refused = 'the folder name is not a bot chat slug'
    else if (!installed.has(slug)) bp.refused = `chat bot "${slug}" is not installed`
    else if (!opts.bots.botMayUseWorkspace(slug, workspace)) bp.refused = `${slug} may not work in ${workspace}`
    if (bp.refused) {
      // Nothing is proposed for it; every open line is still listed.
      for (const l of lines) (l.cards.length ? bp.lines_without_group : bp.lines_without_card).push(l)
      continue
    }

    // The bot's open owned cards, grouped by top parent.
    const groups = new Map<number, number[]>()
    for (const c of cards.values()) {
      if (!OPEN(c.status) || !ownerHasSlug(owner(c), slug)) continue
      bp.open_owned_cards++
      if (kbCards.has(c.id)) continue
      const inLoop = loopIdOfCard(db, c.id)
      if (inLoop != null) { bp.cards_in_loops.push({ id: c.id, loop_id: inLoop }); continue }
      const root = rootOf(cards, c.id)
      groups.set(root, [...(groups.get(root) ?? []), c.id])
    }

    // Lines → groups, by the top parent of each card they name.
    const linesOf = new Map<number, ImportLine[]>()
    for (const l of lines) {
      if (!l.cards.length) { bp.lines_without_card.push(l); continue }
      const roots = [...new Set(l.cards.map(id => rootOf(cards, id)))]
      const hit = roots.filter(r => groups.has(r))
      if (hit.length) { for (const r of hit) linesOf.set(r, [...(linesOf.get(r) ?? []), l]); continue }
      if (l.cards.some(id => kbCards.has(id))) { bp.lines_covered.push({ ...l, loop: kbLabel }); continue }
      const inLoop = l.cards.map(id => loopIdOfCard(db, id)).find(x => x != null)
      if (inLoop != null) { bp.lines_covered.push({ ...l, loop: formatLoopId(inLoop) }); continue }
      bp.lines_without_group.push(l)
    }

    for (const root of [...groups.keys()].sort((a, b) => a - b)) {
      const ids = (groups.get(root) ?? []).sort((a, b) => a - b)
      const rc = cards.get(root) as CardRow
      const ls = linesOf.get(root) ?? []
      const title = clipLine(rc.title || `Card #${root}`, TITLE_MAX)
      const first = ls[0]
      const context = clipLine(
        [`Imported from ${rel}.`, ...(ls.length ? ['Open lines there:', ...ls.map(l => `L${l.line}: ${l.text}`)] : ['No line in the list named these cards.'])].join('\n'),
        CONTEXT_MAX,
      )
      bp.loops.push({
        key: `P${++p}`,
        bot: slug,
        path: rel,
        root_card_id: root,
        title,
        goal: clipLine(rc.completion_goal?.trim() || `Card #${root} is done: ${title}`, GOAL_MAX),
        context,
        card_ids: ids,
        lines: ls,
        origin_ref: first ? `import:${rel}#L${first.line}` : `import:${rel}`,
        origin_excerpt: first ? first.text.slice(0, 1000) : null,
      })
    }
  }

  let old: { path: string; todos: Omit<OldTodo, 'key'>[] } = { path: '', todos: [] }
  if (opts.oldLoopsWorkspace) old = listOldTodos(opts.kbRoot, opts.oldLoopsWorkspace)
  const oldTodos = old.todos.map((t, i) => ({ key: `M${i + 1}`, ...t }))
  const loops = bots.flatMap(b => b.loops)
  return {
    version: 1,
    workspace,
    generated_at: (opts.now ?? new Date()).toISOString(),
    bots,
    old_todos: oldTodos,
    old_todos_path: opts.oldLoopsWorkspace ? old.path : null,
    kb_example: kb,
    totals: {
      bots: bots.length,
      loops: loops.length,
      cards: loops.reduce((n, l) => n + l.card_ids.length, 0),
      lines_without_card: bots.reduce((n, b) => n + b.lines_without_card.length, 0),
      old_todos: oldTodos.length,
    },
  }
}

// ── rendering (dry run output and the import loop's timeline) ──

/** The numbered list as plain lines: what the person reads before deciding. */
export function proposalLines(p: ImportProposal): string[] {
  const out: string[] = []
  const kb = p.kb_example
  out.push(kb.skipped
    ? `Knowledge base update loop: not made (${kb.skipped}).`
    : `Knowledge base update loop${kb.existing_loop_id != null ? ` (${formatLoopId(kb.existing_loop_id)}, already made)` : ''}: owner ${kb.owner_bot}; cards ${kb.card_ids.map(id => `#${id}`).join(', ')} and their children. Calls card: ${kb.calls_card.id != null ? `#${kb.calls_card.id}` : 'none'} (${kb.calls_card.reason}).`)
  for (const b of p.bots) {
    out.push(`Bot ${b.bot} (${b.path}): ${b.refused ? `not imported: ${b.refused}` : `${b.open_owned_cards} open owned cards, ${b.loops.length} proposed loops`}.`)
    for (const l of b.loops) {
      out.push(`${l.key} · ${clipLine(l.title, 90)} · cards ${l.card_ids.map(id => `#${id}`).join(' ')}${l.lines.length ? ` · lines ${l.lines.map(x => `L${x.line}`).join(' ')}` : ' · no line names it'}`)
    }
    for (const l of b.lines_covered) out.push(`  L${l.line} already covered by ${l.loop}: ${clipLine(l.text, TIMELINE_LINE_MAX)}`)
    for (const l of b.lines_without_group) out.push(`  L${l.line} names cards with no open card of this bot (not imported): ${clipLine(l.text, TIMELINE_LINE_MAX)}`)
    for (const l of b.lines_without_card) out.push(`  L${l.line} names no card (not imported): ${clipLine(l.text, TIMELINE_LINE_MAX)}`)
  }
  if (p.old_todos_path != null) {
    out.push(`Old to-dos in ${p.old_todos_path} (not imported; answer with the M number to start a loop for one): ${p.old_todos.length} open.`)
    for (const t of p.old_todos) {
      const extra = [t.party && `with ${t.party}`, t.project && `project ${t.project}`, t.due && `due ${t.due}`].filter(Boolean).join(', ')
      out.push(`${t.key} · ${clipLine(t.title, 100)}${extra ? ` (${extra})` : ''} · start a loop for this: answer ${t.key}`)
    }
  }
  return out
}

/** Split lines into update bodies of at most LOOP_UPDATE_MAX_CHARS, never mid-line. */
export function chunkLines(lines: string[], max = LOOP_UPDATE_MAX_CHARS): string[] {
  const out: string[] = []
  let cur = ''
  for (const raw of lines) {
    const l = raw.length > max ? `${raw.slice(0, max - 1)}…` : raw
    if (cur && cur.length + 1 + l.length > max) { out.push(cur); cur = '' }
    cur = cur ? `${cur}\n${l}` : l
  }
  if (cur) out.push(cur)
  return out
}

// ── 2. raise ──

export interface RaiseImportOptions extends BuildProposalOptions {
  /** The bot that owns the import loop and answers questions on the decision. */
  ownerBot?: string
  /** The person who asked (Operator on this install). Requester of the KB loop and every imported loop. */
  requestedByUserId: number
  /** The import card (card 8). Its number is the import loop's origin when it is in this workspace. */
  originCard?: number | null
}

export type RaiseImportResult =
  | { ok: true; run_id: number; reused: boolean; kb_loop_id: number | null; import_loop_id: number; decision_id: number; proposal: ImportProposal }
  | { ok: false; code: 'loops_disabled' | 'calls_card_unresolved' | 'nothing_to_import' | 'invalid_input' | 'decision_refused'; error: string; proposal?: ImportProposal }

interface RunRow {
  id: number
  workspace: string
  owner_bot: string
  requested_by_user_id: number | null
  import_loop_id: number | null
  kb_loop_id: number | null
  decision_id: number | null
  state: 'proposed' | 'applied' | 'declined' | 'failed'
  proposal_json: string
  result_json: string | null
}

function openRun(db: Db, workspace: string): RunRow | null {
  return (db.prepare("SELECT * FROM loop_import_runs WHERE workspace = ? AND state = 'proposed' ORDER BY id DESC LIMIT 1").get(workspace) as RunRow | undefined) ?? null
}

/** Cards from `ids` that are still in the workspace and not in any loop. */
function freeCards(db: Db, workspace: string, ids: number[]): number[] {
  const inWs = db.prepare('SELECT 1 FROM objectives WHERE id = ? AND workspace = ?')
  return ids.filter(id => inWs.get(id, workspace) && loopIdOfCard(db, id) == null)
}

function briefing(p: ImportProposal, importLoopId: number) {
  const P = p.totals.loops
  const M = p.totals.old_todos
  const loopRef = formatLoopId(importLoopId)
  const context = clipLine(
    `Loops replace the bots' old open-loops lists. I read ${p.totals.bots} list(s) in ${p.workspace}: ${P} proposed loop(s) holding ${p.totals.cards} open card(s), ` +
    `and ${p.totals.lines_without_card} line(s) that name no card (listed, not imported). ` +
    (p.old_todos_path != null ? `${M} old to-do(s) from ${p.old_todos_path} are listed as M numbers and are not imported unless you name them. ` : '') +
    `The numbered list (P and M) is on ${loopRef}. Nothing in the vault is changed.`,
    700,
  )
  return {
    context,
    question: `Create the ${P} proposed loop(s) from the old open-loops lists?`,
    options: [
      {
        key: 'A',
        label: `Create the ${P} proposed loop(s)`,
        pros: ['Every open card a bot owns ends up in a loop', 'The old lists stay in the vault as history'],
        cons: ['Each loop starts with its top card\'s title and goal; the bot may rename it'],
        next: `The server creates them at once and posts what it made on ${loopRef}. To also start a loop for an old to-do, add its M number in a note (e.g. M2 M5).`,
      },
      {
        key: 'B',
        label: `Create them and start a loop for every old to-do (${M})`,
        pros: ['Nothing from the old tracker is left out'],
        cons: ['Personal to-dos with no card become bot-owned loops'],
        next: `The server creates the ${P} loop(s) plus ${M} more and posts the list on ${loopRef}.`,
      },
    ],
    recommended: 'A',
    recommended_why: 'The old to-dos are personal and have no cards; pick the few worth a loop by number. To pick exactly, answer in your own words with the numbers, e.g. "P1 P3 M2".',
  }
}

export function raiseLoopImport(db: Db, opts: RaiseImportOptions): RaiseImportResult {
  initLoopImportSchema(db)
  if (!loopsEnabled(db)) {
    return { ok: false, code: 'loops_disabled', error: 'Loops are switched off (settings.loops_enabled is not 1). Run the dry run, or turn loops on after the loop UI is deployed.' }
  }
  const ownerBot = (opts.ownerBot ?? DEFAULT_IMPORT_OWNER).trim()
  if (!SLUG_RE.test(ownerBot)) return { ok: false, code: 'invalid_input', error: 'owner bot must be a chat slug' }
  if (!Number.isInteger(opts.requestedByUserId) || opts.requestedByUserId <= 0) return { ok: false, code: 'invalid_input', error: 'the requester (a user id) is required' }
  let existing = openRun(db, opts.workspace)
  if (existing) {
    // A run whose decision is no longer open (withdrawn when its loop was dropped) no longer blocks a new one.
    const d = existing.decision_id != null ? getDecision(db, existing.decision_id) : null
    if (!d || d.state !== 'open') {
      db.prepare("UPDATE loop_import_runs SET state = 'failed', result_json = ?, decided_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ? AND state = 'proposed'")
        .run(JSON.stringify({ error: `decision ${d ? d.state : 'missing'}` }), existing.id)
      existing = null
    }
  }
  if (existing) {
    return {
      ok: true, run_id: existing.id, reused: true, kb_loop_id: existing.kb_loop_id, import_loop_id: existing.import_loop_id as number,
      decision_id: existing.decision_id as number, proposal: JSON.parse(existing.proposal_json) as ImportProposal,
    }
  }
  const proposal = buildImportProposal(db, opts)
  const kb = proposal.kb_example
  if (!kb.skipped && kb.existing_loop_id == null && kb.calls_card.id == null && opts.callsCard !== 'none') {
    return { ok: false, code: 'calls_card_unresolved', error: `The calls-and-recordings card for the Knowledge base update loop is not known: ${kb.calls_card.reason}.`, proposal }
  }
  if (proposal.totals.loops === 0 && proposal.totals.old_todos === 0) {
    return { ok: false, code: 'nothing_to_import', error: 'Nothing to import: no proposed loop and no old to-do.', proposal }
  }

  return db.transaction((): RaiseImportResult => {
    // The Knowledge base update loop comes FIRST (design §12.2).
    let kbLoopId = kb.existing_loop_id
    if (!kb.skipped && kbLoopId == null) {
      const src = db.prepare('SELECT title FROM objectives WHERE id = ?').get(KB_UPDATE_EXAMPLE.parentCard) as { title: string } | undefined
      const ids = freeCards(db, proposal.workspace, kb.card_ids)
      kbLoopId = createLoop(db, {
        actor: SYSTEM,
        workspace: proposal.workspace,
        title: kb.title,
        goal: kb.goal,
        context: `The memory redesign (card #${KB_UPDATE_EXAMPLE.parentCard}) and its child cards, plus the earlier calls-and-recordings card. Made by the loop import (docs/design/LOOPS.md §12.2).`,
        ownerBot: kb.owner_bot,
        requestedByUserId: opts.requestedByUserId,
        originKind: 'card',
        originRef: `card:${KB_UPDATE_EXAMPLE.parentCard}`,
        originExcerpt: src?.title ?? null,
        cardIds: ids.length ? ids : undefined,
        includeChildren: true,
        eventMeta: { import: true },
      }).loop.id
    }

    // The import itself is work with one goal: tracked as a loop, and the ONE decision sits on it.
    const origin = opts.originCard != null
      ? db.prepare('SELECT id, title FROM objectives WHERE id = ? AND workspace = ?').get(opts.originCard, proposal.workspace) as { id: number; title: string } | undefined
      : undefined
    const importLoop = createLoop(db, {
      actor: SYSTEM,
      workspace: proposal.workspace,
      title: IMPORT_LOOP_TITLE,
      goal: `Every open line of the old open-loops lists in ${proposal.workspace} is in a loop or listed as left out, and the list was decided in one decision.`,
      context: 'The dry run grouped each bot\'s open owned cards by their top parent (one proposed loop per group, P numbers) and matched the list lines by card number. Lines that name no card are listed, not imported. Old operator to-dos are listed as M numbers and are imported only when picked. Vault files are never edited.',
      ownerBot,
      requestedByUserId: opts.requestedByUserId,
      originKind: origin ? 'card' : 'manual',
      originRef: origin ? `card:${origin.id}` : `cli:${IMPORT_JOB}`,
      originExcerpt: origin?.title ?? null,
      eventMeta: { import: true },
    }).loop
    for (const body of chunkLines(proposalLines(proposal))) {
      appendLoopEvent(db, { loopId: importLoop.id, actor: SYSTEM, kind: 'update', body, meta: { import_list: true } })
    }
    const raised = raiseDecision(db, {
      loop_id: importLoop.id,
      workspace: proposal.workspace,
      source: 'bot',
      agent_slug: ownerBot,
      actor: SYSTEM,
      briefing: briefing(proposal, importLoop.id),
      // obj 902656: the import approval is the person's call by construction.
      skipPolicy: true,
    })
    if (!raised.ok) throw new LoopError('invalid_input', `decision refused: ${raised.errors.join('; ')}`)
    const run = db.prepare(
      `INSERT INTO loop_import_runs (workspace, owner_bot, requested_by_user_id, import_loop_id, kb_loop_id, decision_id, proposal_json)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(proposal.workspace, ownerBot, opts.requestedByUserId, importLoop.id, kbLoopId, raised.decision.id, JSON.stringify(proposal))
    return {
      ok: true, run_id: Number(run.lastInsertRowid), reused: false, kb_loop_id: kbLoopId, import_loop_id: importLoop.id,
      decision_id: raised.decision.id, proposal,
    }
  })()
}

// ── 3. apply ──

export interface ImportSelection {
  loops: string[]
  todos: string[]
}

/** P / M numbers named in free text ("P1, p3 and M2"). */
export function namedKeys(text: string | null | undefined): ImportSelection {
  const out: ImportSelection = { loops: [], todos: [] }
  const re = /\b([PpMm])\s?-?(\d{1,4})\b/g
  let m: RegExpExecArray | null
  while ((m = re.exec(text ?? ''))) {
    const key = `${m[1].toUpperCase()}${Number(m[2])}`
    const list = key.startsWith('P') ? out.loops : out.todos
    if (!list.includes(key)) list.push(key)
  }
  return out
}

/** What a decided choice selects from the frozen proposal. */
export function selectionFor(p: ImportProposal, chosen: string | null, note: string | null): ImportSelection {
  const allP = p.bots.flatMap(b => b.loops.map(l => l.key))
  const allM = p.old_todos.map(t => t.key)
  const named = namedKeys(note)
  const keepP = (keys: string[]) => keys.filter(k => allP.includes(k))
  const keepM = (keys: string[]) => keys.filter(k => allM.includes(k))
  if (chosen === 'A') return { loops: allP, todos: keepM(named.todos) }
  if (chosen === 'B') return { loops: allP, todos: allM }
  if (chosen === OWN_ANSWER_CHOICE) return { loops: keepP(named.loops), todos: keepM(named.todos) }
  return { loops: [], todos: [] } // deny, or anything else
}

export interface ImportApplyResult {
  run_id: number
  state: 'applied' | 'declined' | 'failed'
  created: Array<{ key: string; loop_id: number; cards: number[] }>
  skipped: Array<{ key: string; reason: string }>
  text: string
}

function getRun(db: Db, id: number): RunRow | null {
  return (db.prepare('SELECT * FROM loop_import_runs WHERE id = ?').get(id) as RunRow | undefined) ?? null
}

/** Create the chosen loops. Runs once per run (state guard). */
export function applyLoopImport(db: Db, runId: number, decision: Pick<DecisionView, 'id' | 'chosen' | 'decision_note'>, by: { userId: number | null }): ImportApplyResult {
  initLoopImportSchema(db)
  const run = getRun(db, runId)
  if (!run) throw new LoopError('not_found', `import run ${runId} not found`)
  if (run.state !== 'proposed') {
    const prev = run.result_json ? JSON.parse(run.result_json) as ImportApplyResult : null
    return prev ?? { run_id: run.id, state: run.state === 'applied' ? 'applied' : run.state, created: [], skipped: [], text: `This import was already ${run.state}.` } as ImportApplyResult
  }
  const proposal = JSON.parse(run.proposal_json) as ImportProposal
  const importRef = run.import_loop_id != null ? formatLoopId(run.import_loop_id) : 'the import loop'
  const finish = (res: Omit<ImportApplyResult, 'run_id'>): ImportApplyResult => {
    const out = { run_id: run.id, ...res }
    db.prepare("UPDATE loop_import_runs SET state = ?, result_json = ?, decided_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ? AND state = 'proposed'")
      .run(out.state, JSON.stringify(out), run.id)
    const importLoop = run.import_loop_id != null ? getLoop(db, run.import_loop_id) : null
    if (importLoop && (importLoop.state === 'open' || importLoop.state === 'review')) {
      const lines = [out.text, ...out.created.map(c => `${c.key} → ${formatLoopId(c.loop_id)}${c.cards.length ? ` (cards ${c.cards.map(id => `#${id}`).join(' ')})` : ''}`), ...out.skipped.map(s => `${s.key} not made: ${s.reason}`)]
      for (const body of chunkLines(lines)) appendLoopEvent(db, { loopId: importLoop.id, actor: SYSTEM, kind: 'update', body, decisionId: decision.id, meta: { import_result: out.state } })
    }
    return out
  }
  if (!loopsEnabled(db)) return finish({ state: 'failed', created: [], skipped: [], text: 'Nothing was imported: loops are switched off.' })

  const sel = selectionFor(proposal, decision.chosen, decision.decision_note)
  if (!sel.loops.length && !sel.todos.length) {
    return finish({
      state: 'declined', created: [], skipped: [],
      text: decision.chosen === DENY_CHOICE ? 'Nothing was imported, as you chose.' : 'Your answer named no P or M number, so nothing was imported.',
    })
  }
  const requester = run.requested_by_user_id ?? by.userId ?? null
  const created: ImportApplyResult['created'] = []
  const skipped: ImportApplyResult['skipped'] = []

  return db.transaction((): ImportApplyResult => {
    for (const pl of proposal.bots.flatMap(b => b.loops)) {
      if (!sel.loops.includes(pl.key)) continue
      const ids = freeCards(db, proposal.workspace, pl.card_ids)
      if (!ids.length) { skipped.push({ key: pl.key, reason: 'its cards are gone or already in a loop' }); continue }
      try {
        const r = createLoop(db, {
          actor: SYSTEM, workspace: proposal.workspace, title: pl.title, goal: pl.goal, context: pl.context,
          ownerBot: pl.bot, requestedByUserId: requester, originKind: 'import', originRef: pl.origin_ref,
          originExcerpt: pl.origin_excerpt, cardIds: ids, includeChildren: true,
          eventMeta: { import_run: run.id, import_key: pl.key },
        })
        created.push({ key: pl.key, loop_id: r.loop.id, cards: ids })
      } catch (e) {
        if (!(e instanceof LoopError)) throw e
        skipped.push({ key: pl.key, reason: e.message })
      }
    }
    for (const t of proposal.old_todos) {
      if (!sel.todos.includes(t.key)) continue
      const extra = [t.party && `With: ${t.party}.`, t.project && `Project: ${t.project}.`, t.due && `Due: ${t.due}.`].filter(Boolean).join(' ')
      try {
        const r = createLoop(db, {
          actor: SYSTEM, workspace: proposal.workspace, title: t.title, goal: `Done: ${t.title}`,
          context: `Old to-do from ${t.path} (status ${t.status}). ${extra}`.trim(),
          ownerBot: run.owner_bot, requestedByUserId: requester, originKind: 'import', originRef: `import:${t.path}#L${t.line}`,
          originExcerpt: t.title, eventMeta: { import_run: run.id, import_key: t.key },
        })
        created.push({ key: t.key, loop_id: r.loop.id, cards: [] })
      } catch (e) {
        if (!(e instanceof LoopError)) throw e
        skipped.push({ key: t.key, reason: e.message })
      }
    }
    const made = created.map(c => formatLoopId(c.loop_id))
    const text = created.length
      ? `Created ${created.length} loop(s): ${made.join(', ')}.${skipped.length ? ` ${skipped.length} not made (see ${importRef}).` : ''} The old lists stay in the vault unchanged.`
      : `No loop was created: ${skipped.length} item(s) could not be made (see ${importRef}).`
    return finish({ state: created.length ? 'applied' : 'failed', created, skipped, text })
  })()
}

/**
 * The decide route's hook: when the decision is a loop-import decision, apply
 * it here instead of the normal apply path (there is no card to restart and the
 * owner bot is not asked to do it by hand). Null = not an import decision.
 */
export function maybeApplyLoopImport(
  db: Db,
  decision: DecisionView,
  by: { userId: number | null },
): { outcome: DecisionOutcome; outcome_text: string; decision: DecisionView; objective: null } | null {
  if (decision.objective_id != null || decision.loop_id == null || decision.state !== 'decided') return null
  initLoopImportSchema(db)
  const run = db.prepare('SELECT id FROM loop_import_runs WHERE decision_id = ? ORDER BY id DESC LIMIT 1').get(decision.id) as { id: number } | undefined
  if (!run) return null
  let res: ImportApplyResult
  try {
    res = applyLoopImport(db, run.id, decision, by)
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    db.prepare("UPDATE loop_import_runs SET state = 'failed', result_json = ?, decided_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ? AND state = 'proposed'")
      .run(JSON.stringify({ error: msg.slice(0, 300) }), run.id)
    res = { run_id: run.id, state: 'failed', created: [], skipped: [], text: `The import failed: ${msg.slice(0, 200)}` }
  }
  const outcome: DecisionOutcome = res.state === 'failed' ? 'failed' : 'recorded'
  const updated = setOutcome(db, decision.id, outcome, res.text)
  try {
    appendLoopEvent(db, {
      loopId: decision.loop_id,
      actor: by.userId != null ? { type: 'person', userId: by.userId } : SYSTEM,
      kind: 'decision_answered',
      body: res.text,
      decisionId: decision.id,
      meta: { outcome, chosen: decision.chosen, scope: 'loop', import_run: run.id },
    })
  } catch { /* the loop may be gone; the decision row still says what happened */ }
  return { outcome, outcome_text: res.text, decision: getDecision(db, updated.id) ?? updated, objective: null }
}
