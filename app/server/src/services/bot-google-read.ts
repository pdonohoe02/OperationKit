/**
 * "Allow <bot> to read <service> (read-only)" — a narrow read grant on top of a
 * bot's Google drafts-only mode (obj 902662, follow-up to #902654 / PR 1145).
 *
 * Card #902643 (a read-only Gmail sweep) belonged to a bot whose session pack
 * says Google `drafts_only`. PR 1145 showed that as a dead end: "an admin
 * changes that on the bot's settings page", but the mode is a code constant
 * (`EXAMPLE_BOT_PACKS`), so no settings page could change it. Here the card owner
 * can open exactly ONE Google service, read-only, to that bot:
 *
 *   key       (bot slug, workspace, card owner, service area). Another workspace,
 *             another person's cards and every other service stay drafts-only.
 *             The card owner's grant only ever lets the bot read the card
 *             OWNER's own Google account (the broker reads the card owner's
 *             connection and nobody else's).
 *   read only Only tools of kind `read` in that area open up. `write` tools
 *             (create / edit files and events) still need `read_and_drafts`,
 *             and Gmail has no send tool at all. No OAuth scope is added here:
 *             the narrow read scope, when missing, is asked at Google through
 *             the existing 1145 "Add permission" flow.
 *   who       Written only by `POST /api/access-needs/allow-bot-read`, i.e. the
 *             card owner signed in in the browser (never an API key, bearer
 *             token or card session). Every write is logged on the card.
 *
 * Two scoped bots on one card: an area is readable only when EVERY drafts-only
 * bot on the card has the grant (the same intersection rule as the packs).
 */
import type Database from 'better-sqlite3'
import type { GoogleArea } from '../lib/google-tool-catalog.js'
import { packFor, type BotScope } from './bot-session-scope.js'

const ensured = new WeakSet<Database.Database>()
function table(db: Database.Database): Database.Database {
  if (!ensured.has(db)) {
    db.exec(`CREATE TABLE IF NOT EXISTS bot_google_read_grants (
      bot_slug      TEXT NOT NULL,
      workspace     TEXT NOT NULL,
      owner_user_id INTEGER NOT NULL,
      area          TEXT NOT NULL,
      granted_by    INTEGER NOT NULL,
      objective_id  INTEGER,
      granted_at    TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (bot_slug, workspace, owner_user_id, area)
    )`)
    ensured.add(db)
  }
  return db
}

/** Slugs on the card whose pack keeps Google to drafts only. */
export function draftsOnlySlugs(scope: BotScope | null): string[] {
  if (!scope || scope.google !== 'drafts_only') return []
  const out = scope.slugs.filter(s => {
    const p = packFor(s)
    return !!p && p.connectors.includes('google-workspace') && (p.google ?? 'drafts_only') === 'drafts_only'
  })
  // A drafts-only scope with no drafts-only pack cannot happen today; if it
  // ever does, fail closed by naming every slug.
  return out.length ? out : [...scope.slugs]
}

/**
 * Service areas this card's bot(s) may READ on top of drafts-only, for this
 * workspace and card owner. Empty when nothing was allowed (or on any error).
 */
export function botGoogleReadAreas(db: Database.Database, scope: BotScope | null, workspace: string | null | undefined, ownerUserId: number | null): GoogleArea[] {
  const slugs = draftsOnlySlugs(scope)
  if (!slugs.length || !workspace || ownerUserId == null) return []
  try {
    const rows = table(db)
      .prepare(`SELECT bot_slug, area FROM bot_google_read_grants WHERE workspace = ? AND owner_user_id = ? AND bot_slug IN (${slugs.map(() => '?').join(',')})`)
      .all(workspace, ownerUserId, ...slugs) as { bot_slug: string; area: string }[]
    const bySlug = new Map<string, Set<string>>()
    for (const r of rows) bySlug.set(r.bot_slug, (bySlug.get(r.bot_slug) ?? new Set()).add(r.area))
    const first = bySlug.get(slugs[0]) ?? new Set<string>()
    return [...first].filter(a => slugs.every(s => bySlug.get(s)?.has(a))).sort() as GoogleArea[]
  } catch {
    return []
  }
}

/** Write the read grant for every drafts-only bot on the card. Returns the slugs it covers. */
export function allowBotGoogleRead(
  db: Database.Database,
  input: { scope: BotScope | null; workspace: string; ownerUserId: number; area: GoogleArea; grantedBy: number; objectiveId: number | null },
): string[] {
  const slugs = draftsOnlySlugs(input.scope)
  if (!slugs.length) return []
  const ins = table(db).prepare(
    `INSERT INTO bot_google_read_grants (bot_slug, workspace, owner_user_id, area, granted_by, objective_id)
     VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(bot_slug, workspace, owner_user_id, area) DO NOTHING`,
  )
  db.transaction(() => {
    for (const s of slugs) ins.run(s, input.workspace, input.ownerUserId, input.area, input.grantedBy, input.objectiveId)
  })()
  return slugs
}

/** Display name of the bot(s), for the button ("Allow Example Client Success to read Gmail"). */
export function draftsOnlyBotName(scope: BotScope | null): string {
  const names = draftsOnlySlugs(scope).map(s => packFor(s)?.name ?? s)
  return names.length ? names.join(' and ') : 'this bot'
}
