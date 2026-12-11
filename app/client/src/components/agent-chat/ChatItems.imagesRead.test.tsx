// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { flushSync } from 'react-dom'
import { createRoot, type Root } from 'react-dom/client'
import { ErrorLine } from './ChatItems'

// obj 902825: "Gemini cannot look at images, so Claude read your image" is a
// note, not a failure.
const row = (content: string, meta: Record<string, unknown> | null) =>
  ({ id: 1, role: 'error', content, provider: 'claude', model: 'm', tool_name: null, meta, images: [], created_at: '2026-12-10 01:00:00' }) as never

let host: HTMLDivElement
let root: Root
beforeEach(() => {
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})
afterEach(() => {
  flushSync(() => root.unmount())
  host.remove()
})

describe('chat: images read by another provider', () => {
  it('is one quiet line, not the red "Couldn\'t answer" alert', () => {
    flushSync(() => root.render(<ErrorLine m={row('Gemini (Google AI) cannot look at images, so Claude read your image for this reply.', { kind: 'images_read', provider_label: 'Claude' })} />))
    expect(host.querySelector('[data-testid="images-read-line"]')!.textContent).toBe('Gemini (Google AI) cannot look at images, so Claude read your image for this reply.')
    expect(host.querySelector('[role="alert"]')).toBeNull()
    expect(host.textContent).not.toContain("Couldn't answer")
  })

  it('a real refusal is still the alert', () => {
    flushSync(() => root.render(<ErrorLine m={row('Helper is answered by Gemini (Google AI), which cannot look at images, and no other AI account that reads images is connected on this install.', { provider_label: 'Gemini (Google AI)' })} />))
    expect(host.querySelector('[role="alert"]')!.textContent).toContain("Couldn't answer")
  })
})
