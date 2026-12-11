// obj 902599: fresh-install chat bots get web tools and admin-confirmed
// branding-from-website; Setup shows a Tools health check.
//
// No real network: pages come from a fake fetch, and the SSRF cases run the
// REAL guarded fetch against addresses it must refuse before any socket opens.
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

process.env.JWT_SECRET = 'test-secret-setup-tools-xxxx'
const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-setup-tools-'))
const TMP_DB = path.join(TMP_DIR, 'cc.db')
process.env.DB_PATH = TMP_DB
process.env.AGENTS_DIR = path.join(TMP_DIR, 'agents')
for (const k of ['OK_BRAND_NAME', 'OK_BRAND_ACCENT', 'TAVILY_API_KEY', 'BRAVE_SEARCH_API_KEY', 'BRAVE_API_KEY', 'FIRECRAWL_API_KEY', 'EXA_API_KEY', 'SERPER_API_KEY', 'SEARXNG_URL', 'AGENT_CHAT_BUILTINS']) delete process.env[k]

const { initDb, getDb } = await import('../../db/index.js')
const { runChatTool, toolSpecsForContext, ToolUseError } = await import('./tools.js')
const { systemPromptFor, webAccessPromptLine, buildTurn, toolListPromptLine } = await import('./engine.js')
const { isConfirmation } = await import('./setup-tools.js')
const { parseBrandFromHtml, proposeBrandingFromWebsite, applyBrandingProposal, readBrandingProposal, normalizeColor, isNeutral } = await import('../branding-from-website.js')
const { sanitizeSvg, prepareLogo, sniffLogoType } = await import('../branding-logo-store.js')
const { resetBrandingConfig, resolveBrandName, resolveBrandTokens, brandingDataDir } = await import('../branding-config.js')
const { toolsHealth, turnOnBuiltinTools } = await import('../setup-tools-status.js')
const { loadChatAgents } = await import('./agent-defs.js')
const { setBotConfig, clearBotConfig } = await import('./bot-config.js')
const { createSafeFetch } = await import('../../mcp-servers/safe-fetch.js')

type Agent = import('./agent-defs.js').ChatAgent
type Ctx = import('./tool-types.js').ToolContext

const agent = (tools: string[], slug = 'operation-kit-dev'): Agent =>
  ({ slug, name: 'Dev', description: '', tools, knowledge_folders: [], system_prompt: 'You help.' } as unknown as Agent)

let ADMIN = 0
let MEMBER = 0

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('0000000dIHDR', 'latin1'), Buffer.alloc(40)])
const ICO = Buffer.from([0, 0, 1, 0, 1, 0, 16, 16, 0, 0, 1, 0, 32, 0, 0, 0])
const EVIL_SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10" onload="alert(1)"><script>alert(2)</script><a href="javascript:alert(3)"><rect width="10" height="10" fill="#0a7cff"/></a><foreignObject><iframe src="https://evil.test"/></foreignObject><use href="#r"/></svg>'

const SITE_HTML = `<!doctype html><html><head>
<title>Home | Example Project</title>
<meta property="og:site_name" content="Example Project">
<meta name="theme-color" content="#0A7CFF">
<link rel="icon" href="/favicon.ico">
<link rel="apple-touch-icon" sizes="180x180" href="/apple-touch-icon.png">
<link rel="stylesheet" href="/site.css">
<style>:root{--brand-primary:#0a7cff;--brand-secondary:#ff6a00} body{color:#333;background:#fff}</style>
</head><body><header><img class="site-logo" src="/img/logo.svg" alt="Example Project"></header>
<main><p>We supply weights.</p></main></body></html>`

const CSS = '.btn{background:#ff6a00}.btn2{background-color:#ff6a00}.link{color:#0a7cff}.muted{color:#999999}'

function fakeSite(overrides: Record<string, () => Response> = {}) {
  const calls: string[] = []
  const routes: Record<string, () => Response> = {
    'https://exampleproject.example/': () => new Response(SITE_HTML, { status: 200, headers: { 'content-type': 'text/html' } }),
    'https://exampleproject.example/site.css': () => new Response(CSS, { status: 200, headers: { 'content-type': 'text/css' } }),
    'https://exampleproject.example/img/logo.svg': () => new Response(EVIL_SVG, { status: 200, headers: { 'content-type': 'image/svg+xml' } }),
    'https://exampleproject.example/apple-touch-icon.png': () => new Response(PNG, { status: 200, headers: { 'content-type': 'image/png' } }),
    'https://exampleproject.example/favicon.ico': () => new Response(ICO, { status: 200, headers: { 'content-type': 'image/x-icon' } }),
    ...overrides,
  }
  const f = async (url: string) => {
    calls.push(url)
    const r = routes[url]
    if (!r) return new Response('not found', { status: 404 })
    return r()
  }
  return { f, calls }
}

function addMessage(userId: number, content: string): number {
  return Number(getDb().prepare("INSERT INTO agent_chat_messages (user_id, agent_slug, role, content) VALUES (?, 'operation-kit-dev', 'user', ?)").run(userId, content).lastInsertRowid)
}

function ctxFor(userId: number, extra: Partial<Ctx> = {}): Ctx {
  return {
    userId,
    username: userId === ADMIN ? 'admin' : 'member',
    workspace: '',
    agent: agent(['setup', 'web_fetch']),
    kbRoot: TMP_DIR,
    connectors: { mail: null, calendar: null },
    browserSession: true,
    ...extra,
  } as Ctx
}

beforeAll(() => {
  initDb()
  ADMIN = Number(getDb().prepare("INSERT INTO users (username, password_hash, role) VALUES ('admin', 'x', 'admin')").run().lastInsertRowid)
  MEMBER = Number(getDb().prepare("INSERT INTO users (username, password_hash, role) VALUES ('member', 'x', 'member')").run().lastInsertRowid)
})
afterEach(() => resetBrandingConfig())
afterAll(() => {
  resetBrandingConfig()
  fs.rmSync(TMP_DIR, { recursive: true, force: true })
})

describe('fresh-install defaults: built-in bots have the web and the setup bot has the setup tools', () => {
  it('ships web_fetch + web_search on every built-in bot, and setup on Dev', () => {
    const { agents } = loadChatAgents({ includeBuiltins: true, env: { ...process.env } })
    const dev = agents.find(a => a.slug === 'operation-kit-dev')!
    const kb = agents.find(a => a.slug === 'kb-setup')!
    expect(dev.tools).toEqual(expect.arrayContaining(['web_fetch', 'web_search', 'card_browser', 'setup']))
    expect(kb.tools).toEqual(expect.arrayContaining(['web_fetch', 'web_search', 'card_browser']))
    // The setup bot no longer says it cannot change settings or that there is no branding config file.
    expect(dev.system_prompt).toContain('branding_from_website')
    expect(dev.system_prompt).toContain('config/branding.json')
    expect(dev.system_prompt).toMatch(/never tell anyone there is not/)
  })

  it('the Setup tools health check is done on a fresh install and names the web search keys when none is set', () => {
    const h = toolsHealth({ ...process.env })
    expect(h.done).toBe(true)
    const dev = h.bots.find(b => b.slug === 'operation-kit-dev')!
    expect(dev).toMatchObject({ web_fetch: true, web_search: true, card_browser: true, setup: true, missing: [], overridden: false })
    expect(h.bots.find(b => b.slug === 'kb-setup')).toMatchObject({ web_fetch: true, card_browser: true, setup: null, missing: [] })
    expect(h.web_search.available).toBe(false)
    expect(h.web_search.keys).toEqual(expect.arrayContaining(['TAVILY_API_KEY', 'BRAVE_SEARCH_API_KEY', 'SEARXNG_URL']))
    expect(toolsHealth({ ...process.env, TAVILY_API_KEY: 'k' }).web_search).toMatchObject({ available: true, backends: ['tavily'] })
  })

  it("respects an admin's bot-page tool list, reports what is off, and Turn on only adds the missing tools", () => {
    setBotConfig('operation-kit-dev', { tools: ['search', 'read_file'] }, 'admin')
    try {
      const before = toolsHealth({ ...process.env })
      expect(before.done).toBe(false)
      expect(before.bots.find(b => b.slug === 'operation-kit-dev')).toMatchObject({ overridden: true, web_fetch: false, card_browser: false, setup: false, missing: ['web_fetch', 'web_search', 'card_browser', 'setup'] })
      const after = turnOnBuiltinTools('operation-kit-dev', 'admin', { ...process.env })
      expect(after.missing).toEqual([])
      const cfg = getDb().prepare("SELECT tools FROM agent_chat_bot_config WHERE slug = 'operation-kit-dev'").get() as { tools: string }
      expect(JSON.parse(cfg.tools)).toEqual(['search', 'read_file', 'web_fetch', 'web_search', 'card_browser', 'setup'])
      const audit = getDb().prepare("SELECT key, via FROM setting_changes WHERE key = 'bot_tools:operation-kit-dev'").get() as { via: string } | undefined
      expect(audit?.via).toBe('POST /api/admin/setup/tools/enable')
    } finally {
      clearBotConfig('operation-kit-dev')
    }
    expect(() => turnOnBuiltinTools('nope', 'admin')).toThrow(/No built-in bot/)
  })
})

describe('the ground rules say what the bot can really do this turn', () => {
  it('no web tools: says so plainly and where an admin turns them on', () => {
    expect(webAccessPromptLine(agent(['search']), {})).toMatch(/You have no web access in this chat.*Setup → Tools/)
  })
  it('web_fetch + web_search with no search key: can read pages, and is told search needs a key (by name)', () => {
    const line = webAccessPromptLine(agent(['web_fetch', 'web_search']), {})
    expect(line).toMatch(/You can reach the public web \(web_fetch\)/)
    expect(line).toMatch(/web_search is not set up on this install yet.*TAVILY_API_KEY/)
    expect(line).not.toMatch(/no web access/)
  })
  it('web_search with a key: claims search too', () => {
    const line = webAccessPromptLine(agent(['web_fetch', 'web_search']), { EXA_API_KEY: 'k' })
    expect(line).toMatch(/\(web_search, web_fetch\)/)
    expect(line).not.toMatch(/not set up/)
  })
  it('lists the tools of this turn, and the setup line only for an admin', () => {
    const adminTurn = buildTurn(ctxFor(ADMIN))
    const names = adminTurn.tools.map(t => t.function.name)
    expect(names).toEqual(expect.arrayContaining(['web_fetch', 'setup_status', 'branding_read', 'branding_from_website', 'branding_apply']))
    expect(adminTurn.system).toMatch(/Your tools in this turn: .*branding_from_website/)
    expect(adminTurn.system).toMatch(/admin setup tools/)
    const memberTurn = buildTurn(ctxFor(MEMBER))
    expect(memberTurn.tools.map(t => t.function.name)).not.toContain('branding_apply')
    expect(memberTurn.system).not.toMatch(/branding_from_website/)
    expect(memberTurn.system).toMatch(/work only for an admin/)
    expect(toolListPromptLine([])).toMatch(/You have no tools in this turn/)
    // The tool list goes last, so chat and wakes keep one shared base prompt.
    expect(adminTurn.system.trim().split('\n').pop()).toMatch(/^- Your tools in this turn:/)
    expect(systemPromptFor(agent(['web_fetch']), { username: 'a', now: new Date(), connectors: [] })).not.toMatch(/Your tools in this turn/)
  })
})

describe('setup tools gate', () => {
  it('never offered to a non-admin, a bot without the tool, or a wake; refused if called anyway', async () => {
    expect(toolSpecsForContext(ctxFor(MEMBER)).map(s => s.function.name)).not.toContain('branding_read')
    expect(toolSpecsForContext(ctxFor(ADMIN, { agent: agent(['web_fetch']) })).map(s => s.function.name)).not.toContain('branding_read')
    expect(toolSpecsForContext(ctxFor(ADMIN, { botWake: { conversationId: 1, depth: 1 } })).map(s => s.function.name)).not.toContain('branding_read')
    await expect(runChatTool(ctxFor(MEMBER), 'branding_read', {})).rejects.toThrow(/only for an admin/)
    await expect(runChatTool(ctxFor(MEMBER), 'branding_apply', { proposal_id: '0123456789abcdef' })).rejects.toBeInstanceOf(ToolUseError)
    const r = await runChatTool(ctxFor(ADMIN), 'branding_read', {})
    expect(r.result).toMatchObject({ name: 'Operation Kit', env_locked_fields: [] })
    const s = await runChatTool(ctxFor(ADMIN), 'setup_status', {})
    expect(JSON.stringify(s.result)).toContain('TAVILY_API_KEY')
  })
})

describe('branding_from_website: parsing', () => {
  it('reads the name, colours and logo files from fixture HTML', () => {
    const p = parseBrandFromHtml(SITE_HTML, 'https://exampleproject.example/', CSS)
    expect(p.name).toBe('Example Project')
    expect(p.name_source).toBe('og:site_name')
    expect(p.colors[0]).toMatchObject({ hex: '#0a7cff' })
    expect(p.colors.map(c => c.hex)).toContain('#ff6a00')
    expect(p.colors.map(c => c.hex)).not.toContain('#999999')
    expect(p.logos).toEqual(expect.arrayContaining([
      expect.objectContaining({ slot: 'wordmark', url: 'https://exampleproject.example/img/logo.svg' }),
      expect.objectContaining({ slot: 'icon', url: 'https://exampleproject.example/apple-touch-icon.png' }),
      expect.objectContaining({ slot: 'favicon', url: 'https://exampleproject.example/favicon.ico' }),
    ]))
    expect(p.stylesheets).toEqual(['https://exampleproject.example/site.css'])
  })
  it('falls back to the shortest part of the title, and finds an inline SVG logo', () => {
    const p = parseBrandFromHtml('<html><head><title>Acme — Industrial weights and plates</title></head><body><svg class="logo" viewBox="0 0 1 1"><rect/></svg></body></html>', 'https://acme.example/')
    expect(p.name).toBe('Acme')
    expect(p.inline_logo_svg).toMatch(/^<svg xmlns=/)
  })
  it('colour helpers', () => {
    expect(normalizeColor('#ABC')).toBe('#aabbcc')
    expect(normalizeColor('rgb(10, 124, 255)')).toBe('#0a7cff')
    expect(normalizeColor('rgba(10,124,255,0.5)')).toBeNull()
    expect(isNeutral('#ffffff')).toBe(true)
    expect(isNeutral('#777777')).toBe(true)
    expect(isNeutral('#0a7cff')).toBe(false)
  })
})

describe('logo files: sanitised, typed by bytes, 2 MB max', () => {
  it('strips scripts, handlers, foreign objects and outside links from an SVG, keeping in-file refs', () => {
    const out = sanitizeSvg(EVIL_SVG)
    expect(out).not.toMatch(/script|onload|javascript:|foreignObject|iframe|evil\.test/i)
    expect(out).toContain('href="#r"')
    expect(out).toContain('fill="#0a7cff"')
  })
  it('accepts SVG/PNG/ICO by content and refuses anything else or too big', () => {
    expect(sniffLogoType(PNG)).toBe('png')
    expect(sniffLogoType(ICO)).toBe('ico')
    expect(sniffLogoType(Buffer.from(EVIL_SVG))).toBe('svg')
    expect(() => prepareLogo('wordmark', Buffer.from([0xff, 0xd8, 0xff, 0xe0]))).toThrow(/Only SVG, PNG or ICO/)
    expect(() => prepareLogo('icon', ICO)).toThrow(/cannot be used for icon/)
    expect(() => prepareLogo('favicon', Buffer.concat([PNG, Buffer.alloc(2 * 1024 * 1024)]))).toThrow(/2 MB/)
  })
})

describe('branding_from_website → preview → admin confirms → branding_apply', () => {
  it('refuses private, loopback and metadata addresses with the real guard', async () => {
    const guarded = createSafeFetch({ env: { NODE_ENV: 'production' } as NodeJS.ProcessEnv, allowHttp: true, timeoutMs: 2000 })
    for (const url of ['http://127.0.0.1:3002/', 'http://169.254.169.254/latest/meta-data/', 'http://10.0.0.5/', 'http://localhost/']) {
      await expect(proposeBrandingFromWebsite({ url }, { fetch: guarded, dataDir: TMP_DIR })).rejects.toThrow(/cannot be read|Could not read/)
    }
  })

  it('makes a preview that saves nothing, then applies only after a confirming message in a later turn', async () => {
    const site = fakeSite()
    const ask = addMessage(ADMIN, 'Here is my company website: https://exampleproject.example. Read the brand colors and logo from it and configure this install\'s branding.')
    const turn1 = ctxFor(ADMIN, { turnMessageIds: [ask], web: { pageFetch: site.f } })
    const prev = await runChatTool(turn1, 'branding_from_website', { url: 'https://exampleproject.example/' })
    expect(prev.branding_proposal_id).toMatch(/^[a-f0-9]{16}$/)
    const result = prev.result as { proposal_id: string; name: string; accent: string; logos: Array<{ slot: string }> }
    expect(result).toMatchObject({ name: 'Example Project', accent: '#0a7cff' })
    expect(result.logos.map(l => l.slot).sort()).toEqual(['favicon', 'icon', 'wordmark'])
    // Nothing changed yet.
    expect(resolveBrandName()).toBe('Operation Kit')
    expect(fs.existsSync(path.join(brandingDataDir(), 'wordmark.svg'))).toBe(false)
    // The stored wordmark is already sanitised.
    const stored = fs.readFileSync(path.join(brandingDataDir(), 'proposals', result.proposal_id, 'wordmark.svg'), 'utf8')
    expect(stored).not.toMatch(/script|onload/i)

    // Same turn: refused (the admin has not seen the preview yet).
    await expect(runChatTool(turn1, 'branding_apply', { proposal_id: result.proposal_id })).rejects.toThrow(/Not confirmed yet/)
    // A later message that is not a yes: refused.
    const unsure = addMessage(ADMIN, 'hmm, wait, can you change the colour?')
    await expect(runChatTool(ctxFor(ADMIN, { turnMessageIds: [unsure] }), 'branding_apply', { proposal_id: result.proposal_id })).rejects.toThrow(/not clearly confirmed/)
    // Through an API key / not the browser: refused.
    const yes = addMessage(ADMIN, 'Yes, apply it')
    await expect(runChatTool(ctxFor(ADMIN, { turnMessageIds: [yes], browserSession: false }), 'branding_apply', { proposal_id: result.proposal_id })).rejects.toThrow(/in the browser/)
    // Confirmed: applied through the panel's code.
    const applied = await runChatTool(ctxFor(ADMIN, { turnMessageIds: [yes] }), 'branding_apply', { proposal_id: result.proposal_id })
    expect(applied.summary).toMatch(/Applied branding: name "Example Project", accent #0a7cff, logos: /)
    expect(resolveBrandName()).toBe('Example Project')
    expect(resolveBrandTokens().accent).toBe('#0a7cff')
    expect(fs.readFileSync(path.join(brandingDataDir(), 'wordmark.svg'), 'utf8')).not.toMatch(/script/i)
    expect(fs.existsSync(path.join(brandingDataDir(), 'icon.png'))).toBe(true)
    expect(fs.existsSync(path.join(brandingDataDir(), 'favicon.ico'))).toBe(true)
    expect(readBrandingProposal(result.proposal_id).status).toBe('applied')
    const audit = getDb().prepare("SELECT key FROM setting_changes WHERE key LIKE 'branding.%' ORDER BY id").all() as Array<{ key: string }>
    expect(audit.map(a => a.key)).toEqual(expect.arrayContaining(['branding.name', 'branding.accent', 'branding.logo.wordmark']))
    // One preview applies once.
    await expect(runChatTool(ctxFor(ADMIN, { turnMessageIds: [yes] }), 'branding_apply', { proposal_id: result.proposal_id })).rejects.toThrow(/already applied/)
    for (const f of fs.readdirSync(brandingDataDir())) if (f !== 'proposals') fs.rmSync(path.join(brandingDataDir(), f), { force: true })
  })

  it('leaves env-locked fields alone and says so', async () => {
    const site = fakeSite()
    const p = await proposeBrandingFromWebsite({ url: 'https://exampleproject.example/', userId: ADMIN }, { fetch: site.f, env: { ...process.env, OK_BRAND_NAME: 'Locked Co' } })
    expect(p.env_locked).toEqual(['name'])
    const env = { ...process.env, OK_BRAND_NAME: 'Locked Co' }
    const { applied } = applyBrandingProposal(p.id, { actor: 'user:1', actorUserId: ADMIN, via: 'test', choice: { logos: [] } }, { env })
    expect(applied.skipped_env_locked).toEqual(['name'])
    expect(applied.name).toBeNull()
    expect(applied.accent).toBe('#0a7cff')
    expect(resolveBrandName(env)).toBe('Locked Co')
    expect(resolveBrandName({})).toBe('Operation Kit')
  })

  it('a non-page answer is refused', async () => {
    const site = fakeSite({ 'https://exampleproject.example/': () => new Response('{"a":1}', { status: 200, headers: { 'content-type': 'application/json' } }) })
    await expect(proposeBrandingFromWebsite({ url: 'exampleproject.example' }, { fetch: site.f, dataDir: TMP_DIR })).rejects.toThrow(/did not return a web page/)
  })
})

describe('confirmation words', () => {
  it.each(['Yes, apply it', 'ok', 'Looks good, go ahead', 'apply', 'Confirm'])('"%s" confirms', t => expect(isConfirmation(t)).toBe(true))
  it.each(['no', 'wait', "don't apply yet", 'yes but change the colour to red', 'what colours did you find?'])('"%s" does not', t => expect(isConfirmation(t)).toBe(false))
})

describe('docs match the product', () => {
  const REPO = path.resolve(import.meta.dirname, '../../../../..')
  const doc = fs.readFileSync(path.join(REPO, 'docs/branding.md'), 'utf8')
  it('docs/branding.md describes the in-app route, the real panel location and the precedence', () => {
    for (const t of ['branding_from_website', 'branding_apply', 'Apply branding', 'Settings → Branding', '/settings/branding', 'config/branding.json', 'OK_BRAND_']) expect(doc).toContain(t)
    expect(doc).not.toContain('/dev/branding')
    expect(doc).toMatch(/Environment variables[\s\S]*config\/branding\.json[\s\S]*Built-in/)
  })
  it('every relative link in docs/branding.md points at a file that exists', () => {
    const links = [...doc.matchAll(/\]\((\.{0,2}\/?[^)#\s]+\.md)(#[^)]*)?\)/g)].map(m => m[1])
    expect(links.length).toBeGreaterThan(0)
    for (const l of links) expect(fs.existsSync(path.resolve(REPO, 'docs', l)), l).toBe(true)
  })
})

describe('website text reaches the model framed as public-web data', () => {
  it('branding_from_website results are framed like web_fetch', async () => {
    const { toolResultSource } = await import('./tool-result-framing.js')
    expect(toolResultSource('branding_from_website', false)).toBe('web')
  })
})
