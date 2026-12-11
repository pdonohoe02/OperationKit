/**
 * L-27 A5 + C4(A): non-decision true human blockers for the workspace-scoped
 * orange "Needs you" badge, NeedsYouPage, BotSidebar, and Agent Chat header.
 *
 * Counts ONLY true human blockers (never Ready to close / review loops, never
 * bot-handled review stages):
 *   1. Needs access cards (choices parked `waiting_access` + open Google access requests)
 *   2. Blocking card asks (non-decision reasons from shared `needsYouReasons`:
 *      `approval_beyond_grant`, `over_ceiling`, `blocker` — which covers
 *      `has_blockers`, `needs_secret`, and stalled working cards), deduped against
 *      Needs access cards so a card is never double-counted
 *   3. Open loops whose unstick path escalated to a person (`unstick_stage = 'person'`),
 *      when loops are enabled
 *
 * Kept in its own module (separate from `decision-queue.ts`) to avoid any
 * import cycle with `agent-chat/high-agency.ts` → `decision-queue.ts`.
 */
import type Database from 'better-sqlite3'
import {
  formatLoopId,
  type HumanBlockerCard,
  type HumanBlockerLoop,
  type NeedsYouReason,
} from '@operationkit/shared'
import { CARD_COLS, cardSignals, type CardRow } from './agent-chat/bot-work.js'
import { listAccessNeeds, type AccessNeedsItem } from './decision-access.js'
import { loopsEnabled } from './loops/core.js'
import { loopVisibility, membershipsOf, type LoopViewer } from './loops/access.js'

export interface BlockerViewer {
  id: number
  role: string
}

export interface HumanBlockersResult {
  accessNeeds: AccessNeedsItem[]
  cards: HumanBlockerCard[]
  loops: HumanBlockerLoop[]
}

function hasTable(db: Database.Database, name: string): boolean {
  try {
    return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name)
  } catch {
    return false
  }
}

function tableColumns(db: Database.Database, table: string): Set<string> {
  try {
    return new Set((db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map(c => c.name))
  } catch {
    return new Set()
  }
}

function parseSecretNames(raw: string | null): string[] {
  if (!raw) return []
  try {
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed
      .map(x => (typeof x === 'string' ? x : x && typeof x === 'object' && typeof (x as { name?: unknown }).name === 'string' ? (x as { name: string }).name : ''))
      .filter(Boolean)
  } catch {
    return []
  }
}

function loopOwnerByCardId(db: Database.Database, ids: number[]): Map<number, string> {
  const out = new Map<number, string>()
  if (ids.length === 0 || !hasTable(db, 'loop_cards') || !hasTable(db, 'loops')) return out
  try {
    const ph = ids.map(() => '?').join(',')
    const rows = db
      .prepare(
        `SELECT lc.objective_id, l.owner_bot
           FROM loop_cards lc
           JOIN loops l ON l.id = lc.loop_id
          WHERE lc.objective_id IN (${ph})
          ORDER BY l.id DESC`,
      )
      .all(...ids) as Array<{ objective_id: number; owner_bot: string | null }>
    for (const r of rows) {
      if (r.owner_bot && !out.has(r.objective_id)) out.set(r.objective_id, r.owner_bot)
    }
  } catch { /* loop tables absent */ }
  return out
}

function cardVisibilitySql(
  db: Database.Database,
  viewer: BlockerViewer,
  cols: Set<string>,
): { sql: string; args: unknown[] } {
  if (viewer.role === 'admin') return { sql: '', args: [] }
  const ownParts: string[] = []
  const args: unknown[] = []
  if (cols.has('created_by')) { ownParts.push('o.created_by = ?'); args.push(viewer.id) }
  if (cols.has('assigned_user_id')) { ownParts.push('o.assigned_user_id = ?'); args.push(viewer.id) }
  if (hasTable(db, 'objective_assignees')) {
    ownParts.push('EXISTS (SELECT 1 FROM objective_assignees oa WHERE oa.objective_id = o.id AND oa.user_id = ?)')
    args.push(viewer.id)
  }
  if (hasTable(db, 'user_workspaces')) {
    const uwCols = tableColumns(db, 'user_workspaces')
    if (uwCols.has('objective_visibility')) {
      ownParts.push("EXISTS (SELECT 1 FROM user_workspaces uw WHERE uw.user_id = ? AND uw.workspace = o.workspace AND uw.objective_visibility = 'all')")
      args.push(viewer.id)
    }
  }
  if (ownParts.length === 0) return { sql: ' AND 0', args: [] }
  return { sql: ` AND (${ownParts.join(' OR ')})`, args }
}

function loadCardBlockers(
  db: Database.Database,
  viewer: BlockerViewer,
  workspace: string | null,
  excludeCardIds: Set<number>,
): HumanBlockerCard[] {
  if (!hasTable(db, 'objectives')) return []
  const cols = tableColumns(db, 'objectives')
  if (!cols.has('id') || !cols.has('status')) return []

  const candidatePreds: string[] = []
  if (cols.has('has_blockers')) candidatePreds.push('COALESCE(o.has_blockers, 0) != 0')
  if (cols.has('needs_secret')) candidatePreds.push("(o.needs_secret IS NOT NULL AND o.needs_secret != '' AND o.needs_secret != '[]')")
  if (cols.has('stalled_at')) candidatePreds.push("(o.stalled_at IS NOT NULL AND o.status = 'working')")
  if (hasTable(db, 'delegation_audit')) {
    candidatePreds.push("EXISTS (SELECT 1 FROM delegation_audit da WHERE da.objective_id = o.id AND da.event = 'approval_denied')")
  }
  if (hasTable(db, 'objective_spend_guard')) {
    candidatePreds.push('EXISTS (SELECT 1 FROM objective_spend_guard sg WHERE sg.objective_id = o.id AND sg.spent_usd > 0)')
  }
  if (hasTable(db, 'session_intel')) {
    candidatePreds.push('EXISTS (SELECT 1 FROM session_intel si WHERE si.objective_id = o.id AND si.total_cost_usd > 0)')
  }
  if (candidatePreds.length === 0) return []

  const selectCols = CARD_COLS
    .split(',')
    .map(c => c.trim())
    .map(c => (cols.has(c) ? `o.${c}` : `NULL AS ${c}`))
    .join(', ')

  const vis = cardVisibilitySql(db, viewer, cols)
  const delSql = cols.has('deleted_at') ? ' AND o.deleted_at IS NULL' : ''
  const wsSql = workspace && cols.has('workspace') ? ' AND o.workspace = ?' : ''
  const orderSql = cols.has('updated_at') ? 'ORDER BY o.updated_at DESC, o.id DESC' : 'ORDER BY o.id DESC'
  const args: unknown[] = [...vis.args, ...(workspace && cols.has('workspace') ? [workspace] : [])]

  let rows: CardRow[] = []
  try {
    rows = db
      .prepare(
        `SELECT ${selectCols}
           FROM objectives o
          WHERE o.status NOT IN ('done', 'cancelled')${delSql}${vis.sql}${wsSql}
            AND (${candidatePreds.join(' OR ')})
          ${orderSql}
          LIMIT 300`,
      )
      .all(...args) as CardRow[]
  } catch {
    return []
  }

  const filtered = rows.filter(r => !excludeCardIds.has(r.id))
  if (filtered.length === 0) return []

  const signals = cardSignals(db, filtered)
  const loopOwners = loopOwnerByCardId(db, filtered.map(r => r.id))
  const out: HumanBlockerCard[] = []
  for (const r of filtered) {
    const sig = signals.get(r.id)
    if (!sig) continue
    // A card that already has an open answerable decision is already counted
    // under its decision in the Needs you badge; never double-count it here.
    if (sig.decision_ids.length > 0) continue
    const reasons = sig.needs_you.filter((x): x is Exclude<NeedsYouReason, 'decision'> => x !== 'decision')
    if (reasons.length === 0) continue
    const bot = r.owner_bot
      || (r.agent_context && r.agent_context !== 'general' ? r.agent_context : null)
      || loopOwners.get(r.id)
      || null
    const secretNames = parseSecretNames(r.needs_secret)
    out.push({
      id: r.id,
      title: r.title,
      status: r.status,
      workspace: r.workspace ?? '',
      bot,
      reasons,
      ...(secretNames.length ? { needs_secret_names: secretNames } : {}),
      ...(reasons.includes('over_ceiling') ? { spent_usd: sig.spent_usd, ceiling_usd: sig.ceiling_usd } : {}),
      updated_at: r.updated_at ?? '',
    })
  }
  return out
}

function loadLoopBlockers(
  db: Database.Database,
  viewer: BlockerViewer,
  workspace: string | null,
): HumanBlockerLoop[] {
  if (!hasTable(db, 'loops')) return []
  try {
    if (!loopsEnabled(db)) return []
  } catch {
    return []
  }
  const cols = tableColumns(db, 'loops')
  if (!cols.has('unstick_stage')) return []

  let memberships: ReturnType<typeof membershipsOf> = []
  if (viewer.role !== 'admin') {
    try { memberships = membershipsOf(db, viewer.id) } catch { memberships = [] }
  }
  const lv: LoopViewer = { userId: viewer.id, role: viewer.role, memberships, allow: null, bot: null }
  const vis = loopVisibility(lv, workspace ?? undefined)
  if (!vis) return []

  try {
    const rows = db
      .prepare(
        `SELECT l.id, l.title, l.workspace, l.owner_bot, l.unstick_reason, l.updated_at
           FROM loops l
          WHERE l.state = 'open' AND l.unstick_stage = 'person' AND ${vis.sql}
          ORDER BY l.updated_at DESC, l.id DESC
          LIMIT 200`,
      )
      .all(...vis.params) as Array<{
        id: number
        title: string
        workspace: string
        owner_bot: string
        unstick_reason: string | null
        updated_at: string
      }>
    return rows.map(r => ({
      id: r.id,
      ref: formatLoopId(r.id),
      title: r.title,
      workspace: r.workspace,
      owner_bot: r.owner_bot,
      reason: r.unstick_reason ?? null,
      updated_at: r.updated_at ?? '',
    }))
  } catch {
    return []
  }
}

/**
 * Every non-decision true human blocker visible to `viewer` in `workspace`
 * (or all workspaces when omitted / `'all'`). Ready to close (`review`) loops
 * are never included here.
 */
export async function listHumanBlockers(
  db: Database.Database,
  viewer: BlockerViewer,
  opts: { workspace?: string | null } = {},
): Promise<HumanBlockersResult> {
  const ws = opts.workspace && opts.workspace !== 'all' ? opts.workspace : null
  let accessNeeds: AccessNeedsItem[] = []
  try {
    accessNeeds = await listAccessNeeds(db, { id: viewer.id, isAdmin: viewer.role === 'admin' }, { workspace: ws })
  } catch {
    accessNeeds = []
  }
  if (accessNeeds.length > 0) {
    const missingBotIds = accessNeeds.filter(a => !a.bot).map(a => a.objective_id)
    if (missingBotIds.length > 0) {
      const loopOwners = loopOwnerByCardId(db, missingBotIds)
      accessNeeds = accessNeeds.map(a => (a.bot ? a : { ...a, bot: loopOwners.get(a.objective_id) ?? null }))
    }
  }
  const accessCardIds = new Set(accessNeeds.map(a => a.objective_id))
  const cards = loadCardBlockers(db, viewer, ws, accessCardIds)
  const loops = loadLoopBlockers(db, viewer, ws)
  return { accessNeeds, cards, loops }
}
