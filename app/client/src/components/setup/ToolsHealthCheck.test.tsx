// @vitest-environment jsdom
/**
 * obj 902599 — Setup → Tools: each built-in bot's web, search and setup tools,
 * a one-click Turn on for what is off, and the search keys to add by name.
 */
import { describe, it, expect, afterEach, vi } from 'vitest'
import { MemoryRouter } from 'react-router-dom'
import { cleanup, click, render } from '../../test/render'
import { ToolsHealthCheck } from './ToolsHealthCheck'
import type { SetupStatus, ToolsHealth } from '../../lib/email'

const health = (over: Partial<ToolsHealth> = {}): ToolsHealth => ({
  bots: [
    { slug: 'operation-kit-dev', name: 'Acme Dev', web_fetch: false, web_search: false, card_browser: false, setup: false, connectors: [], overridden: true, missing: ['web_fetch', 'web_search', 'card_browser', 'setup'] },
    { slug: 'kb-setup', name: 'Knowledge Base Setup', web_fetch: true, web_search: true, card_browser: true, setup: null, connectors: [], overridden: false, missing: [] },
  ],
  web_search: { available: false, backends: [], keys: ['TAVILY_API_KEY', 'BRAVE_SEARCH_API_KEY'] },
  done: false,
  ...over,
})

afterEach(async () => { await cleanup() })

describe('Setup → Tools health check', () => {
  it('reports what is off, offers Turn on only where something is missing, and names the search keys', async () => {
    const enable = vi.fn(async () => ({ steps: [], complete: false, tools: health({ done: true }) }) as SetupStatus)
    const onChange = vi.fn()
    const r = await render(<MemoryRouter><ToolsHealthCheck tools={health()} onChange={onChange} enable={enable} /></MemoryRouter>)
    const dev = r.container.querySelector('[data-testid="tools-bot-operation-kit-dev"]')!
    const kb = r.container.querySelector('[data-testid="tools-bot-kb-setup"]')!
    expect(dev.textContent).toContain('Setup and branding tools')
    expect(dev.querySelectorAll('[data-on="0"]').length).toBeGreaterThan(0)
    expect(kb.textContent).not.toContain('Setup and branding tools')
    expect(kb.textContent).toContain('Browser (screenshots)')
    expect(kb.querySelector('button')).toBeNull()
    expect(r.container.querySelector('[data-testid="web-search-keys"]')!.textContent).toContain('TAVILY_API_KEY')
    await click(Array.from(dev.querySelectorAll('button')).find(b => b.textContent?.trim() === 'Turn on')!)
    expect(enable).toHaveBeenCalledWith('operation-kit-dev')
    expect(onChange).toHaveBeenCalled()
  })

  it('hides the key list once a search backend is set', async () => {
    const r = await render(<MemoryRouter><ToolsHealthCheck tools={health({ web_search: { available: true, backends: ['tavily'], keys: ['TAVILY_API_KEY'] } })} onChange={vi.fn()} enable={vi.fn()} /></MemoryRouter>)
    expect(r.container.querySelector('[data-testid="web-search-keys"]')).toBeNull()
    expect(r.container.textContent).toContain('using tavily')
  })
})
