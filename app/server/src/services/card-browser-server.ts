/**
 * card-browser-server.ts — the process that runs INSIDE the separate,
 * secret-free card-browser container (obj 901742, public issue #154).
 *
 * WHY. The card browser was sandboxed and egress-restricted (obj 900024) but
 * still ran in the APP container, next to the secrets store, the database,
 * the seat logins and the docker API. A Chromium compromise there inherited the
 * app's reach instead of its own. Now the browser lives in its own image
 * (`app/browser/Dockerfile` → `ok-card-browser:local`) and its own container,
 * with no secrets in its environment, no volumes, no docker access, and only
 * two networks: an internal one it shares with the app alone, and an egress
 * one it shares with nobody. The app image no longer carries Chromium at all.
 *
 * WHAT RUNS HERE. Two Playwright MCP servers, each behind its OWN egress guard
 * (the same `browser-egress-proxy.ts` code, from a copy of the same source):
 *
 *   review  :8931  the reviewer / design-arena browser. Policy = this install's
 *                  card-browser policy (resolveBrowserPolicy), unchanged. An
 *                  allowed loopback destination is forwarded to the app
 *                  container (CARD_BROWSER_LOOPBACK_UPSTREAM), because
 *                  "localhost" for the reviewer always meant the app's box.
 *   chat   :8932   the chat bots' `browser_screenshot` tool. Policy = the
 *                  strict chat policy (strictChatBrowserPolicy): loopback,
 *                  private network and cloud metadata always refused; any
 *                  public page allowed unless CARD_BROWSER_CHAT_PUBLIC_WEB=off.
 *
 * The app reaches the browser over the same interface it has always used: the
 * Playwright MCP tools (`browser_navigate`, `browser_take_screenshot`, …). Only
 * the transport changed, from a stdio child of the session to MCP over HTTP on
 * the internal network (`CARD_BROWSER_SERVICE_URL` / `_CHAT_SERVICE_URL` in the
 * app). Every client gets an isolated, in-memory browser context.
 *
 * FAIL CLOSED. The process refuses to start when its environment carries a
 * secret-looking name (a mis-set env_file would otherwise smuggle the app's
 * keys back in), when the egress guard is switched off (in this container the
 * guard is the boundary, not an option), or when Chromium is missing. If a
 * guard or an MCP server dies, the whole process exits so the container
 * restarts rather than serving a browser without its guard.
 *
 * Honest limit: the guard fences the BROWSER. Anything that can already drive
 * the MCP endpoint (the app, on the internal network) can run Playwright code
 * here; that is the app's own reach, and this container holds nothing of the
 * app's to take.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import crypto from 'node:crypto'
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { BROWSER_CLEAN_PATH, GLOBAL_NODE_MODULES, PLAYWRIGHT_BROWSERS_ROOT, buildPlaywrightMcpArgs, resolveChromiumBinary } from '../lib/card-browser.js'
import { LOOPBACK_ORIGINS, chatBrowserPublicWeb, resolveBrowserPolicy, strictChatBrowserPolicy, type BrowserPolicy } from '../lib/browser-policy.js'
import { isConnectorCredentialEnvKey } from '../lib/connector-credential-env.js'
import { startBrowserEgressProxy, type EgressProxyHandle } from './browser-egress-proxy.js'

/** Reviewer / arena MCP endpoint (HTTP, internal network only). */
export const CARD_BROWSER_REVIEW_MCP_PORT = 8931
/** Chat-bot screenshot MCP endpoint (HTTP, internal network only). */
export const CARD_BROWSER_CHAT_MCP_PORT = 8932
/** Loopback ports of the two guards inside the container. */
export const CARD_BROWSER_REVIEW_GUARD_PORT = 3099
export const CARD_BROWSER_CHAT_GUARD_PORT = 3097
/** The compose service name the app reaches the container by. */
export const DEFAULT_CARD_BROWSER_SERVICE_HOST = 'card-browser'

export interface CardBrowserEndpoint {
  name: 'review' | 'chat'
  mcpPort: number
  guardPort: number
  policy: BrowserPolicy
  /** Where an allowed loopback destination is dialled (the app container), or null. */
  loopbackUpstream: string | null
}

export interface CardBrowserServerConfig {
  /** Host name(s) the MCP servers answer to (Playwright MCP's DNS-rebinding check). */
  serviceHost: string
  endpoints: CardBrowserEndpoint[]
  warnings: string[]
}

/**
 * A name that looks like a credential. The card-browser container needs none,
 * so ANY of these in its environment is a misconfiguration (an `env_file`, a
 * copied `environment:` block) and the server refuses to start.
 */
const SECRET_NAME = /(SECRET|TOKEN|PASSW|(^|_)KEY($|_)|APIKEY|CREDENTIAL|ENCRYPT|COOKIE|SESSION|AUTH|JWT|KEK|DSN|DATABASE_URL|_PAT$|^PAT_)/i

/** Every env var name in `env` that looks like a secret or a connector credential. */
export function secretLikeEnvNames(env: NodeJS.ProcessEnv): string[] {
  return Object.keys(env)
    .filter((k) => SECRET_NAME.test(k) || isConnectorCredentialEnvKey(k))
    .sort()
}

function port(raw: string | undefined, fallback: number): number {
  const n = Number(raw)
  return Number.isInteger(n) && n > 0 && n < 65536 ? n : fallback
}

/** A host name for the loopback upstream / allowed host: plain DNS label syntax only. */
function hostName(raw: string | undefined): string | null {
  const v = (raw || '').trim().toLowerCase()
  return /^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$/.test(v) ? v : null
}

/**
 * The two endpoints this container serves, from its (secret-free) env. Pure:
 * no sockets, no files, so it is unit-tested directly.
 */
export function resolveCardBrowserServerConfig(env: NodeJS.ProcessEnv = process.env): CardBrowserServerConfig {
  const warnings: string[] = []
  const base = resolveBrowserPolicy(env)
  warnings.push(...base.warnings)
  const serviceHost = hostName(env.CARD_BROWSER_SERVICE_HOST) ?? DEFAULT_CARD_BROWSER_SERVICE_HOST
  const upstream = hostName(env.CARD_BROWSER_LOOPBACK_UPSTREAM)
  if ((env.CARD_BROWSER_LOOPBACK_UPSTREAM || '').trim() && !upstream) {
    warnings.push(`CARD_BROWSER_LOOPBACK_UPSTREAM=${JSON.stringify(env.CARD_BROWSER_LOOPBACK_UPSTREAM)} is not a host name; loopback is refused`)
  }

  const loop = new Set<string>(LOOPBACK_ORIGINS)
  let review: BrowserPolicy = base
  if (base.allowLoopback && !upstream) {
    // Loopback here would mean THIS container (its own MCP and guard ports),
    // never a preview server. Without an upstream there is nothing to forward to.
    review = { ...base, allowLoopback: false, allowedOrigins: base.allowedOrigins.filter((o) => !loop.has(o)) }
    warnings.push('loopback refused: CARD_BROWSER_LOOPBACK_UPSTREAM is not set, so localhost would be the browser container itself')
  }
  // The chat endpoint never reaches loopback/private/metadata, and never runs
  // without the OS sandbox (same rule hostCardBrowser enforces in the app).
  // Playwright's own origin list drops localhost too, so it agrees with the guard.
  // obj 902618: by default the chat browser may open any PUBLIC page ('*'); the
  // guard still refuses loopback / private / metadata by resolved address.
  const chat: BrowserPolicy = {
    ...strictChatBrowserPolicy(base),
    sandbox: true,
    allowedOrigins: chatBrowserPublicWeb(env) ? ['*'] : base.allowedOrigins.filter((o) => !loop.has(o)),
  }

  return {
    serviceHost,
    warnings,
    endpoints: [
      {
        name: 'review',
        mcpPort: port(env.CARD_BROWSER_MCP_PORT, CARD_BROWSER_REVIEW_MCP_PORT),
        guardPort: port(env.CARD_BROWSER_GUARD_PORT, CARD_BROWSER_REVIEW_GUARD_PORT),
        policy: review,
        loopbackUpstream: review.allowLoopback ? upstream : null,
      },
      {
        name: 'chat',
        mcpPort: port(env.CARD_BROWSER_CHAT_MCP_PORT, CARD_BROWSER_CHAT_MCP_PORT),
        guardPort: port(env.CARD_BROWSER_CHAT_GUARD_PORT, CARD_BROWSER_CHAT_GUARD_PORT),
        policy: chat,
        loopbackUpstream: null,
      },
    ],
  }
}

/**
 * The `@playwright/mcp` CLI arguments for one endpoint: the SHARED launch
 * contract (buildPlaywrightMcpArgs — pinned Chromium, headless, no service
 * workers, sandbox, origin lists, the guard as proxy) minus its `npx` prefix
 * and persistent profile, plus HTTP transport on the internal network.
 */
export function buildCardBrowserServerMcpArgs(ep: CardBrowserEndpoint, serviceHost: string, chromiumBin: string, outputDir: string, storageState: string | null = null): string[] {
  const shared = buildPlaywrightMcpArgs('-', chromiumBin, ep.policy, ep.guardPort)
  const args: string[] = []
  for (let i = 0; i < shared.length; i++) {
    const a = shared[i]
    if (a === '-y' || a.startsWith('@playwright/mcp@')) continue
    if (a === '--user-data-dir') { i++; continue }
    if (a === '--proxy-bypass') { i++; continue }
    args.push(a)
  }
  args.push(
    // Every client (one reviewer session, one chat screenshot) gets its own
    // in-memory profile; nothing persists between them.
    '--isolated',
    // Loopback ALWAYS goes through the guard here: Chromium's default bypass
    // would otherwise reach this container's own MCP and guard ports.
    '--proxy-bypass', '<-loopback>',
    '--port', String(ep.mcpPort),
    '--host', '0.0.0.0',
    // Playwright MCP compares the full Host header (name:port) against this
    // list (DNS-rebinding guard): the app's name for us, plus on-box probes.
    '--allowed-hosts', [serviceHost, 'localhost', '127.0.0.1'].map((h) => `${h}:${ep.mcpPort}`).join(','),
    '--output-dir', outputDir,
  )
  // obj 902618: saved logins. Each client still gets its OWN isolated context,
  // seeded from this file, so nothing one session does reaches another.
  if (storageState) args.push('--storage-state', storageState)
  return args
}

/** An empty Playwright storage state: no cookies, no local storage. */
export const EMPTY_STORAGE_STATE = '{"cookies":[],"origins":[]}\n'

/** Largest saved-logins file the control port accepts (bytes). */
export const SAVED_LOGINS_MAX_BYTES = 1024 * 1024
/** The control port the app pushes saved logins to (internal network only). */
export const SAVED_LOGINS_CONTROL_PORT = 8939

/**
 * Saved logins (obj 902618). This container has NO volume (obj 901742), so it
 * keeps nothing across a restart by itself. The saved logins live in the APP's
 * data volume, and the app hands them over on the control port
 * (`services/card-browser-saved-logins.ts`): a Playwright storage state per
 * endpoint (cookies + local storage) that every isolated session starts from.
 *
 * Returns the parsed text when it is a storage state ({cookies:[], origins:[]}),
 * else an error. Never throws.
 */
export function validateStorageState(text: string): { ok: true; text: string } | { ok: false; error: string } {
  if (Buffer.byteLength(text, 'utf8') > SAVED_LOGINS_MAX_BYTES) return { ok: false, error: 'too large' }
  try {
    const v = JSON.parse(text) as { cookies?: unknown; origins?: unknown }
    if (!v || typeof v !== 'object' || !Array.isArray(v.cookies) || !Array.isArray(v.origins)) {
      return { ok: false, error: 'not a Playwright storage state ({cookies:[], origins:[]})' }
    }
    return { ok: true, text }
  } catch {
    return { ok: false, error: 'not JSON' }
  }
}

export function sha256Hex(text: string): string {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex')
}

export interface SavedLoginsState { sha256: string; from_app: boolean; at: string }

/**
 * The control server: `GET /saved-logins` (what each endpoint started from, as
 * a hash — never the contents) and `PUT /saved-logins/<endpoint>` (the app's
 * file; a changed one restarts that endpoint's MCP server with it). It listens
 * on the container's networks, which only the app shares (`ok-browser` is
 * internal; `ok-browser-egress` has nothing else on it). It holds no secret and
 * returns no login.
 */
export function createSavedLoginsControlServer(opts: {
  endpoints: string[]
  state: () => Record<string, SavedLoginsState>
  apply: (name: string, text: string) => Promise<boolean>
}): http.Server {
  return http.createServer((req, res) => {
    const send = (code: number, body: unknown) => {
      res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
      res.end(JSON.stringify(body))
    }
    const url = (req.url || '').split('?')[0]
    if (req.method === 'GET' && url === '/saved-logins') return send(200, { endpoints: opts.state() })
    const m = /^\/saved-logins\/([a-z]+)$/.exec(url)
    if (!m || req.method !== 'PUT') return send(404, { error: 'not_found' })
    const name = m[1]
    if (!opts.endpoints.includes(name)) return send(404, { error: 'unknown_endpoint' })
    const chunks: Buffer[] = []
    let size = 0
    let tooBig = false
    req.on('data', (c: Buffer) => {
      size += c.length
      if (size > SAVED_LOGINS_MAX_BYTES) { tooBig = true; return }
      chunks.push(c)
    })
    req.on('end', () => {
      if (tooBig) return send(413, { error: 'too_large' })
      const v = validateStorageState(Buffer.concat(chunks).toString('utf8'))
      if (!v.ok) return send(400, { error: v.error })
      opts.apply(name, v.text).then(
        (changed) => send(200, { ok: true, changed, sha256: sha256Hex(v.text) }),
        (err: Error) => send(500, { error: err.message.slice(0, 200) }),
      )
    })
  })
}

/** The ONLY environment the MCP server (and so Chromium) is started with. */
export function cardBrowserChildEnv(home: string): Record<string, string> {
  return { PATH: BROWSER_CLEAN_PATH, HOME: home, LANG: 'C.UTF-8', PLAYWRIGHT_BROWSERS_PATH: PLAYWRIGHT_BROWSERS_ROOT }
}

/** Path of the pinned `@playwright/mcp` CLI in the image's global modules. */
export function playwrightMcpCli(root: string = GLOBAL_NODE_MODULES): string {
  return path.join(root, '@playwright', 'mcp', 'cli.js')
}

/** Start the container's guards and MCP servers. Exits the process if any of them stops. */
export async function main(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const leaked = secretLikeEnvNames(env)
  if (leaked.length) {
    console.error(`[card-browser] REFUSING to start: this container must hold no secrets, but its environment has ${leaked.join(', ')}. Remove them from the card-browser service.`)
    process.exit(2)
  }
  const cfg = resolveCardBrowserServerConfig(env)
  for (const w of cfg.warnings) console.warn(`[card-browser] ${w}`)
  if (!cfg.endpoints.every((e) => e.policy.egressGuard)) {
    console.error('[card-browser] REFUSING to start: CARD_BROWSER_EGRESS_GUARD=off. In the card-browser container the guard IS the network boundary; widen CARD_BROWSER_ALLOWED_ORIGINS instead.')
    process.exit(2)
  }
  const chromiumBin = resolveChromiumBinary()
  const cli = playwrightMcpCli()
  for (const f of [chromiumBin, cli]) {
    if (!fs.existsSync(f)) {
      console.error(`[card-browser] REFUSING to start: ${f} is missing (image not built from app/browser/Dockerfile?)`)
      process.exit(2)
    }
  }
  const scratch = env.CARD_BROWSER_SCRATCH_DIR || '/tmp/card-browser'

  const guards: EgressProxyHandle[] = []
  const children = new Map<string, ChildProcess>()
  const restarting = new Set<string>()
  const saved: Record<string, SavedLoginsState> = {}
  let control: http.Server | null = null
  let stopping = false
  const stop = (code: number) => {
    if (stopping) return
    stopping = true
    for (const c of children.values()) { try { c.kill('SIGTERM') } catch { /* gone */ } }
    try { control?.close() } catch { /* not listening */ }
    void Promise.allSettled(guards.map((g) => g.close())).then(() => process.exit(code))
  }
  process.on('SIGTERM', () => stop(0))
  process.on('SIGINT', () => stop(0))

  const stateFiles = new Map<string, string>()
  for (const ep of cfg.endpoints) {
    const guard = await startBrowserEgressProxy(ep.policy, {
      port: ep.guardPort,
      ...(ep.loopbackUpstream ? { loopbackUpstream: ep.loopbackUpstream } : {}),
    })
    guards.push(guard)
    const home = path.join(scratch, ep.name, 'home')
    const out = path.join(scratch, ep.name, 'output')
    fs.mkdirSync(home, { recursive: true, mode: 0o700 })
    fs.mkdirSync(out, { recursive: true, mode: 0o700 })
    // Saved logins start EMPTY here (tmpfs) and are replaced by what the app
    // pushes on the control port (obj 902618).
    const stateFile = path.join(scratch, ep.name, 'storage-state.json')
    fs.writeFileSync(stateFile, EMPTY_STORAGE_STATE, { mode: 0o600 })
    stateFiles.set(ep.name, stateFile)
    saved[ep.name] = { sha256: sha256Hex(EMPTY_STORAGE_STATE), from_app: false, at: new Date().toISOString() }
    const args = buildCardBrowserServerMcpArgs(ep, cfg.serviceHost, chromiumBin, out, stateFile)
    const start = () => {
      const child = spawn(process.execPath, [cli, ...args], { env: cardBrowserChildEnv(home), stdio: ['ignore', 'inherit', 'inherit'] })
      children.set(ep.name, child)
      child.on('exit', (code, signal) => {
        if (stopping) return
        if (restarting.delete(ep.name)) { start(); return }
        console.error(`[card-browser] ${ep.name} MCP server exited (${signal ?? code}); stopping so the container restarts`)
        stop(1)
      })
    }
    start()
    console.log(
      `[card-browser] ${ep.name}: MCP on 0.0.0.0:${ep.mcpPort} (hosts ${cfg.serviceHost}), guard 127.0.0.1:${guard.port}, ` +
      `sandbox ${ep.policy.sandbox ? 'on' : 'OFF'}, ${ep.policy.allowedOrigins.length} allowed origin pattern(s), ` +
      `loopback ${ep.policy.allowLoopback ? `-> ${ep.loopbackUpstream}` : 'refused'}`,
    )
  }

  // Saved logins from the app (obj 902618): a changed file restarts only that
  // endpoint's MCP server, so new sessions start from it.
  const apply = async (name: string, text: string): Promise<boolean> => {
    const sha = sha256Hex(text)
    const file = stateFiles.get(name)
    const child = children.get(name)
    if (!file || !child) throw new Error('unknown endpoint')
    if (saved[name].sha256 === sha) {
      saved[name] = { ...saved[name], from_app: true }
      return false
    }
    fs.writeFileSync(file, text, { mode: 0o600 })
    saved[name] = { sha256: sha, from_app: true, at: new Date().toISOString() }
    restarting.add(name)
    child.kill('SIGTERM')
    console.log(`[card-browser] ${name}: saved logins updated from the app; MCP server restarted`)
    return true
  }
  const controlPort = Number(env.CARD_BROWSER_CONTROL_PORT) || SAVED_LOGINS_CONTROL_PORT
  control = createSavedLoginsControlServer({ endpoints: [...stateFiles.keys()], state: () => ({ ...saved }), apply })
  control.on('error', (err) => {
    console.error(`[card-browser] control port ${controlPort} failed: ${err.message}; stopping so the container restarts`)
    stop(1)
  })
  control.listen(controlPort, '0.0.0.0', () => console.log(`[card-browser] saved-logins control on 0.0.0.0:${controlPort}`))
}

// Run when executed directly (the container's entrypoint), never on import.
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error('[card-browser] failed to start:', (err as Error).message)
    process.exit(1)
  })
}
