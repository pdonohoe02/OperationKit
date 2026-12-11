/**
 * Knowledge-base confinement, search, read/write, wiki answer filing,
 * knowledge-gap flags and image attachment tools for chat agents.
 */
import fs from 'fs'
import path from 'path'
import { getDb } from '../../db/index.js'
import { validateKbFlagInput } from '@operationkit/shared'
import { workspaceKbRoot } from '../doc-ingest/kb-paths.js'
import { ingestEnabled } from '../doc-ingest/service.js'
import { checkAndFileAnswer, fileAnswer, type FiledAnswer } from '../kb-wiki/answers.js'
import { wikiLlm } from '../kb-wiki/llm.js'
import { heldAnswerReleaseRefusal, isHeldAnswerText } from '../../lib/kb-answer-hold.js'
import { validateKbFrontmatter } from '../../lib/kb-frontmatter.js'
import { contentForKbWrite } from '../memory-log/bot-memory-redact.js'
import { fileKbFlag } from '../kb-wiki/flags.js'
import { botWorkspaceAllowlist } from './bot-workspaces.js'
import { containedIn, realpathOrNull, resolveVaultPath, workspaceScopeRoots } from '../../lib/kb-workspace-scope.js'
import { searchKnowledgeBase } from '../kb-semantic/search.js'
import { noteKbChanged } from '../kb-semantic/service.js'
import { ArtifactError, readArtifactImage } from '../live-artifacts.js'
import { ImageRejected, MAX_IMAGE_BYTES, parseIncomingImages, validateImageBytes, type IncomingImage } from './attachments.js'
import { offsetArg, pageNote, pageText } from './text-page.js'
import { recordSkillLoad } from '../skill-usage-record.js'
import { skillFromPath } from '../../lib/skill-load-match.js'
import { boardUser, getBoardCard, visibleWorkspaces } from './board-read-tools.js'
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

const TEXT_EXT = new Set(['.md', '.txt', '.csv', '.json', '.yaml', '.yml'])
const WRITE_EXT = new Set(['.md', '.txt', '.csv'])
const MAX_WRITE_BYTES = 200_000

// ── knowledge-folder confinement ──

function realOrParent(p: string): string {
  // Resolve symlinks on the longest existing prefix, then re-append the rest.
  let cur = p
  const tail: string[] = []
  for (;;) {
    try {
      return path.join(fs.realpathSync(cur), ...tail.reverse())
    } catch {
      const parent = path.dirname(cur)
      if (parent === cur) return p
      tail.push(path.basename(cur))
      cur = parent
    }
  }
}

function inside(child: string, parent: string): boolean {
  const rel = path.relative(parent, child)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

/** Resolve a model-supplied path; throws unless it is inside an allowed folder. */
export function resolveKnowledgePath(ctx: Pick<ToolContext, 'kbRoot' | 'agent'> & { userId?: number; workspace?: string }, raw: string): { abs: string; rel: string } {
  if (ctx.agent.knowledge_folders.length === 0) throw new ToolUseError('This agent has no knowledge folders.')
  const cleaned = String(raw ?? '').trim().replace(/\\/g, '/').replace(/^\/+/, '')
  if (!cleaned) throw new ToolUseError('A path is required.')
  const root = realOrParent(path.resolve(ctx.kbRoot))
  const allowedAt = (p: string) => ctx.agent.knowledge_folders.some(f => inside(p, realOrParent(path.resolve(root, f))))
  let abs = realOrParent(path.resolve(root, cleaned))
  // obj 900948: on a workspaces/<ws>/ knowledge base, short paths resolve inside THIS chat's workspace folder.
  if (!allowedAt(abs) && ctx.workspace && !cleaned.startsWith('workspaces/')) {
    const aliased = realOrParent(path.resolve(root, 'workspaces', ctx.workspace, cleaned))
    if (inside(aliased, root) && allowedAt(aliased)) abs = aliased
  }
  const allowed = allowedAt(abs)
  if (!inside(abs, root) || !allowed) {
    throw new ToolUseError(`"${cleaned}" is outside this agent's knowledge folders (${ctx.agent.knowledge_folders.join(', ')}).`)
  }
  const rel = path.relative(root, abs).split(path.sep).join('/')
  const denied = kbWorkspaceGuard(ctx).deniedWorkspace(abs)
  if (denied) throw new ToolUseError(`"${rel}" is in the ${denied} workspace, which ${ctx.agent.name || ctx.agent.slug} has no access to.`)
  return { abs, rel }
}

/**
 * The workspace wall on knowledge paths (obj 900797). A path inside a workspace
 * the bot (or person, when userId is given) cannot access is refused.
 */
export function kbWorkspaceGuard(ctx: Pick<ToolContext, 'kbRoot' | 'agent'> & { userId?: number }): { deniedWorkspace: (abs: string) => string | null } {
  const botAllow = botWorkspaceAllowlist(ctx.agent.slug)
  if (botAllow === null && ctx.userId === undefined) return { deniedWorkspace: () => null }
  const db = getDb()
  let allow = botAllow ?? []
  if (ctx.userId !== undefined) {
    const user = boardUser({ userId: ctx.userId, agent: ctx.agent })
    allow = user ? visibleWorkspaces(user) : []
  }
  let rows: { slug: string; vault_path: string | null }[] = []
  try {
    rows = db.prepare('SELECT slug, vault_path FROM workspaces').all() as { slug: string; vault_path: string | null }[]
  } catch {
    rows = (db.prepare('SELECT slug FROM workspaces').all() as { slug: string }[]).map(r => ({ ...r, vault_path: null }))
  }
  const kb = realpathOrNull(ctx.kbRoot) ?? path.resolve(ctx.kbRoot)
  const roots: { slug: string; root: string; allowed: boolean }[] = []
  for (const r of rows) {
    const scope = workspaceScopeRoots(r.slug, ctx.kbRoot)
    const granted = allow.includes(r.slug)
    for (const root of new Set(scope)) {
      if (containedIn(kb, root)) continue
      roots.push({ slug: r.slug, root, allowed: granted })
    }
    if (r.vault_path && !r.vault_path.includes('\0')) {
      const raw = resolveVaultPath(r.vault_path)
      if (!scope.includes(raw) && !containedIn(kb, raw)) roots.push({ slug: r.slug, root: raw, allowed: false })
    }
  }
  return {
    deniedWorkspace(abs: string): string | null {
      const real = realpathOrNull(abs) ?? path.resolve(abs)
      let best: { len: number; allowed: boolean; slug: string } | null = null
      for (const r of roots) {
        if (real !== r.root && !real.startsWith(r.root + path.sep)) continue
        if (!best || r.root.length > best.len) best = { len: r.root.length, allowed: r.allowed, slug: r.slug }
        else if (r.root.length === best.len && r.allowed) best.allowed = true
      }
      return best && !best.allowed ? best.slug : null
    },
  }
}

/**
 * The error a bot sees when a knowledge path is missing (obj 900745): names the
 * next step using only the tools THIS agent has.
 */
export function missingPathError(ctx: Pick<ToolContext, 'agent'>, kind: 'File' | 'Folder', rel: string): ToolUseError {
  const tools = new Set(effectiveTools(ctx.agent))
  const next: string[] = []
  if (tools.has('list_folders')) next.push('call list_folders (no path) to see which folders and files exist')
  if (tools.has('search')) next.push('search the knowledge folders for the topic')
  const board = ['board_briefing', 'list_objectives'].filter(t => tools.has(t))
  if (board.length) next.push(`use ${board.join(' or ')} to read the board cards`)
  const hint = next.length
    ? ` That is normal for a note nobody has written yet, so do not stop or tell the person you have nothing: ${next.join(', ')}, and answer from what you find.`
    : ''
  return new ToolUseError(`${kind} "${rel}" does not exist.${hint}`)
}

/** attach_image's "kb" source: the same 5 MB cap a pasted chat image gets, checked before reading. */
function readImageFileCapped(abs: string): Buffer {
  let st: fs.Stats
  try { st = fs.statSync(abs) } catch { throw new ToolUseError('That image could not be found.') }
  if (!st.isFile()) throw new ToolUseError('That path is not a file.')
  if (st.size > MAX_IMAGE_BYTES) throw new ToolUseError('That image is too big (5 MB max).')
  try { return fs.readFileSync(abs) } catch { throw new ToolUseError('That image could not be read.') }
}

/** The label under an attach_image "card_artifact" thumbnail: the file name, not the whole card path. */
function cleanArtifactName(relPath: string): string {
  return relPath.split('/').pop() || 'screenshot.png'
}

function walk(dir: string, out: string[], cap: number): void {
  if (out.length >= cap) return
  let entries: fs.Dirent[] = []
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const e of entries) {
    if (e.name.startsWith('.')) continue
    const p = path.join(dir, e.name)
    if (e.isDirectory()) walk(p, out, cap)
    else if (e.isFile() && TEXT_EXT.has(path.extname(e.name).toLowerCase())) out.push(p)
    if (out.length >= cap) return
  }
}

/** obj 900951: the one-line message a model gets when the search index throws. */
function searchIndexUnavailable(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err ?? '')
  const reason = raw.replace(/\s+/g, ' ').trim().slice(0, 200) || 'unknown error'
  return `search index unavailable: ${reason}`
}

/**
 * obj 900816: hybrid (keyword + semantic) search confined to THIS bot's knowledge
 * folders and granted workspaces — the same two walls the word search applies.
 */
async function hybridKnowledgeSearch(ctx: ToolContext, q: string, mode: 'hybrid' | 'semantic') {
  const root = path.resolve(ctx.kbRoot)
  const folders = ctx.agent.knowledge_folders.map(f => path.resolve(root, f))
  const guard = kbWorkspaceGuard(ctx)
  const allow = (file: string) => folders.some(f => containedIn(file, f)) && !guard.deniedWorkspace(file)
  let found: Awaited<ReturnType<typeof searchKnowledgeBase>>
  try {
    found = await searchKnowledgeBase(q, { mode, limit: 8, allow, root })
  } catch (err) {
    return { results: [], index_error: searchIndexUnavailable(err) }
  }
  return {
    results: found.results.map(h => ({
      path: path.relative(root, h.path).split(path.sep).join('/'),
      score: h.score,
      match: h.match,
      ...(h.heading ? { heading: h.heading } : {}),
      snippet: h.snippet.slice(0, 240),
    })),
    mode_used: found.mode_used,
  }
}

export function knowledgeSearch(ctx: ToolContext, q: string) {
  const terms = q.toLowerCase().split(/\s+/).filter(t => t.length > 1)
  if (terms.length === 0) throw new ToolUseError('Search needs at least one word.')
  const root = path.resolve(ctx.kbRoot)
  const files: string[] = []
  for (const f of ctx.agent.knowledge_folders) walk(path.resolve(root, f), files, 2000)
  const guard = kbWorkspaceGuard(ctx)
  const hits: { path: string; score: number; snippet: string }[] = []
  for (const file of files) {
    if (guard.deniedWorkspace(file)) continue
    let text: string
    try {
      const st = fs.statSync(file)
      if (st.size > 1_000_000) continue
      text = fs.readFileSync(file, 'utf8')
    } catch {
      continue
    }
    if (isHeldAnswerText(text)) continue
    const lower = text.toLowerCase()
    const rel = path.relative(root, file).split(path.sep).join('/')
    let score = 0
    for (const t of terms) {
      if (rel.toLowerCase().includes(t)) score += 3
      let idx = lower.indexOf(t)
      while (idx >= 0 && score < 50) { score++; idx = lower.indexOf(t, idx + t.length) }
    }
    if (score === 0) continue
    const at = Math.max(0, Math.min(...terms.map(t => { const i = lower.indexOf(t); return i < 0 ? Infinity : i })) - 80)
    hits.push({ path: rel, score, snippet: text.slice(Number.isFinite(at) ? at : 0, (Number.isFinite(at) ? at : 0) + 240).replace(/\s+/g, ' ').trim() })
  }
  hits.sort((a, b) => b.score - a.score)
  return { results: hits.slice(0, 8) }
}

/** What the model sees after file_answer: a held answer says so, with the reason (obj 901746). */
export function fileAnswerOutcome(saved: FiledAnswer): ToolOutcome {
  const held = saved.check.status === 'held'
  return {
    result: { saved: saved.rel, title: saved.title, check: saved.check.status, ...(held ? { kept_out_of_search: true, reason: saved.check.reason } : {}) },
    summary: held
      ? `Saved ${saved.rel}, but it is kept out of search until someone reviews it: ${saved.check.reason}`
      : `Saved the answer to the wiki as ${saved.rel}`,
  }
}

/** file_answer in a chat turn: the answer is checked against its pages by the AI before it is saved (obj 901746). */
export async function runFileAnswerChecked(ctx: ToolContext, args: Record<string, unknown>): Promise<ToolOutcome> {
  const tool = owningTool('file_answer')
  if (!tool || !effectiveTools(ctx.agent).includes(tool)) throw new ToolUseError('Tool "file_answer" is not allowed for this agent.')
  if (!ingestEnabled()) throw new ToolUseError('The knowledge base is switched off on this install.')
  if (!ctx.workspace) throw new ToolUseError(noWorkspaceMessage(ctx))
  const now = ctx.now ?? (() => new Date())
  const sources = Array.isArray(args.sources) ? args.sources.filter((x): x is string => typeof x === 'string') : []
  let llm: ReturnType<typeof wikiLlm> | null = null
  try { llm = wikiLlm() } catch { llm = null }
  try {
    return fileAnswerOutcome(await checkAndFileAnswer(workspaceKbRoot(ctx.workspace), {
      question: reqStr(args, 'question', true), answer: reqStr(args, 'answer', true), sources, filedBy: `${ctx.username} (chat: ${ctx.agent.slug})`, now: now(),
    }, llm, { workspace: ctx.workspace }))
  } catch (err) {
    if (err instanceof ToolUseError) throw err
    throw new ToolUseError((err as Error).message)
  }
}

/** Async hybrid knowledge search (obj 900816) with synchronous keyword fallback. */
export async function runSearchToolAsync(ctx: ToolContext, args: Record<string, unknown>): Promise<ToolOutcome | null> {
  if (args.mode === 'keyword' || !agentHasTool(ctx.agent, 'search')) return null
  const q = reqStr(args, 'q', true)
  const r = await hybridKnowledgeSearch(ctx, q, args.mode === 'semantic' ? 'semantic' : 'hybrid')
  if (r.results.length > 0) return { result: r, summary: `Searched knowledge for "${q}" (${r.results.length} found)` }
  if ('index_error' in r && r.index_error && agentHasTool(ctx.agent, 'search')) {
    const kw = knowledgeSearch(ctx, q)
    const warning = `${r.index_error}. These results come from a plain word match over your knowledge folders instead`
      + (kw.results.length === 0 ? '; no results here does NOT mean the knowledge base is empty. Tell the person search is not working right now.' : '.')
    return { result: { ...kw, mode_used: 'keyword', warning }, summary: `Searched knowledge for "${q}" (${kw.results.length} found, search index unavailable)` }
  }
  return null
}

// ── synchronous KB tool handlers ──

export function runSearchToolSync(ctx: ToolContext, args: Record<string, unknown>): ToolOutcome {
  const q = reqStr(args, 'q', true)
  const r = knowledgeSearch(ctx, q)
  return { result: r, summary: `Searched knowledge for "${q}" (${r.results.length} found)` }
}

export function runListFoldersTool(ctx: ToolContext, args: Record<string, unknown>): ToolOutcome {
  const p = reqStr(args, 'path')
  const guard = kbWorkspaceGuard(ctx)
  const kbRootAbs = path.resolve(ctx.kbRoot)
  if (!p) {
    const declared = ctx.agent.knowledge_folders.filter(f => !guard.deniedWorkspace(path.resolve(kbRootAbs, f)))
    const isDir = (f: string) => { try { return fs.statSync(path.resolve(kbRootAbs, f)).isDirectory() } catch { return false } }
    const folders = declared.filter(isDir)
    const missing = declared.filter(f => !folders.includes(f))
    const note = missing.length === 0
      ? undefined
      : `The folders under "missing" are set for this bot but do not exist in the knowledge base yet, so there is nothing to read in them.${
        effectiveTools(ctx.agent).includes('write_doc') ? ' write_doc creates a folder when you save the first note into it.' : ''}`
    return { result: { folders, missing, ...(note ? { note } : {}) }, summary: 'Listed knowledge folders' }
  }
  const { abs, rel } = resolveKnowledgePath(ctx, p)
  let entries: fs.Dirent[] = []
  try {
    entries = fs.readdirSync(abs, { withFileTypes: true })
  } catch {
    throw missingPathError(ctx, 'Folder', rel)
  }
  const items = entries
    .filter(e => !e.name.startsWith('.') && !guard.deniedWorkspace(path.join(abs, e.name)))
    .map(e => ({ name: e.name, type: e.isDirectory() ? 'folder' : 'file' }))
  return { result: { path: rel, items }, summary: `Opened folder ${rel}` }
}

export function runReadFileTool(ctx: ToolContext, args: Record<string, unknown>): ToolOutcome {
  const { abs, rel } = resolveKnowledgePath(ctx, reqStr(args, 'path', true))
  if (!TEXT_EXT.has(path.extname(abs).toLowerCase())) throw new ToolUseError('Only text files (.md, .txt, .csv, .json, .yaml) can be read in chat.')
  let text: string
  let mtimeMs: number
  try {
    const st = fs.statSync(abs)
    text = fs.readFileSync(abs, 'utf8')
    mtimeMs = st.mtimeMs
  } catch {
    throw missingPathError(ctx, 'File', rel)
  }
  const page = pageText(text, offsetArg(args.offset), MAX_READ_CHARS)
  // Skill usage (obj 902574): a chat bot reading a SKILL.md is a skill load.
  // Only the first page counts, so paging through a long file is one load.
  // Ids only; recordSkillLoad never throws.
  const loaded = page.offset === 0 ? skillFromPath(rel) : null
  if (loaded) {
    recordSkillLoad(getDb(), {
      skill: loaded, via: 'chat_read', bot: ctx.agent.slug, workspace: ctx.workspace,
      objectiveId: ctx.cardWake?.objectiveId ?? null, at: ctx.now?.(),
    })
  }
  const note = pageNote(page, rel)
  const paged = page.truncated || page.offset > 0
  return {
    result: {
      path: rel,
      content: page.content,
      mtime_ms: mtimeMs,
      truncated: page.truncated,
      ...(paged ? { offset: page.offset, next_offset: page.next_offset, total_chars: page.total_chars, note } : {}),
    },
    summary: paged ? `Read ${rel} (characters ${page.offset} to ${page.offset + page.content.length} of ${page.total_chars})` : `Read ${rel}`,
  }
}

export function runWriteDocTool(ctx: ToolContext, args: Record<string, unknown>): ToolOutcome {
  const { abs, rel } = resolveKnowledgePath(ctx, reqStr(args, 'path', true))
  const ext = path.extname(abs).toLowerCase()
  if (!WRITE_EXT.has(ext)) throw new ToolUseError('Only .md, .txt or .csv files can be written.')
  const raw = typeof args.content === 'string' ? args.content : ''
  if (Buffer.byteLength(raw) > MAX_WRITE_BYTES) throw new ToolUseError('That file is too large to write from chat.')
  const expectedMtimeMs = args.expected_mtime_ms
  if (expectedMtimeMs !== undefined && (typeof expectedMtimeMs !== 'number' || !Number.isFinite(expectedMtimeMs) || expectedMtimeMs < 0)) {
    throw new ToolUseError('expected_mtime_ms must be a non-negative finite number.')
  }
  let content: string
  let redacted = 0
  try {
    const r = contentForKbWrite(rel, raw)
    content = r.text
    redacted = r.count
  } catch {
    throw new ToolUseError(`Not saved: ${rel} could not be checked for secrets. Remove any keys or passwords and try again.`)
  }
  const heldRefusal = heldAnswerReleaseRefusal(abs, content)
  if (heldRefusal) throw new ToolUseError(heldRefusal)
  if (expectedMtimeMs !== undefined) {
    let existingStat: fs.Stats | null = null
    try { existingStat = fs.statSync(abs) } catch { existingStat = null }
    if (!existingStat) {
      if (expectedMtimeMs !== 0) throw new ToolUseError(`Conflict: "${rel}" no longer exists on disk (changed since it was read).`)
    } else if (expectedMtimeMs === 0) {
      throw new ToolUseError(`Conflict: "${rel}" already exists on disk. Read it first and pass its current mtime_ms.`)
    } else {
      const matches = Number.isInteger(expectedMtimeMs)
        ? existingStat.mtime.getTime() === expectedMtimeMs
        : Math.abs(existingStat.mtimeMs - expectedMtimeMs) <= 0.001
      if (!matches) {
        throw new ToolUseError(`Conflict: "${rel}" changed on disk since it was read (current mtime_ms: ${existingStat.mtimeMs}). Read it again before saving.`)
      }
    }
  }
  fs.mkdirSync(path.dirname(abs), { recursive: true })
  fs.writeFileSync(abs, content)
  noteKbChanged(abs) // semantic index + link graph
  const stat = fs.statSync(abs)
  const warnings = ext === '.md' ? validateKbFrontmatter(content) : []
  return {
    result: {
      saved: rel,
      bytes: Buffer.byteLength(content),
      mtime_ms: stat.mtimeMs,
      warnings,
      ...(redacted ? { redacted, note: `${redacted} secret or email value(s) were replaced by [REDACTED:…] before saving.` } : {}),
    },
    summary: redacted ? `Saved ${rel} (${redacted} value(s) redacted)` : `Saved ${rel}`,
  }
}

export function runFileAnswerSync(ctx: ToolContext, args: Record<string, unknown>): ToolOutcome {
  const now = ctx.now ?? (() => new Date())
  if (!ingestEnabled()) throw new ToolUseError('The knowledge base is switched off on this install.')
  if (!ctx.workspace) throw new ToolUseError(noWorkspaceMessage(ctx))
  const sources = Array.isArray(args.sources) ? args.sources.filter((x): x is string => typeof x === 'string') : []
  let saved: FiledAnswer
  try {
    saved = fileAnswer(workspaceKbRoot(ctx.workspace), { question: reqStr(args, 'question', true), answer: reqStr(args, 'answer', true), sources, filedBy: `${ctx.username} (chat: ${ctx.agent.slug})`, now: now() })
  } catch (err) {
    throw new ToolUseError((err as Error).message)
  }
  return fileAnswerOutcome(saved)
}

export function runFlagKnowledgeTool(ctx: ToolContext, args: Record<string, unknown>): ToolOutcome {
  if (!ctx.workspace) throw new ToolUseError(noWorkspaceMessage(ctx))
  const cardRaw = args.card_id
  let objectiveId: number | null = null
  if (cardRaw !== undefined && cardRaw !== null && cardRaw !== '') {
    const card = getBoardCard(ctx, Number(cardRaw))
    if (card.workspace !== ctx.workspace) throw new ToolUseError(`Card #${card.id} is in another workspace than this chat (${ctx.workspace}).`)
    objectiveId = card.id
  }
  const { errors, input } = validateKbFlagInput({
    kind: args.kind, subject: args.subject, detail: args.detail, page: args.page,
    suggested_fix: args.suggested_fix, objective_id: objectiveId,
    trace: ctx.lane ? `chat:${ctx.agent.slug}` : null,
  })
  if (!input) throw new ToolUseError(errors.join(' '))
  const out = fileKbFlag(getDb(), input, { workspace: ctx.workspace, source: 'bot', filedBy: `${ctx.username} (chat: ${ctx.agent.slug})` })
  return {
    result: { flag_id: out.flag.id, status: out.flag.status, reused: out.reused, seen_count: out.flag.seen_count, note: 'Flag filed for the Cleanup queue. No page was changed.' },
    summary: out.reused ? `Counted knowledge flag #${out.flag.id} again (${out.flag.kind}: ${out.flag.subject})` : `Flagged knowledge #${out.flag.id} (${out.flag.kind}: ${out.flag.subject})`,
  }
}

export function runAttachImageTool(ctx: ToolContext, args: Record<string, unknown>): ToolOutcome {
  const source = reqStr(args, 'source', true)
  const altText = reqStr(args, 'alt_text') || undefined
  let incoming: IncomingImage
  try {
    if (source === 'kb') {
      const { abs, rel } = resolveKnowledgePath(ctx, reqStr(args, 'path', true))
      incoming = validateImageBytes(readImageFileCapped(abs), rel)
    } else if (source === 'card_artifact') {
      const objectiveId = Number(args.objective_id)
      if (!Number.isInteger(objectiveId) || objectiveId <= 0) throw new ToolUseError('objective_id (a card number) is required for a card_artifact image.')
      getBoardCard(ctx, objectiveId)
      const relPath = reqStr(args, 'path', true)
      const image = readArtifactImage(objectiveId, relPath)
      incoming = { name: cleanArtifactName(image.path), media_type: image.media_type as IncomingImage['media_type'], data: image.bytes.toString('base64'), bytes: image.bytes }
    } else if (source === 'data') {
      incoming = parseIncomingImages([{ name: reqStr(args, 'path') || undefined, media_type: reqStr(args, 'media_type') || undefined, data: reqStr(args, 'data', true) }])[0]
    } else {
      throw new ToolUseError('source must be "kb", "card_artifact" or "data".')
    }
  } catch (err) {
    if (err instanceof ArtifactError) throw new ToolUseError(err.message)
    if (err instanceof ImageRejected) throw new ToolUseError(err.message)
    throw err
  }
  incoming.alt_text = altText ?? null
  return {
    result: { attached: incoming.name, media_type: incoming.media_type, size: incoming.bytes.length, alt_text: incoming.alt_text ?? null },
    summary: `Attached image ${incoming.name}`,
    images: [incoming],
  }
}
