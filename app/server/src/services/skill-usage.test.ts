/**
 * Skill usage telemetry (obj 902574): recording, aggregation, the comparison
 * label, the weekly ignored list and the no-auto-delete rule.
 *
 * Fixtures only: a throwaway DB, AI workspace and knowledge base under
 * os.tmpdir(), set before the server modules load.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import http from 'http'
import express from 'express'
import { fileURLToPath } from 'url'

// The admin router's import chain reaches the terminal bridge; no PTY is used here.
vi.mock('node-pty', () => ({ spawn: () => { throw new Error('node-pty is not available in skill-usage tests') } }))

const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cc-skill-usage-')))
const AI_WS = path.join(TMP, 'ai-workspace')
const KB = path.join(TMP, 'kb')
process.env.DB_PATH = path.join(TMP, 'cc.db')
process.env.JWT_SECRET = 'test-secret-skill-usage'
process.env.AI_WORKSPACE_DIR = AI_WS
process.env.KNOWLEDGE_BASE_DIR = KB
process.env.AGENT_CHAT_BUILTINS = '0'

// A small skill inventory on disk: two skill folders and a registry row.
for (const s of ['handoff', 'never-touched', 'quiet']) {
  fs.mkdirSync(path.join(AI_WS, 'skills', s), { recursive: true })
  fs.writeFileSync(path.join(AI_WS, 'skills', s, 'SKILL.md'), `---\nname: ${s}\ndescription: The ${s} skill.\n---\nbody\n`)
}
fs.writeFileSync(path.join(AI_WS, 'skills', 'registry.json'), JSON.stringify({ skills: { handoff: { usage_count: 3 }, 'registry-only': { description: 'Only in the registry.' } } }))

const { initDb, getDb } = await import('../db/index.js')
const { extractDeterministic } = await import('./session-intel-parse.js')
const { skillFromPath, skillsFromShellCommand, skillFromSkillTool } = await import('../lib/skill-load-match.js')
const usage = await import('./skill-usage.js')
const { default: adminJobsRouter } = await import('../routes/admin-jobs.js')
const { runReadFileTool } = await import('./agent-chat/kb-tools.js')

const NOW = new Date('2026-12-07T15:00:00.000Z')
const daysAgo = (d: number) => new Date(NOW.getTime() - d * 86_400_000).toISOString()

let nextCard = 1000
function card(fields: { workspace?: string; type?: string; agent_context?: string; owner_bot?: string | null } = {}): number {
  const id = ++nextCard
  getDb().prepare(
    'INSERT INTO objectives (id, title, status, workspace, type, agent_context, owner_bot) VALUES (?, ?, ?, ?, ?, ?, ?)',
  ).run(id, `card ${id}`, 'done', fields.workspace ?? 'ws-a', fields.type ?? 'task', fields.agent_context ?? 'general', fields.owner_bot ?? null)
  return id
}
function session(objectiveId: number, startedAt: string, cost: number, skills: string[] = []): string {
  const sid = `s-${objectiveId}-${Math.random().toString(36).slice(2, 8)}`
  getDb().prepare(`INSERT INTO session_intel (objective_id, session_id, started_at, ended_at, total_cost_usd, skills_used, extraction_status)
    VALUES (?, ?, ?, ?, ?, ?, 'parsed')`).run(objectiveId, sid, startedAt, startedAt, cost, JSON.stringify(skills))
  return sid
}
function clearEvents() { getDb().prepare('DELETE FROM skill_usage_events').run() }

beforeAll(() => { initDb() })
afterAll(() => { fs.rmSync(TMP, { recursive: true, force: true }) })

describe('which tool call is a skill load', () => {
  it('reads a skill or sub-skill slug from a SKILL.md path, nothing else', () => {
    expect(skillFromPath('/home/operator/ai-workspace/skills/handoff/SKILL.md')).toBe('handoff')
    expect(skillFromPath('skills/devops/ds-conformance/SKILL.md')).toBe('devops/ds-conformance')
    expect(skillFromPath('/x/.claude/skills/rollback/SKILL.md')).toBe('rollback')
    expect(skillFromPath('/home/operator/ai-workspace/skills/devops/notes.md')).toBeNull()
    expect(skillFromPath('/home/operator/ai-workspace/agents/general.md')).toBeNull()
    expect(skillFromPath('skills/../SKILL.md')).toBeNull()
    expect(skillFromPath(42)).toBeNull()
  })

  it('counts a shell READ of a SKILL.md, never a write or an edit', () => {
    expect(skillsFromShellCommand('cat ~/ai-workspace/skills/handoff/SKILL.md')).toEqual(['handoff'])
    expect(skillsFromShellCommand("sed -n 1,80p '/w/skills/a/b/SKILL.md' && head skills/c/SKILL.md")).toEqual(['a/b', 'c'])
    expect(skillsFromShellCommand('echo hi > skills/handoff/SKILL.md')).toEqual([])
    expect(skillsFromShellCommand('cat x > skills/handoff/SKILL.md')).toEqual([])
    expect(skillsFromShellCommand('grep -n foo skills/handoff/SKILL.md')).toEqual([])
    expect(skillsFromShellCommand('ls')).toEqual([])
  })

  it('takes the slug from a Skill tool call', () => {
    expect(skillFromSkillTool({ skill: 'dataviz' })).toBe('dataviz')
    expect(skillFromSkillTool({ skill: 'plugin:thing' })).toBe('plugin:thing')
    expect(skillFromSkillTool({ skill: 'rm -rf /' })).toBeNull()
    expect(skillFromSkillTool(null)).toBeNull()
  })
})

describe('recording from a card transcript', () => {
  it('collects every load with the event time and how it was seen', async () => {
    const lines = [
      { type: 'assistant', timestamp: '2026-12-07T10:00:00.000Z', message: { content: [{ type: 'tool_use', name: 'Read', input: { file_path: '/home/operator/ai-workspace/skills/handoff/SKILL.md' } }] } },
      { type: 'assistant', timestamp: '2026-12-07T10:01:00.000Z', message: { content: [{ type: 'tool_use', name: 'Read', input: { file_path: '/workspace/README.md' } }] } },
      { type: 'assistant', timestamp: '2026-12-07T10:02:00.000Z', message: { content: [{ type: 'tool_use', name: 'Skill', input: { skill: 'dataviz' } }] } },
      { type: 'assistant', timestamp: '2026-12-07T10:03:00.000Z', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'cat /a/skills/devops/qa/SKILL.md' } }] } },
      { type: 'assistant', timestamp: '2026-12-07T10:04:00.000Z', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'echo secret-text > skills/x/SKILL.md' } }] } },
      { type: 'assistant', timestamp: '2026-12-07T10:05:00.000Z', message: { content: [{ type: 'tool_use', name: 'Read', input: { file_path: '/home/operator/ai-workspace/skills/handoff/SKILL.md' } }] } },
    ]
    const f = path.join(TMP, 't1.jsonl')
    fs.writeFileSync(f, lines.map(l => JSON.stringify(l)).join('\n'))
    const intel = await extractDeterministic(f)
    expect(intel.skillLoads).toEqual([
      { skill: 'handoff', at: '2026-12-07T10:00:00.000Z', via: 'read' },
      { skill: 'dataviz', at: '2026-12-07T10:02:00.000Z', via: 'skill_tool' },
      { skill: 'devops/qa', at: '2026-12-07T10:03:00.000Z', via: 'shell' },
      { skill: 'handoff', at: '2026-12-07T10:05:00.000Z', via: 'read' },
    ])
    // The old per-session set is still filled (the backstop the dream cycle reads).
    expect(intel.skillsUsed).toEqual(['handoff'])
  })

  it('stores ids only, takes bot + workspace from the card, and replaces on re-extraction', () => {
    clearEvents()
    const id = card({ workspace: 'ws-rec', agent_context: 'cto' })
    const loads = [
      { skill: 'handoff', at: '2026-12-07T10:00:00.000Z', via: 'read' as const },
      { skill: 'dataviz', at: 'not a time', via: 'skill_tool' as const },
    ]
    expect(usage.replaceSessionSkillLoads(getDb(), { sessionId: 'sess-r', objectiveId: id, loads, sessionEndedAt: '2026-12-07T11:00:00.000Z' })).toBe(2)
    // A follow-up re-extracts the same transcript: no double count.
    usage.replaceSessionSkillLoads(getDb(), { sessionId: 'sess-r', objectiveId: id, loads, sessionEndedAt: '2026-12-07T11:00:00.000Z' })
    const rows = getDb().prepare('SELECT * FROM skill_usage_events WHERE session_id = ? ORDER BY id').all('sess-r') as Record<string, unknown>[]
    expect(rows).toHaveLength(2)
    expect(rows[0]).toMatchObject({ skill: 'handoff', bot: 'cto', workspace: 'ws-rec', objective_id: id, used_at: '2026-12-07T10:00:00.000Z', via: 'read', time_basis: 'exact' })
    // No event time: the session end, labelled as such.
    expect(rows[1]).toMatchObject({ skill: 'dataviz', used_at: '2026-12-07T11:00:00.000Z', time_basis: 'session_end' })
    // owner_bot wins over agent_context.
    const owned = card({ agent_context: 'general', owner_bot: 'Dev' })
    usage.replaceSessionSkillLoads(getDb(), { sessionId: 'sess-o', objectiveId: owned, loads: loads.slice(0, 1), sessionEndedAt: daysAgo(0) })
    expect((getDb().prepare("SELECT bot FROM skill_usage_events WHERE session_id = 'sess-o'").get() as { bot: string }).bot).toBe('Dev')
  })

  it('the table has id/time columns only: no prompt, path, command or text column', () => {
    const cols = (getDb().prepare('PRAGMA table_info(skill_usage_events)').all() as { name: string }[]).map(c => c.name).sort()
    expect(cols).toEqual(['bot', 'created_at', 'id', 'objective_id', 'session_id', 'skill', 'time_basis', 'used_at', 'via', 'workspace'])
  })

  it('the pipeline records loads right after the session_intel row', () => {
    const src = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'session-intel-pipeline.ts'), 'utf8')
    expect(src).toMatch(/replaceSessionSkillLoads\(db, \{ sessionId, objectiveId, loads: intel\.skillLoads/)
  })
})

describe('backfill from older sessions', () => {
  it('copies skills_used once, at the session END, labelled; exact rows replace it later', () => {
    clearEvents()
    const id = card({ workspace: 'ws-bf', agent_context: 'research' })
    const sid = session(id, '2026-11-01T09:00:00.000Z', 1, ['handoff', 'quiet', 'handoff'])
    getDb().prepare('UPDATE session_intel SET ended_at = ? WHERE session_id = ?').run('2026-11-01T10:30:00.000Z', sid)
    expect(usage.backfillSkillUsageFromSessionIntel(getDb())).toBe(2)
    expect(usage.backfillSkillUsageFromSessionIntel(getDb())).toBe(0) // only sessions with no rows
    const rows = getDb().prepare('SELECT skill, via, time_basis, used_at, bot, workspace FROM skill_usage_events WHERE session_id = ? ORDER BY skill').all(sid)
    expect(rows).toEqual([
      { skill: 'handoff', via: 'backfill', time_basis: 'session_end', used_at: '2026-11-01T10:30:00.000Z', bot: 'research', workspace: 'ws-bf' },
      { skill: 'quiet', via: 'backfill', time_basis: 'session_end', used_at: '2026-11-01T10:30:00.000Z', bot: 'research', workspace: 'ws-bf' },
    ])
    usage.replaceSessionSkillLoads(getDb(), { sessionId: sid, objectiveId: id, loads: [{ skill: 'handoff', at: '2026-11-01T09:05:00.000Z', via: 'read' }], sessionEndedAt: '2026-11-01T10:30:00.000Z' })
    expect(getDb().prepare('SELECT skill, via FROM skill_usage_events WHERE session_id = ?').all(sid)).toEqual([{ skill: 'handoff', via: 'read' }])
  })

  it('runs once per database at boot (marker skill_usage_backfill_v1)', () => {
    expect(getDb().prepare("SELECT 1 AS ok FROM schema_migrations WHERE name = 'skill_usage_backfill_v1'").get()).toEqual({ ok: 1 })
  })
})

describe('usage report', () => {
  const insert = (skill: string, at: string, bot: string | null, ws = 'ws-a', basis = 'exact', objectiveId: number | null = null) =>
    getDb().prepare("INSERT INTO skill_usage_events (skill, bot, workspace, objective_id, session_id, used_at, via, time_basis) VALUES (?, ?, ?, ?, NULL, ?, 'read', ?)")
      .run(skill, bot, ws, objectiveId, at, basis)

  beforeAll(() => {
    clearEvents()
    insert('handoff', daysAgo(2), 'cto', 'ws-a', 'exact', 1)
    insert('handoff', daysAgo(3), 'cto', 'ws-a', 'exact', 2)
    insert('handoff', daysAgo(20), 'research', 'ws-b', 'exact', 3)
    insert('quiet', daysAgo(45), 'cto', 'ws-a', 'session_end', 4)
    insert('gone-skill', daysAgo(1), 'cto', 'ws-a')
  })

  it('counts 7 / 30-day uses, cards, bots and last used per skill', () => {
    const r = usage.buildSkillUsageReport(getDb(), { now: NOW })
    const h = r.skills.find(s => s.skill === 'handoff')!
    expect(h).toMatchObject({ uses_7d: 2, uses_30d: 3, uses_total: 3, cards_30d: 3, last_used: daysAgo(2), last_used_basis: 'exact', never_used: false, unused_30d: false, in_inventory: true })
    expect(h.bots).toEqual([{ bot: 'cto', uses_30d: 2, uses_total: 2 }, { bot: 'research', uses_30d: 1, uses_total: 1 }])
  })

  it('flags never-used and not-used-in-30-days skills', () => {
    const r = usage.buildSkillUsageReport(getDb(), { now: NOW })
    const by = Object.fromEntries(r.skills.map(s => [s.skill, s]))
    expect(by['never-touched']).toMatchObject({ never_used: true, unused_30d: false, uses_total: 0, last_used: null, in_inventory: true, description: 'The never-touched skill.' })
    expect(by['registry-only']).toMatchObject({ never_used: true, in_inventory: true, description: 'Only in the registry.' })
    expect(by.quiet).toMatchObject({ never_used: false, unused_30d: true, last_used_basis: 'session_end' })
    // Seen in history but its file is gone: shown, marked, never "ignored".
    expect(by['gone-skill']).toMatchObject({ in_inventory: false, uses_7d: 1 })
    expect(r.totals).toMatchObject({ never_used: 2, unused_30d: 1 })
  })

  it('narrows to one workspace', () => {
    const r = usage.buildSkillUsageReport(getDb(), { now: NOW, workspace: 'ws-b' })
    expect(r.skills.find(s => s.skill === 'handoff')).toMatchObject({ uses_30d: 1, bots: [{ bot: 'research', uses_30d: 1, uses_total: 1 }] })
    expect(r.workspace).toBe('ws-b')
  })

  it('weekly ignored list: never-used + quiet skills that still have a file, with a note and markdown', () => {
    const l = usage.buildIgnoredSkillsList(getDb(), { now: NOW })
    expect(l.week_of).toBe('2026-12-07') // a Monday
    expect(l.never_used.map(s => s.skill)).toEqual(['never-touched', 'registry-only'])
    expect(l.unused_30d).toEqual([{ skill: 'quiet', description: 'The quiet skill.', reason: 'unused_30d', last_used: daysAgo(45), last_used_basis: 'session_end', bots: ['cto'] }])
    expect(l.note).toMatch(/list only/i)
    expect(l.note).toMatch(/Nothing is deleted/)
    expect(l.markdown).toContain('# Ignored skills — week of 2026-12-07')
    expect(l.markdown).toContain('- quiet — last used')
    expect(l.markdown).not.toContain('gone-skill')
    expect(usage.weekOf(new Date('2026-12-13T23:00:00Z'))).toBe('2026-12-07')
  })
})

describe('the no-auto-delete rule', () => {
  it('building every view leaves every skill file and the registry byte-identical', () => {
    const files = ['handoff', 'never-touched', 'quiet'].map(s => path.join(AI_WS, 'skills', s, 'SKILL.md')).concat(path.join(AI_WS, 'skills', 'registry.json'))
    const before = files.map(f => fs.readFileSync(f, 'utf8'))
    usage.buildSkillUsageReport(getDb(), { now: NOW })
    usage.buildIgnoredSkillsList(getDb(), { now: NOW })
    usage.buildSkillComparison(getDb(), { now: NOW })
    expect(files.map(f => fs.readFileSync(f, 'utf8'))).toEqual(before)
  })

  it('the skill-usage modules hold no file write, delete, rename or settings write', () => {
    const dir = path.dirname(fileURLToPath(import.meta.url))
    for (const f of ['skill-usage.ts', 'skill-usage-record.ts']) {
      const src = fs.readFileSync(path.join(dir, f), 'utf8')
      expect(src, f).not.toMatch(/\b(writeFile|writeFileSync|unlink|unlinkSync|rmSync|rmdir|rename|renameSync|appendFile|copyFile)\b/)
      expect(src, f).not.toMatch(/fs\.(rm|write|mkdir)/)
      // The only table this code changes is its own event table.
      for (const m of src.matchAll(/\b(?:UPDATE|DELETE FROM|INSERT INTO)\s+(\w+)/g)) expect(m[1], f).toBe('skill_usage_events')
    }
  })

  it('the HTTP surface is GET only', () => {
    const src = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'routes', 'admin-jobs.ts'), 'utf8')
    expect(src).toMatch(/router\.get\('\/skill-usage'/)
    expect(src).not.toMatch(/router\.(post|put|patch|delete)\('\/skill-usage/)
  })
})

describe('cycle-time and cost comparison', () => {
  beforeAll(() => {
    clearEvents()
    const db = getDb()
    const mk = (withSkill: boolean, i: number, type = 'bug') => {
      const id = card({ workspace: 'ws-cmp', type })
      const start = new Date(Date.UTC(2026, 10, 20, 10, 0, 0))
      const sid = session(id, start.toISOString(), withSkill ? 2 : 4)
      // First AI review: 2h after start with the skill, 6h without (SQLite time format).
      const review = new Date(start.getTime() + (withSkill ? 2 : 6) * 3_600_000)
      db.prepare("INSERT INTO objective_reviews (objective_id, iteration, reviewer_session_id, mode, verdict, created_at) VALUES (?, 1, ?, 'api', 'pass', ?)")
        .run(id, `r-${id}`, review.toISOString().replace('T', ' ').slice(0, 19))
      const merged = new Date(start.getTime() + (withSkill ? 5 : 10 + i) * 3_600_000)
      db.prepare("INSERT INTO changelog_entries (repo, pr_number, pr_url, platform, merged_at, objective_id) VALUES ('o/r', ?, 'u', 'p', ?, ?)")
        .run(id, merged.toISOString(), id)
      if (withSkill) usage.replaceSessionSkillLoads(db, { sessionId: sid, objectiveId: id, loads: [{ skill: 'handoff', at: start.toISOString(), via: 'read' }], sessionEndedAt: start.toISOString() })
    }
    for (let i = 0; i < 5; i++) mk(true, i)
    for (let i = 0; i < 6; i++) mk(false, i)
    // A card of another type without the skill: NOT a similar card.
    for (let i = 0; i < 3; i++) mk(false, 100, 'feature')
  })

  it('compares medians against similar cards only (same workspace + type)', () => {
    const c = usage.buildSkillComparison(getDb(), { now: NOW, workspace: 'ws-cmp' })
    const row = c.skills.find(s => s.skill === 'handoff')!
    expect(row.with_skill).toEqual({ cards: 5, reviewed: 5, merged: 5, median_hours_to_review: 2, median_hours_to_merge: 5, median_cost_usd: 2 })
    expect(row.similar_without).toEqual({ cards: 6, reviewed: 6, merged: 6, median_hours_to_review: 6, median_hours_to_merge: 12.5, median_cost_usd: 4 })
    expect(row.enough_data).toBe(true)
  })

  it('is labelled correlation, not proof, and says what "similar" means', () => {
    const c = usage.buildSkillComparison(getDb(), { now: NOW })
    expect(c.label).toMatch(/^Correlation, not proof\./)
    expect(c.similar_rule).toMatch(/same workspace AND of the same card type/)
    expect(c.window_days).toBe(90)
  })

  it('flags thin samples instead of hiding them', () => {
    const c = usage.buildSkillComparison(getDb(), { now: NOW, workspace: 'ws-cmp', minCards: 6 })
    expect(c.skills.find(s => s.skill === 'handoff')!.enough_data).toBe(false)
  })

  it('cards whose sessions are outside the window are left out', () => {
    const c = usage.buildSkillComparison(getDb(), { now: new Date('2027-06-01T00:00:00Z'), workspace: 'ws-cmp', windowDays: 30 })
    expect(c.skills).toEqual([])
  })
})

describe('chat bot read_file of a SKILL.md', () => {
  it('records one chat_read load for the first page, ids only', () => {
    clearEvents()
    fs.mkdirSync(path.join(KB, 'library', 'skills', 'handoff'), { recursive: true })
    fs.writeFileSync(path.join(KB, 'library', 'skills', 'handoff', 'SKILL.md'), 'how to hand off\n')
    fs.writeFileSync(path.join(KB, 'library', 'plain.md'), 'not a skill\n')
    const agent = { slug: 'helper-bot', name: 'Helper', knowledge_folders: ['library'], tools: ['read_file'] } as never
    const ctx = { userId: undefined, username: 'u', workspace: 'ws-chat', agent, kbRoot: KB, connectors: { mail: null, calendar: null }, now: () => NOW } as never
    runReadFileTool(ctx, { path: 'library/skills/handoff/SKILL.md' })
    runReadFileTool(ctx, { path: 'library/plain.md' })
    const rows = getDb().prepare('SELECT skill, bot, workspace, via, used_at, objective_id, session_id FROM skill_usage_events').all()
    expect(rows).toEqual([{ skill: 'handoff', bot: 'helper-bot', workspace: 'ws-chat', via: 'chat_read', used_at: NOW.toISOString(), objective_id: null, session_id: null }])
  })
})

describe('GET /api/admin/skill-usage routes', () => {
  let server: http.Server
  let base = ''
  beforeAll(async () => {
    const app = express()
    app.use('/api/admin', adminJobsRouter) // auth is applied by the admin.ts facade in prod
    server = http.createServer(app)
    await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()))
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/admin`
  })
  afterAll(() => new Promise<void>(r => server.close(() => r())))

  it('serves the report, the comparison and the ignored list', async () => {
    const report = await (await fetch(`${base}/skill-usage`)).json()
    expect(Array.isArray(report.skills)).toBe(true)
    expect(report.skills.some((s: { skill: string }) => s.skill === 'never-touched')).toBe(true)
    const cmp = await (await fetch(`${base}/skill-usage/comparison?workspace=ws-cmp&window_days=3650`)).json()
    expect(cmp.label).toMatch(/Correlation, not proof/)
    expect(cmp.workspace).toBe('ws-cmp')
    const ignored = await (await fetch(`${base}/skill-usage/ignored`)).json()
    expect(ignored.note).toMatch(/Nothing is deleted/)
    expect(ignored.never_used.map((s: { skill: string }) => s.skill)).toContain('never-touched')
  })

  it('has no way to change a skill', async () => {
    for (const method of ['POST', 'PUT', 'DELETE']) {
      const r = await fetch(`${base}/skill-usage/ignored`, { method })
      expect(r.status, method).toBe(404)
    }
  })
})
