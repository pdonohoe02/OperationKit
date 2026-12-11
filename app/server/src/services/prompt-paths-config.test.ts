/**
 * obj 902604 (client issue #4) — the non-jailed (tmux) prompt and artifact paths
 * come from config.ts (AI_WORKSPACE_DIR, PROJECTS_DIR, CC_REPO_DIR), never from a
 * literal host path. Another install gets its own folders; the operator host's
 * compose values give exactly the paths it had before.
 */
import { describe, it, expect, afterEach, vi } from 'vitest'

const KEYS = ['AI_WORKSPACE_DIR', 'PROJECTS_DIR', 'CC_REPO_DIR', 'CC_OBJECTIVE_MEMORY_ROOT', 'OBJECTIVE_MEMORY_ROOT'] as const
const saved = Object.fromEntries(KEYS.map(k => [k, process.env[k]]))

afterEach(() => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k]
    else process.env[k] = saved[k]
  }
  vi.resetModules()
})

async function loadWith(env: Partial<Record<(typeof KEYS)[number], string>>) {
  for (const k of KEYS) delete process.env[k]
  Object.assign(process.env, env)
  vi.resetModules()
  const pb = await import('./prompt-builder.js')
  const blocks = await import('./prompt-builder-blocks.js')
  const live = await import('./live-artifacts.js')
  return { pb, blocks, live }
}

describe('prompt / artifact paths follow config', () => {
  it('a client install with its own folders gets its own paths', async () => {
    const { pb, blocks, live } = await loadWith({ AI_WORKSPACE_DIR: '/srv/ok/aiw', PROJECTS_DIR: '/srv/ok/projects' })
    expect(pb.CC_LIVE_SCRIPT).toBe('/srv/ok/projects/operationkit/scripts/cc-live.mjs')
    expect(blocks.DEFAULT_OBJECTIVE_MEMORY_ROOT).toBe('/srv/ok/aiw/objective-memory')
    expect(blocks.objectiveScratchPath(12)).toBe('/srv/ok/aiw/objective-memory/12/NOTES.md')
    expect(live.DEFAULT_MEMORY_ROOT).toBe('/srv/ok/aiw/objective-memory')
    expect(live.memoryRoot()).toBe('/srv/ok/aiw/objective-memory')
    const block = pb.buildLiveProgressBlock(12, blocks.objectiveMemoryDir(12)).join('\n')
    expect(block).toContain('node /srv/ok/projects/operationkit/scripts/cc-live.mjs progress 12')
    expect(block).not.toMatch(/\/home\/operator/)
  })

  it('CC_REPO_DIR moves the live-progress helper on its own', async () => {
    const { pb } = await loadWith({ AI_WORKSPACE_DIR: '/a', PROJECTS_DIR: '/p', CC_REPO_DIR: '/opt/operationkit' })
    expect(pb.CC_LIVE_SCRIPT).toBe('/opt/operationkit/scripts/cc-live.mjs')
  })

  it('the operator host (compose values) keeps exactly the old paths', async () => {
    const { pb, blocks, live } = await loadWith({ AI_WORKSPACE_DIR: '/home/operator/ai-workspace', PROJECTS_DIR: '/home/operator/projects' })
    expect(pb.CC_LIVE_SCRIPT).toBe('/home/operator/projects/operationkit/scripts/cc-live.mjs')
    expect(blocks.DEFAULT_OBJECTIVE_MEMORY_ROOT).toBe('/home/operator/ai-workspace/objective-memory')
    expect(live.DEFAULT_MEMORY_ROOT).toBe('/home/operator/ai-workspace/objective-memory')
  })
})
