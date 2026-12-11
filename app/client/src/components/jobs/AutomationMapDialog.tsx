import { useMemo } from 'react'
import { History, Workflow, X } from 'lucide-react'
import type { AutomationItem } from '../../../../shared/automations'
import { AUTOMATION_KIND_LABEL, AUTOMATION_STATUS_LABEL, isActiveAutomation } from '../../../../shared/automations'
import { automationToWorkflowMap } from '../../lib/workflow-map'
import { humanize } from '../../lib/format'
import { Badge, Button, IconButton, Modal } from '../ui'
import { WorkflowMap } from '../workflow-map/WorkflowMap'
import { automationScheduleText } from './AutomationsPanel'
import { LocalTime } from './LocalTime'

/**
 * The read-only map of one automation (obj 902559), drawn by the same
 * WorkflowMap as #902548: what starts it, what it does, where the result goes.
 * Nothing here changes the automation; a scheduled task links to its runs and a
 * workflow to its own step-by-step chart.
 */
export function AutomationMapDialog({
  item,
  labelOf,
  onClose,
  onOpenRuns,
  onOpenWorkflow,
  timeZone,
}: {
  item: AutomationItem
  labelOf: (ws: string) => string
  onClose: () => void
  onOpenRuns?: (routineId: number, title: string) => void
  onOpenWorkflow?: (flowId: number) => void
  timeZone?: string
}) {
  const map = useMemo(() => automationToWorkflowMap(item, { timeZone }), [item, timeZone])
  const active = isActiveAutomation(item)
  return (
    <Modal open onClose={onClose} variant="sheet" labelledBy="automation-map-title" panelClassName="flex flex-col sm:w-[min(980px,96vw)]">
      <div className="flex shrink-0 items-start justify-between gap-3 border-b border-line px-4 py-3" data-testid="automation-map-dialog">
        <div className="min-w-0">
          <div className="text-xs font-semibold uppercase tracking-eyebrow text-fg-3">{AUTOMATION_KIND_LABEL[item.kind]} · map</div>
          <h2 id="automation-map-title" className="truncate text-lg font-semibold text-fg-0" title={item.name}>{item.name}</h2>
          <div className="mt-1 flex flex-wrap items-center gap-1.5">
            <Badge tone={active ? 'verify' : item.status === 'auto-paused' ? 'alarm' : 'neutral'}>{AUTOMATION_STATUS_LABEL[item.status]}</Badge>
            <Badge tone="neutral">{item.workspace ? labelOf(item.workspace) : 'Server-wide'}</Badge>
            {item.in_flight > 0 && <Badge tone="info">{item.in_flight} in flight</Badge>}
          </div>
        </div>
        <IconButton label="Close" onClick={onClose}>
          <X aria-hidden="true" className="h-4 w-4" />
        </IconButton>
      </div>
      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-4">
        <p className="text-sm text-fg-1">{item.description}</p>
        <dl className="grid grid-cols-[minmax(0,7rem)_minmax(0,1fr)] gap-x-3 gap-y-1.5 text-xs">
          <dt className="text-fg-3">Schedule</dt>
          <dd className="text-fg-1">{automationScheduleText(item, timeZone)}</dd>
          <dt className="text-fg-3">Next run</dt>
          <dd className="text-fg-1">{item.next_run_at ? <LocalTime at={item.next_run_at} timeZone={timeZone} /> : active ? '—' : 'Not while it is paused'}</dd>
          <dt className="text-fg-3">Last run</dt>
          <dd className="text-fg-1">{item.last_run ? <><LocalTime at={item.last_run.at} timeZone={timeZone} /> · {humanize(item.last_run.outcome)}</> : 'No run recorded'}</dd>
          {item.status_reason && (<><dt className="text-fg-3">Why not active</dt><dd className="text-fg-1">{item.status_reason}</dd></>)}
          <dt className="text-fg-3">Source</dt>
          <dd className="break-words font-mono text-fg-1">{item.source}</dd>
        </dl>
        <div data-testid="automation-map">
          <WorkflowMap map={map} />
        </div>
        <div className="flex flex-wrap gap-2">
          {item.routine_id != null && onOpenRuns && (
            <Button variant="secondary" size="sm" leftIcon={<History className="h-3.5 w-3.5" />} onClick={() => onOpenRuns(item.routine_id!, item.name)}>
              See its runs
            </Button>
          )}
          {item.flow_id != null && onOpenWorkflow && (
            <Button variant="secondary" size="sm" leftIcon={<Workflow className="h-3.5 w-3.5" />} onClick={() => onOpenWorkflow(item.flow_id!)}>
              Open the workflow's own map
            </Button>
          )}
        </div>
        <p className="text-xs text-fg-3">Read-only. This map never starts, pauses or edits the automation.</p>
      </div>
    </Modal>
  )
}
