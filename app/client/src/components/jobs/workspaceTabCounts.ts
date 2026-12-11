/**
 * Counts on the Workflows page's workspace filter (obj 900868).
 *
 * Bug: the tabs always counted agent-job runs + workflow RUNS, whatever the page
 * showed. On the Workflows view (which lists workflow DEFINITIONS) "All 9" sat on
 * top of an empty "No workflows yet" list, because those 9 were runs. A count must
 * describe the rows the current view would show for that workspace, so:
 *
 *   view = 'workflows'  → automations in the workspace (obj 902559: the Workflows
 *                         tab lists every automation, not only workflow definitions;
 *                         SERVER_WIDE counts the server's own jobs, workspace null)
 *   view = 'runs'       → agent-job runs (unless kind = 'flow') + workflow runs (unless kind = 'agent')
 *
 * These mirror the `jobs` / `visibleFlowRuns` / `visibleAutomations` filters in
 * JobsBoard.tsx; keep the two in step.
 */
export type CountView = 'runs' | 'workflows'
export type CountKind = 'all' | 'agent' | 'flow'

/** Filter key for the server's own automations (host jobs, background services: workspace null). */
export const SERVER_WIDE = '__server__'

export interface WorkspaceTabCountsInput {
  view: CountView
  kind: CountKind
  jobs: ReadonlyArray<{ workspace?: string | null }>
  flowRuns: ReadonlyArray<{ workspace: string }>
  automations: ReadonlyArray<{ workspace: string | null }>
}

/** Does a row with workspace `w` show under the filter `ws` (null = every workspace)? */
export function inWorkspaceFilter(w: string | null | undefined, ws: string | null): boolean {
  if (ws == null) return true
  if (ws === SERVER_WIDE) return w == null
  return w === ws
}

/** Rows the current view would show for `ws` (null = every workspace). */
export function countForWorkspace(input: WorkspaceTabCountsInput, ws: string | null): number {
  const inWs = (w: string | null | undefined) => inWorkspaceFilter(w, ws)
  if (input.view === 'workflows') return input.automations.filter(a => inWs(a.workspace)).length
  const jobs = input.kind === 'flow' ? 0 : input.jobs.filter(j => inWs(j.workspace)).length
  const runs = input.kind === 'agent' ? 0 : input.flowRuns.filter(r => inWs(r.workspace)).length
  return jobs + runs
}
