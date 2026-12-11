/**
 * The live server's 18 routines as of 2026-12-07 (obj 902559), shape-only:
 * counts, kinds, workspaces and enabled/paused state match the read-only
 * inspection on the card; titles and prompts are SYNTHETIC stand-ins. Used by
 * the automations tests and the Workflows page screenshot seed.
 */
export interface FixtureRoutine {
  id: number
  name: string
  title: string
  workspace: string
  cron: string
  enabled: boolean
  agent: string
  prompt: string
  last_run_at: string | null
}

const paused = (id: number, name: string, title: string, workspace: string, cron: string, last: string): FixtureRoutine =>
  ({ id, name, title, workspace, cron, enabled: false, agent: 'cto', prompt: `${title}: check, summarise, report.`, last_run_at: last })

export const LIVE_ROUTINES: FixtureRoutine[] = [
  paused(900536, 'board-hygiene', 'Board hygiene sweep', 'your-org', '7 6 * * *', '2026-11-17 06:07:00'),
  paused(900537, 'example-supabase-health-probe', 'Supabase health probe', 'your-org', '17 * * * *', '2026-11-17 05:17:00'),
  paused(900538, 'docs-breathe', 'Docs breathe pass', 'your-org', '7 9 * * 1', '2026-11-16 09:07:00'),
  paused(900539, 'docs-breathe-ovh-seed', 'Docs breathe (OVH seed)', 'your-org', '37 9 * * 1', '2026-11-16 09:37:00'),
  paused(900540, 'weekly-competitor-scan', 'Weekly competitor scan', 'your-org', '7 13 * * 1', '2026-11-16 13:07:00'),
  paused(900541, 'pipeline-digest', 'Pipeline digest', 'your-org', '7 12 * * 1-5', '2026-11-14 12:07:00'),
  paused(900542, 'inbox-triage', 'Inbox triage', 'your-org', '7 14 * * *', '2026-11-12 14:07:00'),
  paused(900543, 'seo-rank-check', 'SEO rank check', 'your-org', '7 10 * * 3', '2026-11-11 10:07:00'),
  paused(900544, 'client-health-review', 'Client health review', 'your-org', '7 15 * * 5', '2026-11-13 15:07:00'),
  paused(900545, 'invoice-reminders', 'Invoice reminders', 'your-org', '7 13 1 * *', '2026-11-01 13:07:00'),
  paused(900546, 'content-calendar', 'Content calendar refresh', 'your-org', '7 11 * * 1', '2026-11-09 11:07:00'),
  paused(900547, 'lead-list-refresh', 'Lead list refresh', 'your-org', '7 8 * * 2', '2026-11-10 08:07:00'),
  paused(900548, 'kpi-snapshot', 'KPI snapshot', 'your-org', '7 23 * * *', '2026-11-15 23:07:00'),
  paused(900549, 'example-backlog-groom', 'Backlog groom', 'example', '7 16 * * 4', '2026-10-30 16:07:00'),
  paused(900550, 'example-daily-brief', 'Daily brief (example)', 'example', '3 6 * * *', '2026-11-02 06:03:00'),
  paused(900551, 'example-weekly-report', 'Weekly report (example)', 'example', '3 7 * * 1', '2026-11-02 07:03:00'),
  paused(900552, 'example-hourly-check', 'Hourly check (example)', 'example', '33 * * * *', '2026-11-15 10:33:00'),
  { id: 900553, name: 'high-agency:operation-kit-dev', title: 'High Agency wake: Operation Kit Dev', workspace: 'operationkit', cron: '28 * * * *', enabled: true, agent: 'operation-kit-dev', prompt: 'Orient, close the loop first, choose one project, report.', last_run_at: '2026-12-07 11:28:00' },
]

type Db = { prepare: (sql: string) => { run: (...a: unknown[]) => { lastInsertRowid: number | bigint }; get: (...a: unknown[]) => unknown } }

/**
 * Insert the 18 routines plus the cards the card describes: board-hygiene has 6
 * cancelled + 2 review cards (the old "8 in flight"), the probe 3 cancelled + 3
 * review, docs-breathe 1 review, docs-breathe-ovh-seed 1 cancelled, and the
 * High Agency routine has done/cancelled cards whose fire rows are stuck at
 * 'dispatched'. Returns the ids it made.
 */
export function seedLiveRoutines(db: Db): { cards: Record<string, number[]>; stuckRuns: number[] } {
  const cards: Record<string, number[]> = {}
  const stuckRuns: number[] = []
  const card = (routineId: number, ws: string, status: string, title: string, disposition: string | null = null) => {
    const id = Number(db.prepare(
      `INSERT INTO objectives (title, agent_context, workspace, status, routine_id, job_disposition, created_at, updated_at)
       VALUES (?, 'cto', ?, ?, ?, ?, '2026-11-15 10:00:00', '2026-11-15 11:00:00')`,
    ).run(title, ws, status, routineId, disposition).lastInsertRowid)
    ;(cards[String(routineId)] ??= []).push(id)
    return id
  }
  for (const r of LIVE_ROUTINES) {
    const tpl = JSON.stringify({ title: r.title, description: r.prompt, workspace: r.workspace, agent_context: r.agent })
    db.prepare(
      `INSERT INTO routines (id, name, cron_expr, objective_template, enabled, max_queue_depth, last_run_at)
       VALUES (?, ?, ?, ?, ?, 1, ?)`,
    ).run(r.id, r.name, r.cron, tpl, r.enabled ? 1 : 0, r.last_run_at)
  }
  for (let i = 0; i < 6; i++) card(900536, 'your-org', 'cancelled', `Board hygiene run ${i + 1}`)
  for (let i = 0; i < 2; i++) card(900536, 'your-org', 'review', `Board hygiene review ${i + 1}`)
  for (let i = 0; i < 3; i++) card(900537, 'your-org', 'cancelled', `Probe run ${i + 1}`)
  for (let i = 0; i < 3; i++) card(900537, 'your-org', 'review', `Probe review ${i + 1}`)
  card(900538, 'your-org', 'review', 'Docs breathe review')
  card(900539, 'your-org', 'cancelled', 'Docs breathe seed')
  // High Agency wake cards: done / done-asking / cancelled, each with a fire row stuck at 'dispatched'.
  const ha = [
    card(900553, 'operationkit', 'done', 'High Agency wake 1'),
    card(900553, 'operationkit', 'done', 'High Agency wake 2', 'needs_review'),
    card(900553, 'operationkit', 'cancelled', 'High Agency wake 3'),
  ]
  ha.forEach((objId, i) => {
    stuckRuns.push(Number(db.prepare(
      `INSERT INTO routine_runs (routine_id, kind, source, status, objective_id, started_at)
       VALUES (900553, 'ai', 'cron', 'dispatched', ?, ?)`,
    ).run(objId, `2026-11-15T1${i}:28:00.000Z`).lastInsertRowid))
  })
  return { cards, stuckRuns }
}
