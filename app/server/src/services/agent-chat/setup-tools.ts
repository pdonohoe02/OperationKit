// ── Admin setup tools for chat bots (obj 902599) ──
//
// A fresh install's setup bot ({brand} Dev) was asked "here is my website, set
// up my branding" and could only answer that it has no web and cannot change
// settings. These tools close that gap for ADMINS, with a person in the loop:
//
//   setup_status           what is set up: branding, email, the built-in bots'
//                          tools and the web-search key (names only)
//   branding_read          the current name, accent, env-locked fields, logo slots
//   branding_from_website  read a public site (SSRF-guarded) and show a PREVIEW:
//                          name, colour swatches, logo thumbnails. Saves nothing.
//   branding_apply         write that preview through the same code as
//                          Settings → Branding, ONLY after the admin confirms
//
// Gate for every call (re-checked per call, never trusted from the model):
// the bot lists `setup`, the person in this chat is an install ADMIN, and the
// turn is a live chat (never a card wake or bot-to-bot wake). branding_apply
// also needs the admin typing in the browser (cookie session) and a message
// from the admin, delivered in THIS turn and sent AFTER the preview, that says
// yes (apply / confirm / go ahead…). The preview card in the chat also has an
// Apply button (admin, browser) that calls the same applyBrandingProposal.
// Nothing here edits the env, the server's files beyond config/branding.json
// and the branding logo folder, or anything else.
import { getDb } from '../../db/index.js'
import { brandingDataDir, envLockedFields, explicitTokenFields, resolveBrandName, resolveBrandTokens, resolvePoweredBy } from '../branding-config.js'
import { UPLOADABLE_SLOTS, findCustomAsset } from '../branding-assets.js'
import {
  BrandingProposalError,
  applyBrandingProposal,
  proposeBrandingFromWebsite,
  readBrandingProposal,
  type BrandingProposal,
} from '../branding-from-website.js'
import { toolsHealth } from '../setup-tools-status.js'
import { emailConfigProblems, loadEmailConfig } from '../mailer/config.js'
import { ToolUseError, effectiveTools, fn, obj, type ToolContext, type ToolOutcome, type ToolSpec } from './tool-types.js'

export const SETUP_TOOL = 'setup'
export const SETUP_FNS: ReadonlySet<string> = new Set(['setup_status', 'branding_read', 'branding_from_website', 'branding_apply'])

const SPECS: ToolSpec[] = [
  fn('setup_status',
    'What is set up on this install right now: branding (custom or default), transactional email, and for each built-in bot whether web page reading, web search (and its search key) and the setup tools are on. Names of missing keys only, never values. Use it to tell an admin what is still missing.',
    obj({})),
  fn('branding_read',
    "The install's current branding: product name, accent colour and the other colour tokens, which fields are locked by the server's environment (OK_BRAND_*), and which logo slots have an uploaded file.",
    obj({})),
  fn('branding_from_website',
    'Read a public company website and prepare a branding PREVIEW from it: the brand name, brand colours (theme-color, brand CSS variables, the most used colours) and logo / icon / favicon files. NOTHING is saved: the preview shows in the chat with colour swatches and logo thumbnails. Then ask the admin to confirm (or to pick another colour / name), and only after they say yes call branding_apply with the returned proposal_id. Private and internal addresses cannot be read.',
    obj({ url: { type: 'string', description: 'The company website, e.g. https://example.com' } }, ['url'])),
  fn('branding_apply',
    "Apply a branding preview made by branding_from_website to this install (name, accent colour, logo files), through the same code as Settings → Branding. Call it ONLY after the admin has explicitly confirmed the preview in a NEW message (\"yes, apply it\"); it is refused in the same turn as the preview and without that confirmation. Fields set by the server's environment are left alone and reported.",
    obj({
      proposal_id: { type: 'string', description: 'The proposal_id branding_from_website returned' },
      name: { type: 'string', description: 'Optional: a different product name the admin asked for ("" keeps the current name)' },
      accent: { type: 'string', description: 'Optional: a different accent the admin picked, #rrggbb (one of the swatches or their own); "" keeps the current accent' },
      logos: { type: 'array', items: { type: 'string', enum: [...UPLOADABLE_SLOTS] }, description: 'Optional: only these logo slots (default: every proposed logo)' },
    }, ['proposal_id'])),
]

/** Words that confirm a preview; a "no"/"don't"/"wait" in the same message wins. */
const CONFIRM_RE = /\b(yes|yep|yeah|yup|sure|ok(ay)?|apply( it)?|confirm(ed)?|approve[ds]?|go ahead|do it|looks (good|great|right)|perfect|ship it|use (it|that|these|those|this))\b/i
const DENY_RE = /\b(no|nope|don'?t|do not|wait|stop|cancel|not yet|hold( on| off)?|change|instead)\b/i

export function isConfirmation(text: string): boolean {
  const t = text.trim()
  if (!t || t.length > 600) return false
  return CONFIRM_RE.test(t) && !DENY_RE.test(t)
}

function wake(ctx: ToolContext): boolean {
  return !!(ctx.cardWake || ctx.botWake)
}

function isAdmin(userId: number): boolean {
  try {
    const role = (getDb().prepare('SELECT role FROM users WHERE id = ?').get(userId) as { role?: string } | undefined)?.role
    return role === 'admin'
  } catch {
    return false
  }
}

/** Null when the setup tools may run in this turn, else why not. */
export function setupGate(ctx: ToolContext): string | null {
  if (!effectiveTools(ctx.agent).includes(SETUP_TOOL)) return 'This bot does not have the setup tools (bot settings → tools → Setup and branding).'
  if (wake(ctx)) return 'The setup tools work only in a live chat with an admin, not on a wake.'
  if (!isAdmin(ctx.userId)) return 'The setup tools act only for an admin of this install.'
  return null
}

/** The setup specs for a bot that lists the tool, whoever is chatting (catalogue checks). */
export function setupToolSpecsFor(agent: ToolContext['agent']): ToolSpec[] {
  return effectiveTools(agent).includes(SETUP_TOOL) ? SPECS.map(s => ({ ...s, function: { ...s.function } })) : []
}

/** The setup tools for this turn: [] unless the gate is open. */
export function setupToolSpecs(ctx: ToolContext): ToolSpec[] {
  if (setupGate(ctx)) return []
  return SPECS.map(s => ({ ...s, function: { ...s.function } }))
}

export const SETUP_PROMPT_LINE = [
  "- You have this install's admin setup tools: setup_status, branding_read, branding_from_website and branding_apply.",
  '  When the admin gives you their website for branding: call branding_from_website, describe the preview in two lines (name, the accent colour, which logos were found, anything env-locked), and ask them to confirm or pick another colour. Apply it with branding_apply only after they say yes in a new message, or they can press Apply on the preview card.',
  '  Branding is stored by the server in config/branding.json and the branding logo folder; OK_BRAND_* environment variables win over both and cannot be changed from chat.',
].join('\n')

function brandingNow() {
  const dir = brandingDataDir()
  return {
    name: resolveBrandName(),
    tokens: resolveBrandTokens(),
    explicit_token_fields: explicitTokenFields(),
    env_locked_fields: envLockedFields(),
    powered_by: resolvePoweredBy(),
    logos_set: UPLOADABLE_SLOTS.filter(s => !!findCustomAsset(s, dir)),
    logos_missing: UPLOADABLE_SLOTS.filter(s => !findCustomAsset(s, dir)),
    stored_in: 'config/branding.json (name, colours) and the branding folder next to the database (logo files); env OK_BRAND_* wins over both',
    panel: 'Settings → Branding (/settings/branding)',
  }
}

function previewForModel(p: BrandingProposal) {
  return {
    proposal_id: p.id,
    website: p.final_url,
    name: p.name,
    name_found_in: p.name_source,
    accent: p.accent,
    colours: p.colors.map(c => ({ hex: c.hex, from: c.source })),
    logos: p.logos.map(l => ({ slot: l.slot, file_type: l.ext, from: l.source_url })),
    notes: p.notes,
    env_locked_fields: p.env_locked,
    current: p.current,
    next: 'Nothing is saved yet. Show this preview, then ask the admin to confirm. Call branding_apply only after they say yes in a new message.',
  }
}

/** The newest message the person had sent when this turn started (null on a turn with none). */
function latestTurnMessage(ctx: ToolContext): { id: number; content: string } | null {
  const ids = (ctx.turnMessageIds ?? []).filter(n => Number.isInteger(n) && n > 0)
  if (!ids.length) return null
  const max = Math.max(...ids)
  try {
    const row = getDb().prepare("SELECT id, content FROM agent_chat_messages WHERE id = ? AND user_id = ? AND role = 'user'").get(max, ctx.userId) as { id: number; content: string } | undefined
    return row ?? null
  } catch {
    return null
  }
}

/**
 * Has the admin confirmed this proposal? Their latest message in THIS turn must
 * come after the preview, be theirs, and say yes. Exported for tests.
 */
export function confirmationRefusal(ctx: ToolContext, p: BrandingProposal): string | null {
  if (!ctx.browserSession) return 'Branding can be applied from chat only when an admin types in the app in the browser. Press Apply on the preview card instead.'
  if (p.created_by_user_id !== null && p.created_by_user_id !== ctx.userId) return 'This preview was made for another person; ask for a new one.'
  const msg = latestTurnMessage(ctx)
  if (!msg || (p.after_message_id !== null && msg.id <= p.after_message_id)) {
    return 'Not confirmed yet: show the preview and wait for the admin to say yes in a new message (or press Apply on the preview card).'
  }
  if (!isConfirmation(msg.content)) return 'The admin has not clearly confirmed this preview. Ask them: apply it as shown, or change something first?'
  return null
}

export async function runSetupTool(ctx: ToolContext, fnName: string, args: Record<string, unknown>): Promise<ToolOutcome> {
  const refused = setupGate(ctx)
  if (refused) throw new ToolUseError(refused)
  try {
    switch (fnName) {
      case 'setup_status': {
        const health = toolsHealth()
        const b = brandingNow()
        let email: { configured: boolean; problems: string[] } = { configured: false, problems: [] }
        try {
          const cfg = loadEmailConfig()
          const problems = emailConfigProblems(cfg)
          email = { configured: problems.length === 0, problems }
        } catch { /* reported as not configured */ }
        const missing = health.bots.flatMap(x => x.missing.map(t => `${x.name}: ${t}`))
        return {
          result: {
            branding: { customised: b.name !== 'Operation Kit' || b.logos_set.length > 0, name: b.name, accent: b.tokens.accent, logos_set: b.logos_set, env_locked_fields: b.env_locked_fields },
            email,
            bots: health.bots,
            web_search: health.web_search.available
              ? { ready: true, backends: health.web_search.backends }
              : { ready: false, add_one_of_these_keys_in_settings_secrets: health.web_search.keys },
            tools_missing: missing,
            where: 'Setup (/setup) shows the same check, with Turn on buttons.',
          },
          summary: `Checked setup: ${missing.length ? `${missing.length} tool${missing.length === 1 ? '' : 's'} off` : 'bot tools on'}, web search ${health.web_search.available ? 'ready' : 'needs a key'}, email ${email.configured ? 'set up' : 'not set up'}`,
        }
      }
      case 'branding_read':
        return { result: brandingNow(), summary: 'Read the current branding' }
      case 'branding_from_website': {
        const ids = (ctx.turnMessageIds ?? []).filter(n => Number.isInteger(n) && n > 0)
        const p = await proposeBrandingFromWebsite(
          { url: args.url, userId: ctx.userId, username: ctx.username, agentSlug: ctx.agent.slug, afterMessageId: ids.length ? Math.max(...ids) : null },
          { ...(ctx.web?.pageFetch ? { fetch: ctx.web.pageFetch } : {}), ...(ctx.web?.env ? { env: ctx.web.env } : {}), signal: ctx.web?.signal },
        )
        return {
          result: previewForModel(p),
          summary: `Branding preview from ${new URL(p.final_url).hostname}: ${p.name ?? 'no name found'}, ${p.accent ?? 'no colour found'}, ${p.logos.length} logo file${p.logos.length === 1 ? '' : 's'}`,
          branding_proposal_id: p.id,
        }
      }
      case 'branding_apply': {
        const id = typeof args.proposal_id === 'string' ? args.proposal_id.trim() : ''
        if (!id) throw new ToolUseError('"proposal_id" is required (from branding_from_website).')
        const p = readBrandingProposal(id)
        const notYet = confirmationRefusal(ctx, p)
        if (notYet) throw new ToolUseError(notYet)
        const { applied } = applyBrandingProposal(id, {
          actor: `user:${ctx.userId}`,
          actorUserId: ctx.userId,
          via: `chat:${ctx.agent.slug} branding_apply`,
          choice: {
            ...(typeof args.name === 'string' ? { name: args.name } : {}),
            ...(typeof args.accent === 'string' ? { accent: args.accent } : {}),
            ...(Array.isArray(args.logos) ? { logos: args.logos.filter((s): s is string => typeof s === 'string') } : {}),
          },
        })
        const parts = [applied.name ? `name "${applied.name}"` : '', applied.accent ? `accent ${applied.accent}` : '', applied.logos.length ? `logos: ${applied.logos.join(', ')}` : ''].filter(Boolean)
        return {
          result: { applied, note: applied.skipped_env_locked.length ? `Left alone because the server's environment sets them (OK_BRAND_*): ${applied.skipped_env_locked.join(', ')}. Whoever runs the server changes those.` : 'Applied. The page picks it up on the next reload.' },
          summary: `Applied branding${parts.length ? `: ${parts.join(', ')}` : ' (nothing changed)'}${applied.skipped_env_locked.length ? `; env-locked: ${applied.skipped_env_locked.join(', ')}` : ''}`,
          branding_proposal_id: p.id,
        }
      }
    }
  } catch (err) {
    if (err instanceof BrandingProposalError) throw new ToolUseError(err.message)
    throw err
  }
  throw new ToolUseError(`Unknown tool "${fnName}".`)
}
