// ── A browser tool for chat (obj 901027) ──
//
// Phase 1 of the browser-tooling recommendation (decisions/2026-11-15-agent-
// browser-tooling.md, obj 901022): Playwright MCP stays the one browser
// driver, but chat bots (any model — Grok, OpenAI, Claude — through
// agent-chat/engine.ts's ChatProvider tool-calling loop) have no browser tool
// at all today, because MCP's stdio-subprocess model only maps onto a Claude
// Code CLI spawn. This is the Node-side tool wrapper that gap calls for: the
// SAME pinned Chromium (lib/browser-pins.ts) under the SAME egress guard /
// sandbox policy (lib/browser-policy.ts, services/browser-egress-proxy.ts)
// the reviewer's Playwright MCP uses, one disposable page per call, never a
// persistent profile (phase 2 of the recommendation, not built here).
//
// Isolation. Since obj 901742 (public issue #154) the browser runs ONLY in the
// separate, secret-free card-browser container: this tool speaks MCP to the
// container's chat endpoint (CARD_BROWSER_CHAT_SERVICE_URL); the app image has
// no Chromium and no playwright-core, so with no URL set the tool is refused.
//   - OS sandbox: ALWAYS on. `CARD_BROWSER_SANDBOX=off` used to just add
//     `--no-sandbox` and keep going; it now REFUSES (fail closed) — see
//     `hostCardBrowser` below.
//   - Egress: the chat endpoint has its OWN guard in the container, forced to
//     `strictChatBrowserPolicy` (`allowLoopback: false, allowPrivateNetwork:
//     false, allowMetadata: false`) no matter what this install's reviewer
//     policy says — the reviewer's guard may legitimately allow loopback to
//     preview the install's own site; the chat browser never does. On top of
//     that, `assertPublicDestination` below independently resolves and
//     refuses loopback/private/metadata destinations before the browser ever
//     opens the page, for the FIRST request only (a redirect still needs the
//     guard's per-hop check). Fails CLOSED: refused if the egress guard is
//     switched off (`CARD_BROWSER_EGRESS_GUARD=off`).
//
// Reach: `id` is optional. Named, it must be a card this bot owns or has Full
// access to (sandboxCardAccess, card-sandbox-tools.ts — which itself now also
// requires the bot to be allowed to use that workspace and the chatting
// person to be a member of it) — so a bot cannot use the browser to peek at a
// sibling bot's work, or at a card in a workspace the chatting person cannot
// see, either. Omitted, it is a plain public-web screenshot tool, still fenced
// by the egress guard (so it can never reach the private network or cloud
// metadata regardless).
//
// The screenshot itself is never inlined to the model as a multi-megabyte
// base64 data URL. It is stored in `agent_chat_sandbox_screenshots` (same
// per-person-ownership shape as `agent_chat_attachments`) and served through
// one authenticated route, `GET /api/agent-chat/sandbox-screenshots/:id`; the
// tool result carries only a reference (id + url + metadata).
//
// `card_browser` is explicit opt-in (EXPLICIT_ONLY_TOOLS, tool-names.ts) —
// "all tools" does NOT grant it, matching `card_sandbox`: a browser that can
// reach arbitrary URLs and whose output used to be an unbounded data URL is
// not something a bot should gain just because an admin ticked "all".
//
// Every call — allowed, refused, or failed — is one row in
// agent_chat_sandbox_audit (ability `browser_screenshot`), same table and
// shape card-sandbox-tools.ts writes.
import { getDb } from '../../db/index.js'
import type { Objective } from '@operationkit/shared'
import { isLoopbackAddress, isMetadataAddress, isPrivateAddress, resolveBrowserPolicy, strictChatBrowserPolicy } from '../../lib/browser-policy.js'
import { resolveTarget } from '../browser-egress-proxy.js'
import { CardBrowserRefusedError, cardBrowserServiceUrl, remoteCardBrowserScreenshot } from '../../lib/card-browser-service.js'
import { saveSandboxScreenshot } from './sandbox-screenshots.js'
import { sandboxCardAccess, writeSandboxAudit } from './card-sandbox-tools.js'
import { agentHasTool, ToolUseError, type ToolContext, type ToolOutcome, type ToolSpec } from './tool-types.js'

// ── the chat browser's OWN egress guard (obj 901027 security review, point B.2) ──
//
// The chat browser never shares the reviewer's guard (which may allow
// loopback to preview this install's own site). Since obj 901742 its guard
// lives in the card-browser container, in front of the chat endpoint, always
// under the strict policy below.

/**
 * The chat browser's policy is the install's own (for which public origins it
 * may reach) with loopback/private/metadata ALWAYS stripped back to refused —
 * exported so a test can prove this independent of starting a real proxy.
 */
// Lives in lib/browser-policy.ts since obj 901742: the separate card-browser
// container serves the chat endpoint under the SAME strict policy.
export { strictChatBrowserPolicy }

function obj(props: Record<string, unknown>, required: string[] = []): Record<string, unknown> {
  return { type: 'object', properties: props, required, additionalProperties: false }
}
function fn(name: string, description: string, parameters: Record<string, unknown>): ToolSpec {
  return { type: 'function', function: { name, description, parameters } }
}

const BROWSER_SPECS: ToolSpec[] = [
  fn(
    'browser_screenshot',
    'Open a web page in a disposable headless browser and take a screenshot. Use it to check what a page actually looks like, verify a deploy, or look at a card\'s live preview — you have no browser otherwise. This tool has its OWN strict network guard: loopback, private-network and cloud-metadata addresses are ALWAYS refused, on every redirect hop, regardless of this install\'s other browser settings. By default it can open any public web page; an install can narrow it to its own domain and allowed origins (BROWSER_BOTS_PUBLIC_WEB=off), and then an address outside that list is refused.',
    obj(
      {
        url: { type: 'string', description: 'Full http(s) URL to open' },
        id: { type: 'integer', description: 'Optional: the card number this check is for. If given, you must own that card or have Full access to its workspace.' },
        width: { type: 'integer', minimum: 320, maximum: 1920, description: 'Viewport width in px. Default 1280' },
        height: { type: 'integer', minimum: 240, maximum: 1920, description: 'Viewport height in px. Default 800' },
        wait_ms: { type: 'integer', minimum: 0, maximum: 5000, description: 'Extra wait after the page loads before the screenshot, ms. Default 0' },
      },
      ['url'],
    ),
  ),
]

export const CARD_BROWSER_FNS: ReadonlySet<string> = new Set(BROWSER_SPECS.map(s => s.function.name))

export function cardBrowserToolSpecs(ctx: Pick<ToolContext, 'agent'>): ToolSpec[] {
  return agentHasTool(ctx.agent, 'card_browser') ? BROWSER_SPECS : []
}

export interface BrowserScreenshot {
  finalUrl: string
  pngBase64: string
  widthPx: number
  heightPx: number
  bytes: number
}

/** Injectable so tests never need a real Chromium or network. */
export type CardBrowserHost = (
  url: string,
  opts: { widthPx: number; heightPx: number; waitMs: number; timeoutMs: number },
) => Promise<BrowserScreenshot>

/**
 * Independent of whatever this install's reviewer-browser policy allows
 * (`CARD_BROWSER_ALLOW_LOOPBACK`/`_ALLOW_PRIVATE_NETWORK` can both default
 * on), the CHAT browser always refuses a destination that resolves to
 * loopback, a private/CGNAT/link-local address, or cloud metadata. This is a
 * check the tool makes ITSELF — ahead of, and independent from, whatever the
 * shared egress guard's own policy would have allowed — so a loose reviewer
 * policy can never let a chat bot screenshot `localhost:3002/api/internal/...`
 * or another loopback/private service.
 */
export async function assertPublicDestination(url: URL): Promise<void> {
  const host = url.hostname
  let ips: string[]
  try {
    ips = await resolveTarget(host)
  } catch (err) {
    throw new ToolUseError(`Could not resolve ${host}: ${(err as Error).message}`)
  }
  if (ips.length === 0) throw new ToolUseError(`${host} resolved to no addresses.`)
  for (const ip of ips) {
    if (isLoopbackAddress(ip) || isPrivateAddress(ip) || isMetadataAddress(ip)) {
      throw new ToolUseError(
        `The chat browser may not open ${host} (resolves to ${ip}): loopback, private-network and cloud-metadata destinations are always refused, whatever this install's reviewer-browser loopback setting is.`,
      )
    }
  }
}

/** The real host: one screenshot through the card-browser container's strict chat endpoint. Fails closed if the OS sandbox or the egress guard is off, or no container is configured. */
export const hostCardBrowser: CardBrowserHost = async (url, opts) => {
  const policy = resolveBrowserPolicy()
  if (!policy.sandbox) {
    // obj 901027 security review, point B.1: this used to add --no-sandbox
    // and launch anyway. A renderer escape with no OS sandbox on top is the
    // worst case this tool can cause — refuse rather than take that risk
    // (the card-browser container forces the sandbox on for this endpoint too).
    throw new ToolUseError('CARD_BROWSER_SANDBOX=off on this install disables the Chromium OS sandbox. The chat browser tool refuses rather than run an unsandboxed renderer.')
  }
  if (!policy.egressGuard) {
    throw new ToolUseError('The browser egress guard is disabled on this install (CARD_BROWSER_EGRESS_GUARD=off), so the chat browser tool is refused rather than launching with unrestricted network access.')
  }
  // obj 901742 (public issue #154): the browser runs in its own secret-free
  // container, which serves this tool on a separate MCP endpoint under the
  // SAME strict chat policy, behind its own guard. Nothing launches here.
  const remote = cardBrowserServiceUrl('chat')
  if (remote) {
    try {
      return await remoteCardBrowserScreenshot(remote, url, opts)
    } catch (err) {
      if (err instanceof CardBrowserRefusedError) throw new ToolUseError(err.message)
      throw new ToolUseError(`The card browser container could not take the screenshot: ${(err as Error).message}`)
    }
  }
  // Since obj 901742 the app image carries no browser at all (no Chromium,
  // no playwright-core): without the card-browser container there is nothing
  // to launch, so the tool is refused.
  throw new ToolUseError('No browser is available: CARD_BROWSER_CHAT_SERVICE_URL is not set, and the app container carries no browser (the card browser runs in its own container).')
}

const MAX_SCREENSHOT_BYTES = 3 * 1024 * 1024

/** Injectable so tests never need real DNS/network to prove the refusal rules. */
export type DestinationGuard = (url: URL) => Promise<void>

export async function runCardBrowserTool(
  ctx: ToolContext,
  fnName: string,
  args: Record<string, unknown>,
  host: CardBrowserHost = hostCardBrowser,
  guard: DestinationGuard = assertPublicDestination,
): Promise<ToolOutcome> {
  if (!CARD_BROWSER_FNS.has(fnName)) throw new ToolUseError(`Unknown tool "${fnName}".`)
  if (!agentHasTool(ctx.agent, 'card_browser')) throw new ToolUseError(`Tool "${fnName}" is not allowed for this agent.`)

  const rawUrl = typeof args.url === 'string' ? args.url.trim() : ''
  let url: URL
  try {
    url = new URL(rawUrl)
  } catch {
    throw new ToolUseError('"url" must be a full http(s) URL.')
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new ToolUseError('Only http(s) URLs can be opened.')

  let workspace: string | null = null
  let objectiveId: number | undefined
  if (args.id !== undefined && args.id !== null) {
    const id = Math.trunc(Number(args.id))
    if (!Number.isInteger(id) || id <= 0) throw new ToolUseError('id must be a card number.')
    const row = getDb().prepare('SELECT * FROM objectives WHERE id = ? AND deleted_at IS NULL').get(id) as (Objective & { owner_bot?: string | null }) | undefined
    if (!row || !sandboxCardAccess(ctx, row)) {
      writeSandboxAudit({
        event: 'ability_refused', slug: ctx.agent.slug, workspace: row?.workspace ?? null, actor_user_id: ctx.userId, ability: fnName, objective_id: id,
        detail: row ? 'bot does not own this card and has no Full access to its workspace' : 'card not found',
      })
      throw new ToolUseError(`Card #${id} is not a sandbox ${ctx.agent.name || ctx.agent.slug} may reach. It must own the card (be its worker or owner_bot) or have Full access to its workspace.`)
    }
    workspace = row.workspace
    objectiveId = row.id
  }

  const widthPx = Math.min(1920, Math.max(320, Math.trunc(Number(args.width)) || 1280))
  const heightPx = Math.min(1920, Math.max(240, Math.trunc(Number(args.height)) || 800))
  const waitMs = Math.min(5000, Math.max(0, Math.trunc(Number(args.wait_ms)) || 0))

  try {
    await guard(url)
    const shot = await host(url.toString(), { widthPx, heightPx, waitMs, timeoutMs: 20_000 })
    if (shot.bytes > MAX_SCREENSHOT_BYTES) {
      throw new ToolUseError(`The screenshot is ${Math.round(shot.bytes / 1024)} KB, too large to return. Try a smaller width/height.`)
    }
    const stored = saveSandboxScreenshot({
      userId: ctx.userId,
      slug: ctx.agent.slug,
      objectiveId: objectiveId ?? null,
      finalUrl: shot.finalUrl,
      bytes: Buffer.from(shot.pngBase64, 'base64'),
    })
    writeSandboxAudit({ event: 'ability_used', slug: ctx.agent.slug, workspace, actor_user_id: ctx.userId, ability: fnName, objective_id: objectiveId ?? null, detail: `screenshot of ${url.hostname}${url.pathname}` })
    return {
      result: {
        url: rawUrl,
        final_url: shot.finalUrl,
        width: shot.widthPx,
        height: shot.heightPx,
        bytes: shot.bytes,
        screenshot_id: stored.id,
        screenshot_url: stored.url,
      },
      summary: `Screenshotted ${url.hostname}${url.pathname}`,
      ...(objectiveId ? { objective_id: objectiveId } : {}),
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    writeSandboxAudit({ event: 'ability_refused', slug: ctx.agent.slug, workspace, actor_user_id: ctx.userId, ability: fnName, objective_id: objectiveId ?? null, detail: message.slice(0, 300) })
    if (err instanceof ToolUseError) throw err
    throw new ToolUseError(`The browser could not open that page: ${message.slice(0, 300)}`)
  }
}
