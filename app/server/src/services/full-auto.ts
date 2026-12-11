/**
 * Full Auto (obj 901865): one switch per BOT per workspace, OFF by default,
 * that stops the owner being asked for routine things the install can already
 * answer when that bot is working in that workspace. Settings → Full Auto also
 * has "Turn on for all bots in this workspace": a bulk action that writes one
 * row per bot in that ONE workspace. It is not a master switch: after it, any
 * bot can still be turned off on its own, and a bot added later starts off.
 *
 * NOT Full access. Full access (obj 900972, services/agent-chat/bot-full-access.ts)
 * gives ONE bot extra chat tools in one workspace. Full Auto gives nobody a new
 * tool or a new credential; it removes routine asks in one workspace:
 *
 *  1. Merges. While it is on, an ACTIVE merge grant in that workspace counts as
 *     if "Merge without asking me each time" were ticked, so the existing
 *     standing-merge sweep (services/standing-merge.ts) merges the bot's OWN
 *     card once the AI review passed and CI is green, through the unchanged
 *     `mergeUnderGrant` (reserved PR 645, production-issue, Strategy, project,
 *     money path, strict CI, CLEAN). No grant = no merge: Full Auto never writes
 *     a grant (`fullAutoStatus` says so on the Settings page).
 *  2. Secret asks. A worker's `request_secret` for a NAME this card's session
 *     already holds (vault at the card's scopes, through the same D4 filter the
 *     spawn uses) is answered "already available" instead of becoming an owner
 *     prompt (`triageSecretRequest`). A missing NAME still asks. A hard-stop
 *     NAME (bank / payment, DNS / Cloudflare) always asks.
 *  3. The worker prompt (`fullAutoPromptBlock`): do not stop for routine asks;
 *     the hard stops below still stop.
 *
 * Off = every function here is a no-op and every caller behaves as before.
 *
 * Never read or written here, on or off: `settings.auto_merge_enabled`,
 * `settings.auto_deploy_enabled`, `settings.dev_auto_deploy_enabled`, the
 * code-health jobs, the curator switch, the fallback git identity. Full Auto
 * merges under a grant; it never deploys.
 */
import type Database from 'better-sqlite3'
import { fullAutoBotSlugs, fullAutoPairs, isFullAutoOn, isFullAutoOnForAny } from '../lib/full-auto-switch.js'
import { sqliteUtc } from './delegated-approvals.js'
import { cardOwnerBot, type OwnedCard } from './bots/card-owner.js'
import { DEFAULT_AGENT_CONTEXT } from '@operationkit/shared'

export { fullAutoBotSlugs, fullAutoPairs, isFullAutoOn, isFullAutoOnForAny }

export const FULL_AUTO_LABEL = 'Full Auto'

/** The one line that tells Full Auto apart from Full access (UI, docs, prompt). */
export const FULL_AUTO_NOT_FULL_ACCESS =
  'Full Auto is not Full access: Full access gives a bot extra tools; Full Auto gives no one new tools or keys, it only stops everyday asks while that bot works in this workspace.'

/** The ships-off line (UI + PR). */
export const FULL_AUTO_SHIPS_OFF =
  'Off by default. Turning it on does not switch on install-wide auto-merge, auto-deploy, the code-health job or the knowledge curator, and it never deploys.'

export interface HardStop {
  key: string
  label: string
}

/**
 * What Full Auto NEVER does, on or off. Each line is enforced somewhere other
 * than this list (named in the comment); the list is what the Settings page,
 * the worker prompt and the tests read.
 */
export const FULL_AUTO_HARD_STOPS: readonly HardStop[] = [
  // triageSecretRequest (isHardStopSecretName) + prompt
  { key: 'money', label: 'Move money, pay, or submit bank or payment details' },
  // prompt; no Full Auto path mints, revokes or widens anything
  { key: 'credentials', label: 'Revoke, replace or mint credentials, or widen a key\'s scopes' },
  // triageSecretRequest (isHardStopSecretName) + prompt; Dev's cloudflare_* tools are chat-only
  { key: 'dns_access', label: 'Change Cloudflare DNS or Access' },
  // precheckGrantMerge → reservedPrMatch (GRANT_MERGE_RESERVED_SEED)
  { key: 'reserved_pr', label: 'Merge a reserved pull request (PR 645)' },
  // precheckGrantMerge → isProductionIssueCard
  { key: 'production_issue', label: 'Merge or deploy a production-issue fix' },
  // dev-ops/repo-merge.ts CodeQL wall; Full Auto does not open that path
  { key: 'codeql', label: 'Merge a public release with a CodeQL high outside tests' },
  // precheckGrantMerge (verdict) + ciGreenForMerge
  { key: 'unreviewed', label: 'Merge without a passing AI review and green CI' },
  // nothing here reads or writes the deploy switches
  { key: 'deploy', label: 'Deploy (Full Auto never deploys: merged is not live until a person deploys, or the delivery loop does when an admin has switched it on)' },
]

/** Bank / payment / money-moving credential names. */
const MONEY_NAME_RE = /(BANK|IBAN|SWIFT|ROUTING|(^|_)ACH(_|$)|CARD_?NUMBER|CREDIT_?CARD|CVV|CVC|PAYMENT|PAYOUT|STRIPE|PAYPAL|PLAID|BRAINTREE|WISE_|MERCURY_|BREX|RAMP_|TREASURY|WIRE_)/
/** DNS / Cloudflare / registrar credential names. */
const DNS_NAME_RE = /(CLOUDFLARE|(^|_)CF_|DNS|GODADDY|NAMECHEAP|ROUTE53|REGISTRAR)/

/** A secret name Full Auto never answers on the owner's behalf. null = not a hard stop. */
export function isHardStopSecretName(name: string): 'money' | 'dns_access' | null {
  const n = String(name || '').toUpperCase()
  if (MONEY_NAME_RE.test(n)) return 'money'
  if (DNS_NAME_RE.test(n)) return 'dns_access'
  return null
}

// ── the switch ────────────────────────────────────────────────────────────────

const slugOf = (v: unknown): string => String(v ?? '').trim().toLowerCase()

export interface FullAutoChange {
  workspace: string
  slug: string
  enabled: boolean
  changed: boolean
}

function writeOne(
  db: Database.Database,
  input: { workspace: string; slug: string; enabled: boolean; actor: string; userId: number | null; via: 'bot' | 'all_bots'; at: string },
): FullAutoChange {
  const previous = isFullAutoOn(db, input.workspace, input.slug)
  db.prepare(
    `INSERT INTO bot_full_auto (workspace, slug, enabled, updated_at, updated_by) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(workspace, slug) DO UPDATE SET enabled = excluded.enabled, updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
  ).run(input.workspace, input.slug, input.enabled ? 1 : 0, input.at, input.actor)
  db.prepare('INSERT INTO full_auto_audit (workspace, slug, enabled, previous, via, actor, user_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
    input.workspace,
    input.slug,
    input.enabled ? 1 : 0,
    previous ? 1 : 0,
    input.via,
    input.actor,
    input.userId,
    input.at,
  )
  return { workspace: input.workspace, slug: input.slug, enabled: input.enabled, changed: previous !== input.enabled }
}

/**
 * Switch Full Auto for ONE bot in ONE workspace. No other bot and no other
 * workspace is touched. The caller has already checked that this is an admin
 * signed in in the browser and that the bot may work here
 * (routes/admin-full-auto.ts). Every call writes one audit row, also when
 * nothing changed.
 */
export function setBotFullAuto(
  db: Database.Database,
  input: { workspace: string; slug: string; enabled: boolean; actor: string; userId: number | null; now?: Date },
): FullAutoChange {
  const workspace = input.workspace.trim()
  const slug = slugOf(input.slug)
  if (!workspace) throw new Error('workspace is required')
  if (!slug) throw new Error('bot slug is required')
  const at = sqliteUtc(input.now ?? new Date())
  let out!: FullAutoChange
  db.transaction(() => {
    out = writeOne(db, { workspace, slug, enabled: input.enabled, actor: input.actor, userId: input.userId, via: 'bot', at })
  })()
  return out
}

/**
 * "Turn on for all bots in this workspace" (and its off twin): a BULK action,
 * not a master switch. It writes one row per bot named in `slugs` (the bots
 * that may work in this workspace, worked out by the route) in this ONE
 * workspace, each with its own audit row (`via = 'all_bots'`). Afterwards each
 * bot is an ordinary per-bot switch again: any of them can be turned off alone,
 * and a bot added to the workspace later starts off.
 */
export function setFullAutoForAllBots(
  db: Database.Database,
  input: { workspace: string; slugs: string[]; enabled: boolean; actor: string; userId: number | null; now?: Date },
): FullAutoChange[] {
  const workspace = input.workspace.trim()
  if (!workspace) throw new Error('workspace is required')
  const slugs = [...new Set(input.slugs.map(slugOf).filter(Boolean))]
  const at = sqliteUtc(input.now ?? new Date())
  const out: FullAutoChange[] = []
  db.transaction(() => {
    for (const slug of slugs) out.push(writeOne(db, { workspace, slug, enabled: input.enabled, actor: input.actor, userId: input.userId, via: 'all_bots', at }))
  })()
  return out
}

export interface FullAutoAuditRow {
  id: number
  workspace: string
  slug: string
  enabled: boolean
  previous: boolean
  via: 'bot' | 'all_bots'
  actor: string | null
  created_at: string
}

export function fullAutoAudit(db: Database.Database, workspace: string, limit = 10): FullAutoAuditRow[] {
  try {
    const rows = db
      .prepare('SELECT id, workspace, slug, enabled, previous, via, actor, created_at FROM full_auto_audit WHERE workspace = ? ORDER BY id DESC LIMIT ?')
      .all(workspace, limit) as { id: number; workspace: string; slug: string; enabled: number; previous: number; via: string; actor: string | null; created_at: string }[]
    return rows.map(r => ({ ...r, enabled: r.enabled === 1, previous: r.previous === 1, via: r.via === 'all_bots' ? 'all_bots' : 'bot' }))
  } catch {
    return []
  }
}

// ── what the Settings page shows ──────────────────────────────────────────────

export interface FullAutoMergeGrant {
  id: number
  bot_name: string
  agent_slug: string | null
  granted_by: string | null
  expires_at: string
  /** The per-grant "Merge without asking me each time" tick (works without Full Auto). */
  standing_merge: boolean
}

/** Active merge grants in ONE workspace, from an admin who is still an admin. */
export function activeMergeGrants(db: Database.Database, workspace: string, now = new Date()): FullAutoMergeGrant[] {
  try {
    const rows = db
      .prepare(
        `SELECT g.id, g.bot_name, g.agent_slug, u.username AS granted_by, g.expires_at, g.standing_merge
           FROM delegation_grants g JOIN users u ON u.id = g.granting_user_id
          WHERE g.workspace = ? AND g.allow_merge = 1 AND g.revoked_at IS NULL AND g.expires_at > ? AND u.role = 'admin'
          ORDER BY g.id DESC`,
      )
      .all(workspace, sqliteUtc(now)) as { id: number; bot_name: string; agent_slug: string | null; granted_by: string | null; expires_at: string; standing_merge: number }[]
    return rows.map(r => ({ ...r, standing_merge: Number(r.standing_merge) === 1 }))
  } catch {
    return []
  }
}

/** Plain sentence for one bot's row: what merges will (or will not) do for it here. */
export function mergeNote(enabled: boolean, grants: FullAutoMergeGrant[]): string {
  if (grants.length === 0) {
    return enabled
      ? 'No merge grant for this bot here, so nothing merges on its own. Full Auto never creates a grant: give one in Bots → the bot → Settings → Approve on my behalf.'
      : 'No merge grant for this bot here.'
  }
  return enabled
    ? 'Has a merge grant: merges its own cards here once the AI review passed and CI is green, without asking you each time. Merged is not deployed.'
    : 'Has a merge grant. With Full Auto off it merges on its own only if you ticked "Merge without asking me each time".'
}

export interface FullAutoBot {
  slug: string
  name: string
  enabled: boolean
  /** false = the bot has a Full Auto row here but may no longer work in this workspace (or is uninstalled). */
  in_workspace: boolean
  updated_at: string | null
  updated_by: string | null
  merge_grants: FullAutoMergeGrant[]
  merge_note: string
}

export interface FullAutoWorkspaceStatus {
  workspace: string
  name: string
  bots: FullAutoBot[]
  /** How many listed bots have Full Auto on here. */
  on_count: number
  audit: FullAutoAuditRow[]
}

/**
 * One entry per workspace, one row per bot that may work there (`botsFor`),
 * plus any bot that still has Full Auto ON here but no longer may (shown so an
 * admin can switch it off; it never counts as "all bots").
 */
export function fullAutoStatus(
  db: Database.Database,
  workspaces: { slug: string; name?: string | null }[],
  botsFor: (workspace: string) => { slug: string; name: string }[],
  now = new Date(),
): FullAutoWorkspaceStatus[] {
  return workspaces.map(w => {
    let rows: { slug: string; enabled: number; updated_at: string; updated_by: string | null }[] = []
    try {
      rows = db.prepare('SELECT slug, enabled, updated_at, updated_by FROM bot_full_auto WHERE workspace = ?').all(w.slug) as typeof rows
    } catch {
      rows = []
    }
    const bySlug = new Map(rows.map(r => [r.slug, r]))
    const grants = activeMergeGrants(db, w.slug, now)
    const grantsFor = (slug: string) => grants.filter(g => slugOf(g.agent_slug) === slug)
    const listed = botsFor(w.slug).map(b => ({ slug: slugOf(b.slug), name: b.name || b.slug }))
    const seen = new Set(listed.map(b => b.slug))
    const extra = rows.filter(r => Number(r.enabled) === 1 && !seen.has(r.slug)).map(r => ({ slug: r.slug, name: r.slug }))
    const bots: FullAutoBot[] = [...listed.map(b => ({ ...b, in_workspace: true })), ...extra.map(b => ({ ...b, in_workspace: false }))].map(b => {
      const row = bySlug.get(b.slug)
      const enabled = Number(row?.enabled ?? 0) === 1
      const mine = grantsFor(b.slug)
      return {
        slug: b.slug,
        name: b.name,
        enabled,
        in_workspace: b.in_workspace,
        updated_at: row?.updated_at ?? null,
        updated_by: row?.updated_by ?? null,
        merge_grants: mine,
        merge_note: mergeNote(enabled, mine),
      }
    })
    return {
      workspace: w.slug,
      name: w.name || w.slug,
      bots,
      on_count: bots.filter(b => b.enabled && b.in_workspace).length,
      audit: fullAutoAudit(db, w.slug, 5),
    }
  })
}

// ── which bot a card is ───────────────────────────────────────────────────────

export type FullAutoCard = OwnedCard & { workspace?: string | null }

/**
 * The chat slugs a card is worked as: its owner bot (`cardOwnerBot`, the one
 * rule) plus the bot named in `agent_context` (the same "owned or worked" pair
 * the standing-merge sweep accepts). Empty for a card no bot works.
 */
export function cardBotSlugs(db: Database.Database, card: FullAutoCard): string[] {
  const out = new Set<string>()
  try {
    for (const s of cardOwnerBot(card, db)?.slugs ?? []) if (s) out.add(slugOf(s))
  } catch {
    /* unreadable registry: fall back to agent_context only */
  }
  const ctx = slugOf(card.agent_context)
  if (ctx && ctx !== DEFAULT_AGENT_CONTEXT) out.add(ctx)
  return [...out]
}

/** Is Full Auto on for the bot working this card, in this card's workspace? Fails closed. */
export function isFullAutoOnForCard(db: Database.Database, card: FullAutoCard, workspace: string | null | undefined = card.workspace): boolean {
  const ws = String(workspace ?? '').trim()
  if (!ws) return false
  const slugs = cardBotSlugs(db, card)
  return slugs.length > 0 && isFullAutoOnForAny(db, ws, slugs)
}

// ── secret asks ───────────────────────────────────────────────────────────────

export interface SecretTriage {
  /** Raise these as owner prompts, exactly as before. */
  ask: string[]
  /** Already held by this card's session: answered without asking the owner. */
  available: string[]
  /** Hard-stop names that are asked even though they are held. */
  hardStop: string[]
}

/**
 * Split a worker's secret request into what still asks the owner and what the
 * card already holds. Full Auto off for the bot working this card (or no bot
 * works it) → everything asks (today's behaviour). `holds(name)` must answer
 * for THIS card's session (workspace + acting user + the D4 key filter) — see
 * routes/objective-needs-secret.ts.
 */
export function triageSecretRequest(
  db: Database.Database,
  card: FullAutoCard,
  workspace: string | null | undefined,
  names: string[],
  holds: (name: string) => boolean,
): SecretTriage {
  if (!isFullAutoOnForCard(db, card, workspace)) return { ask: [...names], available: [], hardStop: [] }
  const out: SecretTriage = { ask: [], available: [], hardStop: [] }
  for (const name of names) {
    if (isHardStopSecretName(name)) {
      out.ask.push(name)
      out.hardStop.push(name)
      continue
    }
    let held = false
    try {
      held = holds(name)
    } catch {
      held = false
    }
    if (held) out.available.push(name)
    else out.ask.push(name)
  }
  return out
}

// ── the worker prompt ─────────────────────────────────────────────────────────

/**
 * The prompt block for a card whose bot has Full Auto on in the card's
 * workspace; '' when off, so the prompt is byte-identical to before.
 */
export function fullAutoPromptBlock(db: Database.Database, card: FullAutoCard): string {
  if (!isFullAutoOnForCard(db, card)) return ''
  return [
    '## Full Auto is on for you in this workspace (obj 901865)',
    '',
    'The owner turned on Full Auto for the bot working this card so routine work does not wait on them. While you work this card:',
    '- Do not stop to ask for routine permission on reversible work inside this card. Do it, then report.',
    '- Do not ask the owner to paste a token or fill a form when the value is already in your environment, the secrets broker, or a connected integration. Use it by NAME. `request_secret` for a name you already hold answers "already available" instead of asking.',
    '- Do not ask the owner to click merge. Open the PR; if you hold a merge grant here, your own card merges after the AI review passes and CI is green. Merged is not deployed.',
    '- Still ask (raise a decision) when the data is genuinely missing, or for any hard stop:',
    ...FULL_AUTO_HARD_STOPS.map(h => `  - ${h.label}`),
    `${FULL_AUTO_NOT_FULL_ACCESS} It never widens what this session may reach: sandboxes, the credential broker, browser limits and workspace walls are unchanged.`,
  ].join('\n')
}
