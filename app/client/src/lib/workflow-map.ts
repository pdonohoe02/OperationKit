import type { Edge, Node } from '@xyflow/react'
import { declaredOrDefaultEffect, type RawNode } from '../../../shared/flow/analyze'
import type { FlowEffect, FlowNodeRunStatus } from '../../../shared/flow/types'
import { clip } from '../../../shared/text'
import { describeCron, describeCronLocal, formatLocalTime } from './format'
import type { AutomationItem } from '../../../shared/automations'
import { AUTOMATION_STATUS_LABEL } from '../../../shared/automations'

/**
 * Read-only workflow MAP (obj 902548): trigger at the top, each step a card
 * joined by a line, branches drawn side by side and for-each loops drawn as a
 * frame around their body. A visual reference only: the layout is our own
 * (Twenty CRM's canvas was looked at, none of its code is used).
 *
 * Two pure steps, both tested in `workflow-map.test.ts`:
 *   1. a definition → a `WorkflowMap` tree (`okflowToWorkflowMap`,
 *      `routineToWorkflowMap`);
 *   2. a tree → React Flow nodes + edges (`layoutWorkflowMap`), positioned by a
 *      small deterministic column layout, so nothing is stored and nothing drifts.
 *
 * Nothing here can change a definition; edits still happen through chat.
 * Free text a definition carries (prompts, briefs, approval wording, inputs) is
 * deliberately NOT copied into a step: the okflow side panel reads it from the
 * server, redacted (FlowNodeInspector), like the Canvas view does.
 */

/** One card on the map. */
export interface WorkflowMapStep {
  /** Unique on this map (the okflow node id; `trigger` / `run` for a routine). */
  id: string
  /** Node kind, used for the icon and colour (`trigger`, `tool`, `llm`, `script`, …). */
  kind: string
  /** Eyebrow word on the card: "Trigger", "Tool", "AI step", "For each" … */
  typeLabel: string
  /** Card title. */
  name: string
  /** One or two short config lines shown under the title. */
  summary: string[]
  /** Label / value rows for the side panel. */
  details: { label: string; value: string }[]
  effect?: FlowEffect | null
  status?: FlowNodeRunStatus
  /** Present in the definition but not reachable from the trigger. */
  orphan?: boolean
}

export type WorkflowMapItem =
  | { type: 'step'; step: WorkflowMapStep }
  | { type: 'branch'; step: WorkflowMapStep; cases: WorkflowMapCase[] }
  | { type: 'loop'; step: WorkflowMapStep; body: WorkflowMapItem[] }

export interface WorkflowMapCase {
  label: string
  isDefault: boolean
  items: WorkflowMapItem[]
}

export interface WorkflowMap {
  /** The main sequence, starting at the trigger. */
  items: WorkflowMapItem[]
  /** Steps the trigger never reaches (malformed or half-built definitions). */
  orphans: WorkflowMapStep[]
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v : undefined)
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)
const strList = (v: unknown): string[] =>
  typeof v === 'string' ? [v] : Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`
/** `{{ steps.fetch.output.bookings }}` → `steps.fetch.output.bookings`. */
const bareExpr = (s: string) => s.replace(/^\s*\{\{\s*/, '').replace(/\s*\}\}\s*$/, '')

/** Chip text for a case: `len(steps.accounts.output.items) == 0` → `len(accounts.items) == 0` (full text stays in details). */
export const shortExpr = (s: string) => s.replace(/\bsteps\.([A-Za-z0-9_]+)\.output\b/g, '$1').replace(/\s+/g, ' ').trim()

const TRIGGER_WORDS: Record<string, string> = {
  schedule: 'On a schedule',
  webhook: 'When a webhook is called',
  manual: 'When run by hand',
  board: 'When a card changes',
  event: 'When an event arrives',
}

/** Eyebrow word per okflow kind. */
export const KIND_TYPE_LABEL: Record<string, string> = {
  trigger: 'Trigger',
  tool: 'Tool',
  mcp: 'Connector',
  llm: 'AI step',
  agent: 'Agent session',
  branch: 'If / else',
  loop: 'For each',
  wait: 'Wait',
  check: 'Check',
  end: 'End',
  script: 'Script',
  flow: 'Workflow',
}

function describeOkflowNode(n: RawNode): Omit<WorkflowMapStep, 'id' | 'kind' | 'effect'> {
  const kind = typeof n.kind === 'string' ? n.kind : 'unknown'
  const label = str(n.label)
  const details: { label: string; value: string }[] = [{ label: 'Step id', value: n.id }]
  const summary: string[] = []
  let typeLabel = KIND_TYPE_LABEL[kind] ?? 'Step'
  let name = label ?? n.id
  const retry = n.retry as { max?: unknown; backoff?: unknown } | undefined
  const retryMax = retry ? num(retry.max) : undefined

  switch (kind) {
    case 'trigger': {
      const on = str(n.on) ?? '?'
      const cron = str((n.schedule as { cron?: unknown } | undefined)?.cron)
      const tz = str((n.schedule as { timezone?: unknown } | undefined)?.timezone)
      name = label ?? (cron ? describeCron(cron, { utc: !tz }) : TRIGGER_WORDS[on] ?? `On ${on}`)
      if (cron) summary.push(TRIGGER_WORDS.schedule!)
      if (str(n.event)) summary.push(`event ${n.event}`)
      details.push({ label: 'Starts', value: TRIGGER_WORDS[on] ?? on })
      if (cron) details.push({ label: 'Schedule', value: `${cron}${tz ? ` (${tz})` : ' (UTC)'}` })
      if (str(n.event)) details.push({ label: 'Event', value: String(n.event) })
      break
    }
    case 'tool': {
      const tool = str(n.tool) ?? '?'
      name = label ?? tool
      if (label) summary.push(`tool ${tool}`)
      details.push({ label: 'Tool', value: tool })
      const input = n.input && typeof n.input === 'object' ? Object.keys(n.input as object) : []
      if (input.length) details.push({ label: 'Inputs', value: input.join(', ') })
      break
    }
    case 'mcp': {
      const conn = str(n.connector) ?? '?'
      const tool = str(n.tool) ?? '?'
      name = label ?? `${conn} · ${tool}`
      if (label) summary.push(`${conn}.${tool}`)
      details.push({ label: 'Connector', value: conn }, { label: 'Tool', value: tool })
      const args = n.arguments && typeof n.arguments === 'object' ? Object.keys(n.arguments as object) : []
      if (args.length) details.push({ label: 'Arguments', value: args.join(', ') })
      break
    }
    case 'llm': {
      const it = num(n.max_iterations) ?? 1
      summary.push([str(n.model) && `model ${n.model}`, plural(it, 'turn'), num(n.budget_usd) !== undefined && `$${n.budget_usd} cap`].filter(Boolean).join(' · '))
      if (str(n.model)) details.push({ label: 'Model', value: String(n.model) })
      details.push({ label: 'Turns', value: String(it) })
      if (num(n.budget_usd) !== undefined) details.push({ label: 'Budget', value: `$${n.budget_usd}` })
      if (strList(n.tools).length) details.push({ label: 'Tools', value: strList(n.tools).join(', ') })
      break
    }
    case 'agent': {
      summary.push([str(n.agent) ?? 'default agent', num(n.budget_usd) !== undefined && `$${n.budget_usd} cap`].filter(Boolean).join(' · '))
      if (str(n.agent)) details.push({ label: 'Agent', value: String(n.agent) })
      if (num(n.budget_usd) !== undefined) details.push({ label: 'Budget', value: `$${n.budget_usd}` })
      break
    }
    case 'branch': {
      const cases = Array.isArray(n.cases) ? n.cases.length : 0
      summary.push(`${plural(cases, 'case')}${n.default !== undefined ? ' + otherwise' : ''}`)
      ;(Array.isArray(n.cases) ? (n.cases as { when?: unknown }[]) : []).forEach((c, i) => {
        details.push({ label: `Case ${i + 1}`, value: str(c?.when) ? bareExpr(String(c.when)) : '?' })
      })
      if (n.default !== undefined) details.push({ label: 'Otherwise', value: strList(n.default).join(', ') || '—' })
      break
    }
    case 'loop': {
      const as = str(n.as) ?? 'item'
      const over = str(n.over) ? bareExpr(String(n.over)) : '?'
      name = label ?? `Each ${as} in ${over.split('.').slice(-1)[0] || over}`
      const conc = num(n.concurrency)
      summary.push([num(n.max_items) !== undefined && `max ${n.max_items}`, conc !== undefined && conc > 1 ? `${conc} at a time` : 'one at a time'].filter(Boolean).join(' · '))
      details.push({ label: 'Over', value: over }, { label: 'As', value: as })
      if (num(n.max_items) !== undefined) details.push({ label: 'Max items', value: String(n.max_items) })
      details.push({ label: 'Concurrency', value: String(conc ?? 1) })
      break
    }
    case 'wait': {
      const appr = n.approval as { from?: unknown; prompt?: unknown } | undefined
      if (appr && typeof appr === 'object') {
        typeLabel = 'Approval'
        summary.push(`from ${str(appr.from) ?? '?'}`)
        details.push({ label: 'Approval from', value: str(appr.from) ?? '?' })
      } else {
        const mode = str(n.for) ? `for ${n.for}` : str(n.until) ? `until ${n.until}` : str(n.event) ? `event ${n.event}` : '?'
        summary.push(mode)
        details.push({ label: 'Waits', value: mode })
      }
      break
    }
    case 'check': {
      const asserts = Array.isArray(n.assert) ? (n.assert as { expr?: unknown; why?: unknown }[]) : []
      const why = asserts.map(a => a && str(a.why)).find(Boolean)
      summary.push([why ?? plural(asserts.length, 'assert'), n.on_fail !== undefined && `on fail: ${String(n.on_fail)}`].filter(Boolean).join(' · '))
      asserts.forEach((a, i) => details.push({ label: `Assert ${i + 1}`, value: [str(a?.expr) ?? '?', str(a?.why) && `(${a.why})`].filter(Boolean).join(' ') }))
      if (n.on_fail !== undefined) details.push({ label: 'On fail', value: String(n.on_fail) })
      break
    }
    case 'end':
      name = label ?? 'End'
      break
    default:
      typeLabel = 'Unknown step'
      summary.push(`kind ${String(n.kind)}`)
  }
  const effect = declaredOrDefaultEffect(n)
  if (effect && kind !== 'trigger') details.push({ label: 'Effect', value: effect })
  if (retryMax !== undefined && (kind === 'tool' || kind === 'mcp')) summary.push(`up to ${plural(retryMax, 'attempt')}`)
  if (retryMax !== undefined) details.push({ label: 'Retry', value: `${plural(retryMax, 'attempt')} max${str(retry?.backoff) ? `, ${retry!.backoff}` : ''}` })
  if (num(n.timeout_ms) !== undefined) details.push({ label: 'Timeout', value: `${Math.round(Number(n.timeout_ms) / 1000)}s` })
  return { typeLabel, name, summary: summary.filter(Boolean), details }
}

export interface OkflowMapOptions {
  status?: Readonly<Record<string, FlowNodeRunStatus>>
}

/**
 * okflow/1 definition → map tree. The top level follows `next` from the
 * trigger; `branch` cases/default and `loop` body are ordered blocks. It never
 * throws on a malformed definition: a node reached twice is drawn once, and a
 * node the trigger never reaches is listed in `orphans`.
 */
export function okflowToWorkflowMap(definition: { nodes?: unknown } | null | undefined, opts: OkflowMapOptions = {}): WorkflowMap {
  const raw = (Array.isArray(definition?.nodes) ? definition!.nodes : []) as RawNode[]
  const byId = new Map<string, RawNode>()
  for (const n of raw) if (n && typeof n === 'object' && typeof n.id === 'string' && !byId.has(n.id)) byId.set(n.id, n)
  if (byId.size === 0) return { items: [], orphans: [] }
  const seen = new Set<string>()

  const stepOf = (n: RawNode, orphan = false): WorkflowMapStep => ({
    id: n.id,
    kind: typeof n.kind === 'string' ? n.kind : 'unknown',
    effect: declaredOrDefaultEffect(n),
    ...describeOkflowNode(n),
    ...(opts.status?.[n.id] ? { status: opts.status[n.id] } : {}),
    ...(orphan ? { orphan: true } : {}),
  })

  const itemFor = (id: string): WorkflowMapItem | null => {
    const n = byId.get(id)
    if (!n || seen.has(id)) return null
    seen.add(id)
    if (n.kind === 'branch') {
      const cases: WorkflowMapCase[] = (Array.isArray(n.cases) ? n.cases : []).map((c) => {
        const rec = (c && typeof c === 'object' ? c : {}) as Record<string, unknown>
        return { label: str(rec.when) ? bareExpr(String(rec.when)) : '?', isDefault: false, items: block(strList(rec.then)) }
      })
      if (n.default !== undefined) cases.push({ label: 'otherwise', isDefault: true, items: block(strList(n.default)) })
      return { type: 'branch', step: stepOf(n), cases }
    }
    if (n.kind === 'loop') return { type: 'loop', step: stepOf(n), body: block(strList(n.body)) }
    return { type: 'step', step: stepOf(n) }
  }
  const block = (ids: string[]): WorkflowMapItem[] => ids.map(itemFor).filter((x): x is WorkflowMapItem => x !== null)

  const start = [...byId.values()].find(n => n.kind === 'trigger') ?? [...byId.values()][0]!
  const items: WorkflowMapItem[] = []
  for (let id: string | undefined = start.id; id !== undefined;) {
    const it = itemFor(id)
    if (!it) break
    items.push(it)
    id = str(byId.get(id)?.next)
  }
  const orphans = [...byId.values()].filter(n => !seen.has(n.id)).map(n => stepOf(n, true))
  return { items, orphans }
}

/** The subset of a routine (Jobs → Schedules) the map needs. */
export interface RoutineMapInput {
  id: number
  title: string
  cron_expr: string
  enabled: boolean
  kind?: 'ai' | 'script' | 'flow'
  agent_context?: string
  workspace?: string
  project?: string | null
  max_queue_depth?: number
  flow_id?: number | null
  script_command?: string | null
  alert_marker?: string | null
  next_run_at?: string | null
}

/**
 * A routine as a map: its schedule is the trigger and what a fire does is the
 * step. An AI routine files a card an agent works; a script routine runs a
 * command and files a card only when it fails or prints the alert marker; a
 * workflow routine runs that workflow (whose own map is on Jobs → Workflows).
 */
export function routineToWorkflowMap(r: RoutineMapInput): WorkflowMap {
  const cron = r.cron_expr || ''
  const trigger: WorkflowMapStep = {
    id: 'trigger',
    kind: 'trigger',
    typeLabel: 'Trigger',
    name: describeCron(cron, { utc: true }),
    summary: [r.enabled ? 'On a schedule' : 'Schedule paused'],
    details: [
      { label: 'Schedule', value: cron ? `${cron} (UTC)` : 'none' },
      { label: 'State', value: r.enabled ? 'enabled' : 'paused' },
      ...(r.next_run_at && r.enabled ? [{ label: 'Next run', value: r.next_run_at }] : []),
      ...(r.max_queue_depth !== undefined ? [{ label: 'Max runs in flight', value: String(r.max_queue_depth) }] : []),
    ],
    effect: null,
  }
  const kind = r.kind ?? 'ai'
  const items: WorkflowMapItem[] = [{ type: 'step', step: trigger }]
  if (kind === 'script') {
    const marker = r.alert_marker || 'ALERT:'
    items.push({
      type: 'step',
      step: {
        id: 'run', kind: 'script', typeLabel: 'Script', name: r.title,
        summary: [clip(r.script_command || 'no command', 60)],
        details: [{ label: 'Command', value: r.script_command || '—' }, { label: 'Alert marker', value: marker }],
        effect: null,
      },
    })
    items.push({
      type: 'branch',
      step: {
        id: 'result', kind: 'branch', typeLabel: 'If / else', name: 'Did it need attention?',
        summary: [`non-zero exit, timeout or "${marker}"`],
        details: [{ label: 'Escalates when', value: `the command exits non-zero, times out, or prints a line starting with ${marker}` }],
        effect: null,
      },
      cases: [
        {
          label: 'needs attention', isDefault: false,
          items: [{
            type: 'step',
            step: {
              id: 'escalate', kind: 'agent', typeLabel: 'Agent session', name: 'File a card',
              summary: ['an agent looks into it'],
              details: [{ label: 'Card', value: `filed in ${r.workspace ?? 'the routine workspace'}` }],
              effect: null,
            },
          }],
        },
        { label: 'all good', isDefault: true, items: [] },
      ],
    })
  } else if (kind === 'flow') {
    items.push({
      type: 'step',
      step: {
        id: 'run', kind: 'flow', typeLabel: 'Workflow', name: r.title,
        summary: [r.flow_id != null ? `runs workflow #${r.flow_id}` : 'runs a workflow'],
        details: [
          { label: 'Workflow', value: r.flow_id != null ? `#${r.flow_id}` : '—' },
          { label: 'Steps', value: 'drawn on Jobs → Workflows' },
        ],
        effect: null,
      },
    })
  } else {
    items.push({
      type: 'step',
      step: {
        id: 'run', kind: 'agent', typeLabel: 'Agent session', name: r.title,
        summary: [[r.agent_context || 'general', r.project].filter(Boolean).join(' · ')],
        details: [
          { label: 'Agent', value: r.agent_context || 'general' },
          ...(r.workspace ? [{ label: 'Workspace', value: r.workspace }] : []),
          ...(r.project ? [{ label: 'Project', value: r.project }] : []),
          { label: 'Each run', value: 'files a card an agent works' },
        ],
        effect: null,
      },
    })
  }
  return { items, orphans: [] }
}

/**
 * Any automation on the Workflows page as a read-only map (obj 902559), drawn
 * from the unified list's data, never from a definition: the schedule (or the
 * interval) is the trigger, what a fire does is the action, and for a
 * scheduled / script task the result is where the outcome lands. Host cron jobs
 * and timers draw trigger → command; background services trigger → service.
 * A workflow item has its own definition map on the workflow's detail view.
 */
export function automationToWorkflowMap(a: AutomationItem, opts: { timeZone?: string } = {}): WorkflowMap {
  const when = a.schedule.cron
    ? describeCronLocal(a.schedule.cron, { clockTz: a.schedule.cron_tz, nextFireAt: a.schedule.next_fire_at, timeZone: opts.timeZone })
    : a.schedule.text
  const next = a.next_run_at ? formatLocalTime(a.next_run_at, { timeZone: opts.timeZone }) : null
  const last = a.last_run ? formatLocalTime(a.last_run.at, { timeZone: opts.timeZone }) : null
  const trigger: WorkflowMapStep = {
    id: 'trigger',
    kind: 'trigger',
    typeLabel: a.kind === 'background-service' ? 'Timer in the server' : 'Schedule',
    name: when,
    summary: [AUTOMATION_STATUS_LABEL[a.status] + (a.status_reason ? ` · ${clip(a.status_reason, 60)}` : '')],
    details: [
      { label: 'Schedule', value: a.schedule.cron ? `${a.schedule.cron} (${a.schedule.cron_tz ?? 'UTC'})` : a.schedule.text },
      { label: 'State', value: AUTOMATION_STATUS_LABEL[a.status] + (a.status_reason ? ` (${a.status_reason})` : '') },
      ...(next ? [{ label: 'Next run', value: `${next.label} (${next.title})` }] : []),
      ...(a.workspace ? [{ label: 'Workspace', value: a.workspace }] : [{ label: 'Scope', value: 'the whole server' }]),
      { label: 'Source', value: a.source },
    ],
    effect: null,
  }
  const items: WorkflowMapItem[] = [{ type: 'step', step: trigger }]
  const act = a.action
  const action: WorkflowMapStep =
    act.type === 'card'
      ? {
          id: 'run', kind: 'agent', typeLabel: 'Open a card', name: a.name,
          summary: [[act.agent || 'general', act.project].filter(Boolean).join(' · ')],
          details: [
            { label: 'Agent', value: act.agent || 'general' },
            ...(act.project ? [{ label: 'Project', value: act.project }] : []),
            ...(act.detail ? [{ label: 'Each run', value: act.detail }] : []),
            { label: 'In flight now', value: String(a.in_flight) },
          ],
          effect: null,
        }
      : act.type === 'script' || act.type === 'command'
        ? {
            id: 'run', kind: 'script', typeLabel: act.type === 'script' ? 'Run a script' : 'Run a command', name: a.name,
            summary: [clip(act.detail || 'no command recorded', 60)],
            details: [
              { label: 'Command', value: act.detail || '—' },
              ...(act.user ? [{ label: 'Runs as', value: act.user }] : []),
              ...(act.log ? [{ label: 'Log', value: act.log }] : []),
            ],
            effect: null,
          }
        : act.type === 'workflow'
          ? {
              id: 'run', kind: 'flow', typeLabel: 'Workflow', name: a.name,
              summary: [act.flow_id != null ? `workflow #${act.flow_id}` : 'runs a workflow'],
              details: [{ label: 'Workflow', value: act.flow_id != null ? `#${act.flow_id}` : '—' }],
              effect: null,
            }
          : {
              id: 'run', kind: 'tool', typeLabel: 'Background service', name: a.name,
              summary: [clip(a.description, 60)],
              details: [
                { label: 'What it does', value: a.description },
                { label: 'Switch', value: act.detail || 'always on' },
                ...(act.setting_key ? [{ label: 'Setting (read only here)', value: act.setting_key }] : []),
              ],
              effect: null,
            }
  items.push({ type: 'step', step: action })
  if (act.type === 'card' || act.type === 'script') {
    items.push({
      type: 'step',
      step: {
        id: 'result', kind: 'end', typeLabel: 'Result', name: act.type === 'card' ? 'The card lands on Runs' : 'Output kept on Runs',
        summary: [last ? `last run ${last.label}: ${a.last_run!.outcome.replace(/_/g, ' ')}` : 'no run yet'],
        details: [
          { label: 'Where', value: act.type === 'card' ? 'Workflows → Runs, and the card on the board' : 'Workflows → Runs (a card only when it fails or alerts)' },
          ...(last ? [{ label: 'Last run', value: `${last.label}: ${a.last_run!.outcome} (${last.title})` }] : []),
        ],
        effect: null,
      },
    })
  }
  return { items, orphans: [] }
}


/** Every step on the map, depth-first in reading order (list view, panel lookup). */
export function flattenWorkflowMap(map: WorkflowMap): { step: WorkflowMapStep; depth: number; via?: string }[] {
  const out: { step: WorkflowMapStep; depth: number; via?: string }[] = []
  const walk = (items: WorkflowMapItem[], depth: number, via?: string) => {
    items.forEach((it, i) => {
      out.push({ step: it.step, depth, ...(i === 0 && via ? { via } : {}) })
      if (it.type === 'branch') for (const c of it.cases) walk(c.items, depth + 1, c.label)
      if (it.type === 'loop') walk(it.body, depth + 1, 'for each item')
    })
  }
  walk(map.items, 0)
  for (const o of map.orphans) out.push({ step: o, depth: 0 })
  return out
}

// ── Layout ──────────────────────────────────────────────────────────────────

export const MAP_CARD_W = 264
export const MAP_CARD_H = 76
const GAP_Y = 44
const GAP_Y_LABEL = 64
const GAP_X = 40
const LOOP_PAD_X = 24
const LOOP_HEADER_H = MAP_CARD_H + 8
const LOOP_PAD_BOTTOM = 36
const ORPHAN_GAP = 72
const CHIP_W = 200
const CHIP_W_EMPTY = 168
const CHIP_H = 26
const CHIP_GAP = 28

export interface WorkflowMapNodeData extends Record<string, unknown> {
  step: WorkflowMapStep
  variant: 'step' | 'loop' | 'case'
  /** Case chips only: the case runs nothing, the workflow continues. */
  empty?: boolean
  selected?: boolean
}
export type WorkflowMapRFNode = Node<WorkflowMapNodeData>

export interface WorkflowMapLayout {
  nodes: WorkflowMapRFNode[]
  edges: Edge[]
  width: number
  height: number
}

interface Exit { source: string; sourceHandle?: string; label?: string }
interface Laid {
  w: number
  h: number
  /** Nodes positioned relative to this block; nodes with `parentId` are relative to their loop. */
  nodes: WorkflowMapRFNode[]
  edges: Edge[]
  entry: string | null
  exits: Exit[]
}

const cardNode = (step: WorkflowMapStep, x: number, y: number): WorkflowMapRFNode => ({
  id: step.id,
  type: 'mapStep',
  position: { x, y },
  data: { step, variant: 'step' },
  width: MAP_CARD_W,
  height: MAP_CARD_H,
  style: { width: MAP_CARD_W, height: MAP_CARD_H },
  draggable: false,
  connectable: false,
  deletable: false,
  selectable: true,
})

/** Move every block-root node (no parent) by dx/dy; loop children stay relative to their loop. */
function shift(nodes: WorkflowMapRFNode[], dx: number, dy: number): WorkflowMapRFNode[] {
  return nodes.map(n => (n.parentId ? n : { ...n, position: { x: n.position.x + dx, y: n.position.y + dy } }))
}

export function layoutWorkflowMap(map: WorkflowMap): WorkflowMapLayout {
  let edgeSeq = 0
  const edge = (from: Exit, to: string): Edge => ({
    id: `m${edgeSeq++}-${from.source}-${to}`,
    source: from.source,
    target: to,
    ...(from.sourceHandle ? { sourceHandle: from.sourceHandle } : {}),
    ...(from.label ? { label: from.label.length > 32 ? `${from.label.slice(0, 31)}…` : from.label } : {}),
    type: 'smoothstep',
    pathOptions: { borderRadius: 10 },
    focusable: false,
    deletable: false,
    selectable: false,
    reconnectable: false,
  }) as Edge

  /** A branch case's label chip; for an empty case (or "no match") it is the whole lane. */
  const caseChip = (branchId: string, i: number, label: string, empty: boolean): WorkflowMapRFNode => {
    const id = `${branchId}__case${i}`
    const step: WorkflowMapStep = {
      id, kind: 'case', typeLabel: 'Path', name: shortExpr(label), summary: [],
      details: [{ label: 'Path', value: empty ? `${label}: nothing runs here, the workflow continues` : label }], effect: null,
    }
    const w = empty ? CHIP_W_EMPTY : CHIP_W
    return {
      ...cardNode(step, 0, 0), type: 'mapCase', data: { step, variant: 'case', empty },
      width: w, height: CHIP_H, style: { width: w, height: CHIP_H }, selectable: false, focusable: false,
    }
  }

  const layItem = (it: WorkflowMapItem): Laid => {
    if (it.type === 'step') {
      return {
        w: MAP_CARD_W, h: MAP_CARD_H, nodes: [cardNode(it.step, 0, 0)], edges: [], entry: it.step.id,
        exits: it.step.kind === 'end' ? [] : [{ source: it.step.id }],
      }
    }
    if (it.type === 'branch') {
      // One column per case, each headed by a chip naming the case (so labels
      // never collide on a shared line). An empty case, and "no match" when
      // there is no otherwise, is a lane holding only its chip: its line never
      // runs behind another column's cards.
      const cases = it.cases.map(c => ({ label: c.label, items: c.items }))
      if (!it.cases.some(c => c.isDefault)) cases.push({ label: 'no match', items: [] })
      const lanes: Laid[] = cases.map((c, i) => {
        const empty = c.items.length === 0
        const chip = caseChip(it.step.id, i, c.label, empty)
        const cw = Number(chip.width)
        if (empty) return { w: cw, h: CHIP_H, nodes: [chip], edges: [], entry: chip.id, exits: [{ source: chip.id }] }
        const col = laySeq(c.items)
        const w = Math.max(cw, col.w)
        const colTop = CHIP_H + CHIP_GAP
        return {
          w, h: colTop + col.h,
          nodes: [{ ...chip, position: { x: (w - cw) / 2, y: 0 } }, ...shift(col.nodes, (w - col.w) / 2, colTop)],
          edges: col.entry ? [edge({ source: chip.id }, col.entry), ...col.edges] : col.edges,
          entry: chip.id,
          exits: col.exits,
        }
      })
      const colsW = lanes.reduce((s, l) => s + l.w, 0) + Math.max(0, lanes.length - 1) * GAP_X
      const w = Math.max(MAP_CARD_W, colsW)
      const nodes: WorkflowMapRFNode[] = [cardNode(it.step, (w - MAP_CARD_W) / 2, 0)]
      const edges: Edge[] = []
      const exits: Exit[] = []
      let x = (w - colsW) / 2
      let h = MAP_CARD_H
      const top = MAP_CARD_H + GAP_Y
      for (const laid of lanes) {
        nodes.push(...shift(laid.nodes, x, top))
        edges.push(edge({ source: it.step.id }, laid.entry!), ...laid.edges)
        exits.push(...laid.exits)
        h = Math.max(h, top + laid.h)
        x += laid.w + GAP_X
      }
      return { w, h, nodes, edges, entry: it.step.id, exits }
    }
    // loop: a frame (the group node) whose header is the loop's own card.
    const body = laySeq(it.body)
    const w = Math.max(MAP_CARD_W + 2 * LOOP_PAD_X, body.w + 2 * LOOP_PAD_X)
    const bodyTop = LOOP_HEADER_H + GAP_Y_LABEL - 8
    const h = body.entry ? bodyTop + body.h + LOOP_PAD_BOTTOM : LOOP_HEADER_H + LOOP_PAD_BOTTOM
    const group: WorkflowMapRFNode = {
      ...cardNode(it.step, 0, 0),
      type: 'mapLoop',
      data: { step: it.step, variant: 'loop' },
      width: w,
      height: h,
      style: { width: w, height: h },
    }
    const children = shift(body.nodes, (w - body.w) / 2, bodyTop).map(n => (n.parentId ? n : { ...n, parentId: it.step.id, extent: 'parent' as const }))
    const edges = body.entry ? [edge({ source: it.step.id, sourceHandle: 'body', label: 'each item' }, body.entry), ...body.edges] : body.edges
    return { w, h, nodes: [group, ...children], edges, entry: it.step.id, exits: [{ source: it.step.id, sourceHandle: 'out' }] }
  }

  const laySeq = (items: WorkflowMapItem[]): Laid => {
    const parts = items.map(layItem)
    const w = parts.reduce((m, p) => Math.max(m, p.w), 0)
    const nodes: WorkflowMapRFNode[] = []
    const edges: Edge[] = []
    let y = 0
    let prev: Exit[] | null = null
    for (const p of parts) {
      if (prev) y += prev.some(e => e.label) ? GAP_Y_LABEL : GAP_Y
      nodes.push(...shift(p.nodes, (w - p.w) / 2, y))
      if (prev && p.entry) for (const ex of prev) edges.push(edge(ex, p.entry))
      edges.push(...p.edges)
      y += p.h
      prev = p.exits
    }
    return { w, h: y, nodes, edges, entry: parts[0]?.entry ?? null, exits: prev ?? [] }
  }

  const main = laySeq(map.items)
  const nodes = [...main.nodes]
  let width = main.w
  let height = main.h
  if (map.orphans.length) {
    // Unreached steps: one row under the map, no lines (nothing leads to them).
    const top = main.h + (main.h > 0 ? ORPHAN_GAP : 0)
    const rowW = map.orphans.length * MAP_CARD_W + (map.orphans.length - 1) * GAP_X
    width = Math.max(width, rowW)
    const x0 = (width - rowW) / 2
    map.orphans.forEach((s, i) => nodes.push(cardNode(s, x0 + i * (MAP_CARD_W + GAP_X), top)))
    height = top + MAP_CARD_H
    // Re-centre the main column if the orphan row is the widest thing.
    if (rowW > main.w) {
      const dx = (rowW - main.w) / 2
      for (let i = 0; i < main.nodes.length; i++) if (!nodes[i]!.parentId) nodes[i] = { ...nodes[i]!, position: { x: nodes[i]!.position.x + dx, y: nodes[i]!.position.y } }
    }
  }
  return { nodes, edges: main.edges, width, height }
}

/** Absolute rectangle of every node (tests + fit). */
export function mapAbsoluteRects(nodes: readonly WorkflowMapRFNode[]): Map<string, { x: number; y: number; w: number; h: number; parent: string | null }> {
  const byId = new Map(nodes.map(n => [n.id, n]))
  const abs = (n: WorkflowMapRFNode): { x: number; y: number } => {
    if (!n.parentId) return n.position
    const p = abs(byId.get(n.parentId)!)
    return { x: p.x + n.position.x, y: p.y + n.position.y }
  }
  const out = new Map<string, { x: number; y: number; w: number; h: number; parent: string | null }>()
  for (const n of nodes) {
    const a = abs(n)
    out.set(n.id, { x: a.x, y: a.y, w: Number(n.width), h: Number(n.height), parent: n.parentId ?? null })
  }
  return out
}
