import { describe, it, expect } from 'vitest'
import {
  automationToWorkflowMap, flattenWorkflowMap, layoutWorkflowMap, mapAbsoluteRects, okflowToWorkflowMap, routineToWorkflowMap,
  type WorkflowMap, type WorkflowMapItem,
} from './workflow-map'
import type { AutomationItem } from '../../../shared/automations'
import { DAILY_BOOKING_TRIAGE } from '../../../shared/flow/__tests__/example'
import { KITCHEN_SINK } from '../../../shared/flow/__tests__/kitchen-sink'
import { THIRTY_NODE_FLOW } from '../../../shared/flow/__tests__/thirty-nodes'

/**
 * obj 902548 — workflow definition → map tree → React Flow nodes + edges.
 * Fixtures are the real okflow/1 definitions the validator and Mermaid tests use.
 */

/** Tree shape as nested ids, easy to assert on. */
type Shape = string | { branch: string; cases: Record<string, Shape[]> } | { loop: string; body: Shape[] }
const shape = (items: WorkflowMapItem[]): Shape[] => items.map(it =>
  it.type === 'step' ? it.step.id
    : it.type === 'loop' ? { loop: it.step.id, body: shape(it.body) }
      : { branch: it.step.id, cases: Object.fromEntries(it.cases.map(c => [c.label, shape(c.items)])) })

const edgeSet = (map: WorkflowMap) => layoutWorkflowMap(map).edges.map(e => `${e.source}${e.sourceHandle ? `:${e.sourceHandle}` : ''}->${e.target}${e.label ? ` [${e.label}]` : ''}`)

type Rect = { x: number; y: number; w: number; h: number; parent: string | null }
const overlaps = (a: Rect, b: Rect) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h
const inside = (c: Rect, p: Rect) => c.x >= p.x && c.y >= p.y && c.x + c.w <= p.x + p.w && c.y + c.h <= p.y + p.h

function assertCleanLayout(map: WorkflowMap) {
  const g = layoutWorkflowMap(map)
  const rects = mapAbsoluteRects(g.nodes)
  const ids = [...rects.keys()]
  // A node is "inside" another only when that other is one of its loop ancestors.
  const ancestors = (id: string): Set<string> => {
    const out = new Set<string>()
    for (let p = rects.get(id)!.parent; p; p = rects.get(p)!.parent) out.add(p)
    return out
  }
  for (const id of ids) for (const a of ancestors(id)) expect(inside(rects.get(id)!, rects.get(a)!), `${id} inside ${a}`).toBe(true)
  for (let i = 0; i < ids.length; i++) {
    for (let j = i + 1; j < ids.length; j++) {
      const [a, b] = [ids[i]!, ids[j]!]
      if (ancestors(a).has(b) || ancestors(b).has(a)) continue
      expect(overlaps(rects.get(a)!, rects.get(b)!), `${a} overlaps ${b}`).toBe(false)
    }
  }
  // React Flow needs every parent before its children.
  const seen = new Set<string>()
  for (const n of g.nodes) {
    if (n.parentId) expect(seen.has(n.parentId), `${n.id} after its parent`).toBe(true)
    seen.add(n.id)
  }
  // Every edge joins two drawn nodes and nothing is editable.
  for (const e of g.edges) {
    expect(rects.has(e.source) && rects.has(e.target), `${e.source}->${e.target}`).toBe(true)
    expect(e.deletable).toBe(false)
    expect(e.reconnectable).toBe(false)
  }
  for (const n of g.nodes) {
    expect(n.draggable).toBe(false)
    expect(n.connectable).toBe(false)
    expect(n.deletable).toBe(false)
  }
  return g
}

describe('okflowToWorkflowMap', () => {
  it('follows next from the trigger and nests a for-each body (daily booking triage)', () => {
    const map = okflowToWorkflowMap(DAILY_BOOKING_TRIAGE)
    expect(shape(map.items)).toEqual([
      'start', 'fetch', { loop: 'each', body: ['classify', 'upsert_one'] }, 'upsert', 'notify', 'done',
    ])
    expect(map.orphans).toEqual([])
    const [trigger] = map.items
    expect(trigger!.step).toMatchObject({ kind: 'trigger', typeLabel: 'Trigger', summary: ['On a schedule'] })
    expect(trigger!.step.name).toMatch(/weekday|Mon/i)
    const loop = map.items[2]!.step
    expect(loop).toMatchObject({ kind: 'loop', typeLabel: 'For each', name: 'Each b in bookings', summary: ['max 200 · one at a time'] })
    const notify = flattenWorkflowMap(map).find(r => r.step.id === 'notify')!.step
    expect(notify).toMatchObject({ kind: 'mcp', typeLabel: 'Connector', effect: 'send', name: 'slack · post_message', summary: [] })
    const fetch = flattenWorkflowMap(map).find(r => r.step.id === 'fetch')!.step
    expect(fetch).toMatchObject({ kind: 'tool', name: 'calendar-bookings-list', summary: ['up to 3 attempts'] })
  })

  it('draws branch cases and otherwise as columns, including a branch inside a loop and nested loops', () => {
    const map = okflowToWorkflowMap(KITCHEN_SINK)
    const graph = shape(map.items).find(s => typeof s === 'object' && 'loop' in s && s.loop === 'graph')
    expect(graph).toEqual({
      loop: 'graph',
      body: [
        { loop: 'subgraph', body: ['enrich'] },
        { branch: 'score', cases: { 'len(steps.subgraph.output) > 10': ['deep_dive'], otherwise: ['tag_small'] } },
      ],
    })
  })

  it('keeps a branch with no otherwise as a "no match" path that rejoins (30-node flow)', () => {
    const map = okflowToWorkflowMap(THIRTY_NODE_FLOW)
    expect(map.orphans).toEqual([])
    const edges = edgeSet(map)
    // The loop body starts from the loop card's own handle, labelled.
    expect(edges).toContain('score_each:body->enrich [each item]')
    // tier_gate has one case and no default: each case is a lane headed by a chip naming it,
    // and "no match" is a lane of its own that carries on.
    expect(edges).toEqual(expect.arrayContaining([
      'tier_gate->tier_gate__case0', 'tier_gate__case0->flag_risk', 'flag_risk->save_score',
      'tier_gate->tier_gate__case1', 'tier_gate__case1->save_score',
    ]))
    const g = layoutWorkflowMap(map)
    expect(g.nodes.find(n => n.id === 'tier_gate__case0')!.data.step.name).toBe('score.score < 30')
    expect(g.nodes.find(n => n.id === 'tier_gate__case0')!.data.step.details[0]!.value).toBe('steps.score.output.score < 30')
    expect(g.nodes.find(n => n.id === 'tier_gate__case1')!.data).toMatchObject({ variant: 'case', empty: true })
    expect(g.nodes.find(n => n.id === 'tier_gate__case1')!.data.step.name).toBe('no match')
    // The loop rejoins its continuation from the frame's own out-handle, never from a body step.
    expect(edges).toContain('score_each:out->score_check')
    expect(edges.some(e => e.startsWith('save_score->score_check'))).toBe(false)
  })

  it('every reachable node is drawn exactly once and the layouts never overlap', () => {
    for (const def of [DAILY_BOOKING_TRIAGE, KITCHEN_SINK, THIRTY_NODE_FLOW]) {
      const map = okflowToWorkflowMap(def)
      const ids = flattenWorkflowMap(map).map(r => r.step.id)
      expect(new Set(ids).size).toBe(ids.length)
      expect(ids.sort()).toEqual(def.nodes.map(n => n.id).sort())
      assertCleanLayout(map)
    }
  })

  it('draws the trigger at the top and steps going down', () => {
    const g = layoutWorkflowMap(okflowToWorkflowMap(DAILY_BOOKING_TRIAGE))
    const r = mapAbsoluteRects(g.nodes)
    const order = ['start', 'fetch', 'each', 'upsert', 'notify', 'done']
    for (let i = 1; i < order.length; i++) expect(r.get(order[i]!)!.y).toBeGreaterThan(r.get(order[i - 1]!)!.y)
    expect(Math.min(...[...r.values()].map(x => x.y))).toBe(r.get('start')!.y)
    expect(g.nodes.find(n => n.id === 'each')!.type).toBe('mapLoop')
    expect(g.nodes.find(n => n.id === 'classify')!.parentId).toBe('each')
  })

  it('an end node has no line out; an empty case gets its own lane', () => {
    const map = okflowToWorkflowMap({
      nodes: [
        { id: 't', kind: 'trigger', on: 'manual', next: 'b' },
        { id: 'b', kind: 'branch', cases: [{ when: '{{ x == 1 }}', then: ['stop'] }, { when: 'x == 2', then: [] }], default: ['log'], next: 'after' },
        { id: 'stop', kind: 'end' },
        { id: 'log', kind: 'tool', tool: 'logger', effect: 'write' },
        { id: 'after', kind: 'end' },
      ],
    })
    expect(shape(map.items)).toEqual(['t', { branch: 'b', cases: { 'x == 1': ['stop'], 'x == 2': [], otherwise: ['log'] } }, 'after'])
    const edges = edgeSet(map)
    expect(edges).toEqual(expect.arrayContaining(['b->b__case0', 'b__case0->stop', 'b->b__case1', 'b__case1->after', 'b__case2->log', 'log->after']))
    expect(edges.some(e => e.startsWith('stop->'))).toBe(false)
    // there is an otherwise, so no extra "no match" lane
    expect(edges.some(e => e.includes('b__case3'))).toBe(false)
    expect(map.items[0]!.step.name).toBe('When run by hand')
    assertCleanLayout(map)
  })

  it('tolerates malformed definitions: unreachable steps are orphans, cycles stop, junk is ignored', () => {
    const map = okflowToWorkflowMap({
      nodes: [
        { id: 'a', kind: 'trigger', on: 'webhook', next: 'b' },
        { id: 'b', kind: 'tool', tool: 'x', next: 'a' }, // cycle back to the trigger
        { id: 'lost', kind: 'llm' },
        { id: 'b', kind: 'tool', tool: 'dupe' }, // duplicate id: first wins
        null,
        { kind: 'tool' },
        { id: 'weird', kind: 'teleport' },
      ],
    })
    expect(shape(map.items)).toEqual(['a', 'b'])
    expect(map.orphans.map(o => o.id)).toEqual(['lost', 'weird'])
    expect(map.orphans.every(o => o.orphan)).toBe(true)
    expect(map.orphans[1]!.typeLabel).toBe('Unknown step')
    expect(edgeSet(map)).toEqual(['a->b'])
    assertCleanLayout(map)
    expect(okflowToWorkflowMap(null)).toEqual({ items: [], orphans: [] })
    expect(layoutWorkflowMap({ items: [], orphans: [] })).toMatchObject({ nodes: [], edges: [] })
  })

  it('carries the run status overlay onto steps', () => {
    const map = okflowToWorkflowMap(DAILY_BOOKING_TRIAGE, { status: { fetch: 'succeeded', notify: 'failed' } })
    const byId = new Map(flattenWorkflowMap(map).map(r => [r.step.id, r.step]))
    expect(byId.get('fetch')!.status).toBe('succeeded')
    expect(byId.get('notify')!.status).toBe('failed')
    expect(byId.get('done')!.status).toBeUndefined()
  })

  it('never copies a prompt, brief or approval text into a step', () => {
    const map = okflowToWorkflowMap({
      nodes: [
        { id: 't', kind: 'trigger', on: 'manual', next: 'w' },
        { id: 'w', kind: 'wait', approval: { from: 'owner', prompt: 'SECRET-APPROVAL-TEXT' }, next: 'l' },
        { id: 'l', kind: 'llm', prompt: 'SECRET-PROMPT-TEXT', output_schema: {}, next: 'g' },
        { id: 'g', kind: 'agent', brief: 'SECRET-BRIEF-TEXT' },
      ],
    })
    const text = JSON.stringify(map)
    expect(text).not.toMatch(/SECRET-/)
    expect(flattenWorkflowMap(map).find(r => r.step.id === 'w')!.step.typeLabel).toBe('Approval')
  })
})

describe('routineToWorkflowMap', () => {
  const base = { id: 7, title: 'Morning brief', cron_expr: '0 7 * * *', enabled: true, workspace: 'acme', agent_context: 'research' }

  it('an AI routine: schedule trigger → agent session', () => {
    const map = routineToWorkflowMap(base)
    expect(shape(map.items)).toEqual(['trigger', 'run'])
    expect(map.items[0]!.step).toMatchObject({ kind: 'trigger', summary: ['On a schedule'] })
    expect(map.items[1]!.step).toMatchObject({ kind: 'agent', typeLabel: 'Agent session', name: 'Morning brief' })
    expect(edgeSet(map)).toEqual(['trigger->run'])
  })

  it('a script routine: run → branch that escalates to a card only when it needs attention', () => {
    const map = routineToWorkflowMap({ ...base, kind: 'script', script_command: 'bash check.sh', alert_marker: 'WARN:' })
    expect(shape(map.items)).toEqual(['trigger', 'run', { branch: 'result', cases: { 'needs attention': ['escalate'], 'all good': [] } }])
    expect(edgeSet(map)).toEqual(['trigger->run', 'run->result', 'result->result__case0', 'result__case0->escalate', 'result->result__case1'])
    expect(flattenWorkflowMap(map).find(r => r.step.id === 'result')!.step.summary[0]).toContain('WARN:')
    assertCleanLayout(map)
  })

  it('a workflow routine points at its workflow; a paused one says so', () => {
    const map = routineToWorkflowMap({ ...base, kind: 'flow', flow_id: 42, enabled: false })
    expect(map.items[1]!.step).toMatchObject({ kind: 'flow', summary: ['runs workflow #42'] })
    expect(map.items[0]!.step.summary).toEqual(['Schedule paused'])
  })
})

// obj 902559 — every automation on the Workflows page opens the same read-only map.

describe('automationToWorkflowMap', () => {
  const base: AutomationItem = {
    id: 'routine:900553', kind: 'scheduled-task', name: 'high-agency:operation-kit-dev', description: 'Wakes the bot.',
    workspace: 'operationkit', next_run_at: '2026-12-08T14:00:00.000Z', status: 'active', status_reason: null,
    schedule: { cron: '0 14 * * *', cron_tz: 'UTC', interval_ms: null, text: '0 14 * * *', next_fire_at: '2026-12-08T14:00:00.000Z' },
    last_run: { at: '2026-12-07T14:00:00.000Z', outcome: 'succeeded' }, in_flight: 1, source: 'routines', folder_id: null,
    action: { type: 'card', detail: 'Run the wake', agent: 'operation-kit-dev', project: null }, routine_id: 900553, flow_id: null,
  }
  const kinds = (m: ReturnType<typeof automationToWorkflowMap>) => m.items.map(i => (i.type === 'step' ? i.step.kind : i.type))

  it('a scheduled task: schedule (local + UTC) → open a card → result', () => {
    const m = automationToWorkflowMap(base, { timeZone: 'America/New_York' })
    expect(kinds(m)).toEqual(['trigger', 'agent', 'end'])
    const [trigger, run] = m.items.map(i => (i.type === 'step' ? i.step : null))
    expect(trigger!.name).toBe('Every day at 9:00 AM (your time) / 14:00 UTC')
    expect(run!.details).toContainEqual({ label: 'Agent', value: 'operation-kit-dev' })
    expect(run!.details).toContainEqual({ label: 'In flight now', value: '1' })
  })

  it('a host cron job: its schedule on the host clock → the command (already redacted by the host)', () => {
    const m = automationToWorkflowMap({
      ...base, id: 'host-cron:operationkit-backup', kind: 'host-cron', name: 'operationkit-backup', workspace: null, routine_id: null,
      schedule: { cron: '30 3 * * *', cron_tz: 'UTC', interval_ms: null, text: '30 3 * * *', next_fire_at: '2026-12-08T03:30:00.000Z' },
      action: { type: 'command', detail: 'bash /opt/operationkit-src/install/backup.sh', user: 'root', log: '/var/log/operationkit-backup.log' },
    }, { timeZone: 'America/New_York' })
    expect(kinds(m)).toEqual(['trigger', 'script'])
    const run = m.items[1].type === 'step' ? m.items[1].step : null
    expect(run!.typeLabel).toBe('Run a command')
    expect(run!.details).toContainEqual({ label: 'Runs as', value: 'root' })
    const trigger = m.items[0].type === 'step' ? m.items[0].step : null
    expect(trigger!.details).toContainEqual({ label: 'Scope', value: 'the whole server' })
  })

  it('a paused background service says why on its trigger', () => {
    const m = automationToWorkflowMap({
      ...base, id: 'service:kitchen-loop', kind: 'background-service', name: 'Kitchen loop', workspace: null, status: 'disabled',
      status_reason: 'switched off: kitchen_loop_enabled', routine_id: null, next_run_at: null, last_run: null,
      schedule: { cron: null, cron_tz: null, interval_ms: 60_000, text: 'Every minute', next_fire_at: null },
      action: { type: 'service', detail: 'kitchen_loop_enabled = 1', setting_key: 'kitchen_loop_enabled' },
    })
    expect(kinds(m)).toEqual(['trigger', 'tool'])
    const trigger = m.items[0].type === 'step' ? m.items[0].step : null
    expect(trigger!.typeLabel).toBe('Timer in the server')
    expect(trigger!.summary[0]).toContain('Off · switched off: kitchen_loop_enabled')
  })
})
