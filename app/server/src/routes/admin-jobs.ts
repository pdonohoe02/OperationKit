/**
 * Admin jobs/assistant/strategy routes —
 * extracted from admin.ts (behavior frozen).
 *
 * Auth is applied by the admin.ts facade. Paths are unchanged.
 */
import { resolveWriteWorkspace } from '../services/workspaces.js'
import { Router } from 'express'
import type { Response } from 'express'
import { spawn } from 'child_process'
import fs from 'fs'
import path from 'path'
import { getDb } from '../db/index.js'
import type { AuthRequest } from '../middleware/auth.js'
import { pickAccount } from '../services/account-router.js'
import { runDreamCycle, getKnowledgeHealth } from '../services/dream-cycle.js'
import {
  fireRoutine,
  nextRunAt,
  describeCron,
  validateCronExpr,
  routinesGloballyEnabled,
  computeRoutineHealth,
  routinesHealth,
  type RoutineRow,
} from '../services/routine-scheduler.js'
import { autoPauseThreshold, pauseRoutine, resumeRoutine } from '../services/routine-auto-pause.js'
import { routineInFlight } from '../services/automations/in-flight.js'
import { routineClockTz } from '../services/automations/list.js'
import { getRoutineExecution, listRoutineExecutions, routineInfo } from '../services/routine-runs.js'
import type { JobExecutionsResponse } from '../../../shared/job-executions.js'
import { ASSISTANT_DIR, AI_WORKSPACE_DIR, SKILLS_DIR } from '../config.js'
import { knowledgeBaseRoot } from '../lib/knowledge-base-root.js'
import { resolveAssistantPersona } from '../services/assistant-persona.js'
import { getSkillGraph } from '../services/skill-graph.js'
import { buildIgnoredSkillsList, buildSkillComparison, buildSkillUsageReport } from '../services/skill-usage.js'

const router = Router()

// Assistant files
router.get('/assistant', (_req: AuthRequest, res) => {
  try {
    const files: Record<string, { content: string; modifiedAt: string; size: number }> = {}
    for (const filename of ['loops.md', 'conversation.md', 'context.md']) {
      const filePath = path.join(ASSISTANT_DIR, filename)
      try {
        const stat = fs.statSync(filePath)
        files[filename] = {
          content: fs.readFileSync(filePath, 'utf-8'),
          modifiedAt: stat.mtime.toISOString(),
          size: stat.size,
        }
      } catch {
        files[filename] = { content: '', modifiedAt: '', size: 0 }
      }
    }
    res.json(files)
  } catch {
    res.status(500).json({ error: 'Failed to read assistant files' })
  }
})

// Assistant ingest
router.post('/assistant/ingest', async (req: AuthRequest, res) => {
  const { text } = req.body as { text?: string }
  if (!text?.trim()) {
    res.status(400).json({ error: 'text is required' })
    return
  }

  const account = pickAccount()
  if (!account) {
    res.status(503).json({ error: 'All Claude accounts are rate-limited. Try again later.' })
    return
  }

  // Persona comes from the agent registry (ASSISTANT_AGENT_SLUG), not a hardcoded
  // `assistant` slug or a hardcoded persona-file path (obj 709956, Phase 4). A
  // blank-slate install has no such row, so ingest falls back to generic wording
  // rather than pointing at a persona file that does not exist.
  const persona = resolveAssistantPersona()
  const loopsPath = `${ASSISTANT_DIR}/loops.md`
  const ingestPrompt = [
    persona?.manualPath
      ? `You are the ${persona.label} persona. Read ${persona.manualPath} for your full instructions.`
      : "You are the operator's personal assistant, handling capture-and-file for them.",
    `Read ${SKILLS_DIR}/loop-tracker/SKILL.md for loop management rules.`,
    `Read ${loopsPath} for current open loops.`,
    "",
    "The operator is pasting content for ingestion from the app UI.",
    "Process this content:",
    `1. Extract any knowledge, insights, or reference material and add it to the vault at ${knowledgeBaseRoot()}/ following the vault schema`,
    `2. Identify any action items, ideas, decisions, or follow-ups and create loops in ${loopsPath}`,
    "3. Do NOT create loops for items that already exist as open loops",
    "4. Do NOT create loops for board objectives (cards)",
    "",
    "Respond with a brief summary of what was captured: knowledge added and loops created.",
    "Keep it concise - this is displayed in a UI card.",
    "",
    "--- BEGIN CONTENT ---",
    text.trim(),
    "--- END CONTENT ---",
  ].join("\n")

  const tmpFile = `/tmp/ingest-${Date.now()}.txt`
  fs.writeFileSync(tmpFile, ingestPrompt)
  fs.chmodSync(tmpFile, '644')

  try {
    const proc = spawn('su', ['-s', '/bin/bash', 'ccuser', '-c',
      `export HOME=${account.homeDir} && cd ${AI_WORKSPACE_DIR} && claude -p "$(cat ${tmpFile})" --dangerously-skip-permissions --output-format stream-json --verbose`
    ], {
      env: { ...process.env, HOME: account.homeDir, USER: 'ccuser', TERM: 'dumb' },
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    let responseText = ''

    proc.stdout?.on('data', (data: Buffer) => {
      for (const line of data.toString().split('\n')) {
        const trimmed = line.trim()
        if (!trimmed) continue
        try {
          const event = JSON.parse(trimmed)
          if (event.type === 'assistant' && event.message?.content) {
            for (const block of event.message.content) {
              if (block.type === 'text') responseText += block.text
            }
          }
        } catch {}
      }
    })

    const timeout = setTimeout(() => {
      try { proc.kill('SIGTERM') } catch {}
    }, 5 * 60 * 1000)

    proc.on('exit', () => {
      clearTimeout(timeout)
      try { fs.unlinkSync(tmpFile) } catch {}
      res.json({ response: responseText || 'Processing complete but no summary generated.' })
    })
  } catch {
    try { fs.unlinkSync(tmpFile) } catch {}
    res.status(500).json({ error: 'Failed to start ingestion session' })
  }
})

// Skill graph — agent -> skill -> tool, derived from the okit-validated
// frontmatter layer graph (obj 707012). This used to serve raw registry.json,
// whose hand-maintained `graph` block was a stale second description of the
// same edges (11 agents where the real number is 19, dangling targets, no
// validator). See services/skill-graph.ts for what is and is not served.
router.get('/skill-graph', async (_req: AuthRequest, res) => {
  try {
    res.json(await getSkillGraph())
  } catch (err) {
    res.status(503).json({ error: err instanceof Error ? err.message : 'Skill graph unavailable' })
  }
})

// Skill usage (obj 902574) — which skills get loaded, which are ignored, and how
// cards that used one compare on time and cost. All three are READ-ONLY: nothing
// here (or in services/skill-usage.ts) deletes, moves or disables a skill.
// Admin only (the admin.ts facade). `?workspace=<slug>` narrows to one workspace.
const usageWorkspace = (req: AuthRequest): string | null => {
  const w = typeof req.query.workspace === 'string' ? req.query.workspace.trim() : ''
  return w && w !== 'all' ? w.slice(0, 120) : null
}
router.get('/skill-usage', (req: AuthRequest, res) => {
  try {
    res.json(buildSkillUsageReport(getDb(), { workspace: usageWorkspace(req) }))
  } catch (err) {
    console.error('[skill-usage] report failed:', err)
    res.status(500).json({ error: 'Skill usage unavailable' })
  }
})
router.get('/skill-usage/comparison', (req: AuthRequest, res) => {
  const days = Number(req.query.window_days)
  try {
    res.json(buildSkillComparison(getDb(), {
      workspace: usageWorkspace(req),
      windowDays: Number.isFinite(days) && days > 0 ? days : undefined,
    }))
  } catch (err) {
    console.error('[skill-usage] comparison failed:', err)
    res.status(500).json({ error: 'Skill comparison unavailable' })
  }
})
router.get('/skill-usage/ignored', (req: AuthRequest, res) => {
  try {
    res.json(buildIgnoredSkillsList(getDb(), { workspace: usageWorkspace(req) }))
  } catch (err) {
    console.error('[skill-usage] ignored list failed:', err)
    res.status(500).json({ error: 'Ignored skills list unavailable' })
  }
})

// Dream cycle — manual trigger
// Accepts optional { phase: "blockers" | "rollup" | ... | "health" | "all" }
router.post('/dream-cycle', async (req: AuthRequest, res) => {
  const phase = (req.body as { phase?: string }).phase || (req.query.phase as string) || 'all'
  try {
    const start = Date.now()
    const result = await runDreamCycle(phase)
    const elapsed = Date.now() - start
    console.log(`[dream-cycle] Manual run (${phase}) completed in ${elapsed}ms`)
    res.json(result)
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : 'Dream cycle failed' })
  }
})

// Knowledge health scores — latest + 7-day trend
router.get('/knowledge-health', (_req: AuthRequest, res) => {
  try {
    res.json(getKnowledgeHealth())
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to read health scores' })
  }
})

// ── Scheduled routines (the "queued jobs + cadence" view for the Jobs tab) ───
// Browser-facing, admin-only mirror of the localhost-only /api/internal/routines.
// Enriches each routine definition with a derived workspace (lives in the
// objective_template, not a column), human cadence, next-run time, and a count
// of its still-open runs — everything the Jobs board needs to show "what's
// scheduled, on what cadence, in which workspace".

/** Safely pull a string field out of a routine's parsed objective_template. */
/**
 * The routine-name slug for a strategy job title: lowercase, runs of anything but
 * `a-z0-9` become one `-`, no `-` at either end, at most 48 characters. Same output
 * as `.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
 * .slice(0, 48)`, built in one pass because the `-+$` alternative backtracks
 * polynomially (CodeQL js/polynomial-redos).
 */
export function jobTitleSlug(title: string): string {
  const lower = title.trim().toLowerCase()
  let out = ''
  let gap = false
  for (const ch of lower) {
    if ((ch >= 'a' && ch <= 'z') || (ch >= '0' && ch <= '9')) {
      if (gap && out) out += '-'
      out += ch
      gap = false
    } else {
      gap = true
    }
  }
  return out.slice(0, 48)
}

function tplStr(tpl: Record<string, unknown>, key: string, fallback = ''): string {
  const v = tpl[key]
  return typeof v === 'string' && v.length > 0 ? v : fallback
}

router.get('/routines', (_req: AuthRequest, res) => {
  try {
    const rows = getDb()
      .prepare('SELECT * FROM routines ORDER BY id')
      .all() as RoutineRow[]
    // obj 902559: "in flight" = real running work only (never cancelled / review /
    // done cards), and for a paused task only a card whose session is live.
    // obj 2384 — resolve the owning Strategy's title so the Jobs UI can show which
    // strategy steers each routine (null for standalone routines).
    const strategyStmt = getDb().prepare('SELECT title FROM objectives WHERE id = ?')
    const routines = rows.map((r) => {
      let tpl: Record<string, unknown> = {}
      try {
        tpl = JSON.parse(r.objective_template) as Record<string, unknown>
      } catch {
        // leave tpl empty — derived fields fall back below
      }
      const pending = routineInFlight(getDb(), r.id, r.enabled === 1)
      const next = nextRunAt(r.cron_expr)
      const health = computeRoutineHealth(r)
      return {
        id: r.id,
        name: r.name,
        cron_expr: r.cron_expr,
        cadence: describeCron(r.cron_expr),
        enabled: r.enabled === 1,
        max_queue_depth: r.max_queue_depth,
        last_run_at: r.last_run_at,
        next_run_at: next ? next.toISOString() : null,
        // obj 902559: when the schedule matches next (also while paused), so the page
        // can say the time in the viewer's own zone.
        schedule_next_at: next ? next.toISOString() : null,
        created_at: r.created_at,
        title: tplStr(tpl, 'title', r.name),
        workspace: resolveWriteWorkspace(tplStr(tpl, 'workspace')),
        agent_context: tplStr(tpl, 'agent_context'),
        project: tplStr(tpl, 'project') || null,
        category: tplStr(tpl, 'category', 'general'),
        strategy_objective_id: r.strategy_objective_id ?? null,
        strategy_title:
          r.strategy_objective_id != null
            ? ((strategyStmt.get(r.strategy_objective_id) as { title: string } | undefined)?.title ?? null)
            : null,
        pending,
        // Health flags so the Jobs board can show a routine has stalled inline.
        overdue: health.overdue,
        minutes_overdue: health.minutes_overdue,
        expected_last_fire: health.expected_last_fire,
        last_skip_reason: health.last_skip_reason,
        // obj 64 Part B — script routines + auto-pause.
        kind: r.kind === 'script' ? 'script' : r.kind === 'flow' ? 'flow' : 'ai',
        // obj 900640 (B4) — a kind='flow' routine carries a published workflow's cron.
        flow_id: r.flow_id ?? null,
        script_command: r.script_command ?? null,
        alert_marker: r.alert_marker ?? null,
        last_run_status: r.last_run_status ?? null,
        last_exit_code: r.last_exit_code ?? null,
        last_output_tail: r.last_output_tail ?? null,
        last_error: r.last_error ?? null,
        consecutive_failures: r.consecutive_failures ?? 0,
        auto_pause_threshold: autoPauseThreshold(r),
        auto_paused_at: r.auto_paused_at ?? null,
        auto_pause_reason: r.auto_pause_reason ?? null,
      }
    })
    const summary = routinesHealth()
    res.json({
      routines_enabled: routinesGloballyEnabled(),
      // obj 902559: the clock routine crons are read in (the process zone), so the
      // New scheduled task dialog converts the viewer's local time to it.
      routine_clock_tz: routineClockTz(),
      health: {
        ok: summary.ok,
        last_tick: summary.last_tick,
        tick_stale: summary.tick_stale,
        overdue_count: summary.overdue_count,
      },
      routines,
    })
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to list routines' })
  }
})

// Fire a routine immediately (operator action). Mirrors the internal run-now:
// 201 on success, 409 if a per-routine guard blocked it, 500 on error.
router.post('/routines/:id/run-now', async (req: AuthRequest, res) => {
  const id = Number(req.params.id)
  const routine = getDb()
    .prepare('SELECT * FROM routines WHERE id = ?')
    .get(id) as RoutineRow | undefined
  if (!routine) {
    res.status(404).json({ error: 'Routine not found' })
    return
  }
  try {
    // Script routines run in the background (a script may take minutes).
    const result = await fireRoutine(routine, 'run-now', { background: true })
    res.status(result.ok ? 201 : 409).json(result)
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : 'run-now failed' })
  }
})

// ── Per-run execution history (obj 900676) — Jobs → Executions ──────────────
// Every run of a routine, newest first (routine_runs + older routine cards / flow
// runs), and one run with its log. The step log of a workflow run stays on
// GET /api/flows/:id/runs/:runId; the session transcript of an AI run on the card.

function loadRoutine(req: AuthRequest, res: Response): RoutineRow | null {
  const raw = String(req.params.id ?? '')
  if (!/^\d{1,12}$/.test(raw)) {
    res.status(400).json({ error: 'routine id must be an integer' })
    return null
  }
  const routine = getDb().prepare('SELECT * FROM routines WHERE id = ?').get(Number(raw)) as RoutineRow | undefined
  if (!routine) {
    res.status(404).json({ error: 'Routine not found' })
    return null
  }
  return routine
}

router.get('/routines/:id/executions', (req: AuthRequest, res) => {
  const routine = loadRoutine(req, res)
  if (!routine) return
  const limit = Number(req.query.limit) || 100
  const body: JobExecutionsResponse = {
    routine: routineInfo(routine, describeCron(routine.cron_expr)),
    executions: listRoutineExecutions(getDb(), routine, limit),
  }
  res.json(body)
})

router.get('/routines/:id/executions/:key', (req: AuthRequest, res) => {
  const routine = loadRoutine(req, res)
  if (!routine) return
  const detail = getRoutineExecution(getDb(), routine, String(req.params.key ?? ''), describeCron(routine.cron_expr))
  if (!detail) {
    res.status(404).json({ error: 'Execution not found for this routine' })
    return
  }
  res.json(detail)
})

// obj 64 Part B — one-click resume of an auto-paused routine (Jobs board
// "Resume" button). Re-enables, clears the failure streak + auto-pause fields,
// writes an activity row. Mirrors POST /api/internal/routines/:id/resume.
router.post('/routines/:id/resume', (req: AuthRequest, res) => {
  const id = Number(req.params.id)
  if (!Number.isInteger(id) || !resumeRoutine(id, req.user?.username ? `admin:${req.user.username}` : 'admin')) {
    res.status(404).json({ error: 'Routine not found' })
    return
  }
  res.json({ ok: true, routine: getDb().prepare('SELECT * FROM routines WHERE id = ?').get(id) })
})

// obj 902604 (client issue #6) — Pause / Turn on from the Workflows page. Before
// this a routine could only be Run now or Resumed in the app; turning one off took
// the internal API. Pause = enabled 0 (not an auto-pause), its open "stopped
// firing" alert cleared, activity row `routine_paused`. Enable = the same path as
// Resume (clears any auto-pause streak), activity row `routine_resumed`.
function actorOf(req: AuthRequest): string {
  return req.user?.username ? `admin:${req.user.username}` : 'admin'
}

router.post('/routines/:id/pause', (req: AuthRequest, res) => {
  const routine = loadRoutine(req, res)
  if (!routine) return
  pauseRoutine(routine.id, actorOf(req))
  res.json({ ok: true, routine: getDb().prepare('SELECT * FROM routines WHERE id = ?').get(routine.id) })
})

router.post('/routines/:id/enable', (req: AuthRequest, res) => {
  const routine = loadRoutine(req, res)
  if (!routine) return
  resumeRoutine(routine.id, actorOf(req))
  res.json({ ok: true, routine: getDb().prepare('SELECT * FROM routines WHERE id = ?').get(routine.id) })
})

// ── Strategy nodes + Strategy-owned Jobs authoring (obj 2384) ────────────────
// A Strategy is a delegate_mode objective (the top orchestrator tier). These two
// routes let Operator (a) pick an existing strategy and (b) author a recurring
// research Job under a strategy from the UI — translating a friendly cadence into
// a cron and a prompt into the routine's objective_template, so nobody hand-writes
// cron/JSON. The routine is linked via routines.strategy_objective_id, so its runs
// spawn as children of the strategy and feed their summaries back into its context.

/** GET /api/admin/strategies — delegator objectives available to own a Job. */
router.get('/strategies', (_req: AuthRequest, res) => {
  try {
    const rows = getDb()
      .prepare(
        `SELECT id, title, workspace, status, depth
           FROM objectives
          WHERE delegate_mode = 1 AND status != 'done'
          ORDER BY id DESC`
      )
      .all() as { id: number; title: string; workspace: string; status: string; depth: number | null }[]
    res.json({ strategies: rows })
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to list strategies' })
  }
})

/**
 * Translate a friendly cadence selection into a 5-field cron expression.
 * Off-peak default minute (7) avoids stampeding the top-of-hour. day-of-week
 * uses 0-6 (Sun-Sat). Returns null on an unrecognized cadence.
 */
function cadenceToCron(cadence: string, hour: number, minute: number, dow: number, dom: number, daysOfWeek?: unknown): string | null {
  const h = Number.isInteger(hour) && hour >= 0 && hour <= 23 ? hour : 9
  const m = Number.isInteger(minute) && minute >= 0 && minute <= 59 ? minute : 7
  // obj 902559: the dialog converts the viewer's local time to the routine clock;
  // "weekdays" at a local evening hour can land on Tue-Sat there, so it may send
  // the five shifted days explicitly.
  const days = Array.isArray(daysOfWeek) && daysOfWeek.length === 5 && daysOfWeek.every(d => Number.isInteger(d) && d >= 0 && d <= 6)
    ? [...new Set(daysOfWeek as number[])].sort((a, b) => a - b)
    : null
  switch (cadence) {
    case 'daily':    return `${m} ${h} * * *`
    case 'weekdays': return `${m} ${h} * * ${days && days.length === 5 ? days.join(',') : '1-5'}`
    case 'weekly':   return `${m} ${h} * * ${Number.isInteger(dow) && dow >= 0 && dow <= 6 ? dow : 1}`
    case 'monthly':  return `${m} ${h} ${Number.isInteger(dom) && dom >= 1 && dom <= 28 ? dom : 1} * *`
    case 'hourly':   return `${m} * * * *`
    default:         return null
  }
}

/**
 * POST /api/admin/strategy-jobs — author a recurring scheduled task ("New scheduled task").
 * Body: {
 *   strategy_objective_id?: number,   // optional, old callers: attach to an existing strategy card
 *   strategy_title?: string,          // accepted and IGNORED since obj 902559 (no strategy card is created)
 *   strategy_description?: string,
 *   workspace: string,
 *   job_title: string,                // the recurring run's objective title
 *   job_prompt: string,               // becomes the run's description/completion_goal
 *   agent_context?: string,
 *   cadence: 'daily'|'weekdays'|'weekly'|'monthly'|'hourly',
 *   hour?, minute?, day_of_week?, day_of_month?: number,
 *   enabled?: boolean,
 * }
 * `hour` / `minute` / `day_of_week` / `day_of_month` are UTC (the routine clock);
 * the dialog converts the viewer's local time before it sends them.
 * Creates the routine. Returns { strategy (null unless an existing one was named), routine }.
 */
router.post('/strategy-jobs', (req: AuthRequest, res) => {
  const b = req.body as {
    strategy_objective_id?: number
    strategy_title?: string
    strategy_description?: string
    workspace?: string
    job_title?: string
    job_prompt?: string
    agent_context?: string
    cadence?: string
    hour?: number
    minute?: number
    day_of_week?: number
    day_of_month?: number
    days_of_week?: number[]
    enabled?: boolean
  }

  const workspace = (b.workspace || '').trim()
  if (!workspace) { res.status(400).json({ error: 'workspace required' }); return }
  if (!b.job_title?.trim()) { res.status(400).json({ error: 'job_title required' }); return }
  if (!b.job_prompt?.trim()) { res.status(400).json({ error: 'job_prompt required' }); return }

  const cron = cadenceToCron(
    (b.cadence || '').trim(),
    b.hour ?? 9, b.minute ?? 7, b.day_of_week ?? 1, b.day_of_month ?? 1, b.days_of_week,
  )
  if (!cron) { res.status(400).json({ error: 'cadence must be one of: daily, weekdays, weekly, monthly, hourly' }); return }
  const cronErr = validateCronExpr(cron)
  if (cronErr) { res.status(400).json({ error: `derived cron invalid: ${cronErr}` }); return }

  const db = getDb()
  const agentContext = (b.agent_context || 'cto').trim()

  try {
    const tx = db.transaction(() => {
      // obj 902559: strategies are obsolete for scheduling. A strategy is never
      // created here any more and never required. An old caller that still names
      // an EXISTING strategy card keeps the link (and its promotion to a
      // delegator, as before); `strategy_title` is accepted and ignored.
      let strategyId: number | null = null
      if (b.strategy_objective_id != null) {
        const existing = db
          .prepare('SELECT id, delegate_mode FROM objectives WHERE id = ?')
          .get(b.strategy_objective_id) as { id: number; delegate_mode: number } | undefined
        if (!existing) throw new Error(`strategy_objective_id ${b.strategy_objective_id} not found`)
        if (!existing.delegate_mode) {
          // Promote the target to a delegator so it can own/steer Jobs.
          db.prepare("UPDATE objectives SET delegate_mode = 1, updated_at = datetime('now') WHERE id = ?").run(existing.id)
        }
        strategyId = existing.id
      }

      // Build the routine's objective_template (no hand-written JSON for the user).
      const template = {
        title: b.job_title!.trim(),
        description: b.job_prompt!.trim(),
        completion_goal: b.job_prompt!.trim(),
        agent_context: agentContext,
        workspace,
        category: 'research',
        type: 'task',
      }
      // Routine name must be unique; namespaced under the strategy when one was named.
      const slug = jobTitleSlug(b.job_title!) || 'job'
      const baseName = strategyId != null ? `strategy-${strategyId}-${slug}` : `task-${slug}`
      let name = baseName
      let suffix = 1
      while (db.prepare('SELECT 1 FROM routines WHERE name = ?').get(name)) {
        name = `${baseName}-${++suffix}`
      }

      const rr = db.prepare(
        `INSERT INTO routines (name, cron_expr, objective_template, enabled, max_queue_depth, strategy_objective_id)
         VALUES (?, ?, ?, ?, 1, ?)`
      ).run(name, cron, JSON.stringify(template), b.enabled ? 1 : 0, strategyId)
      const routineId = rr.lastInsertRowid as number

      const strategy = strategyId != null
        ? db.prepare('SELECT id, title, workspace, delegate_mode, depth, status FROM objectives WHERE id = ?').get(strategyId)
        : null
      const routine = db.prepare('SELECT * FROM routines WHERE id = ?').get(routineId)
      return { strategy, routine }
    })
    const result = tx()
    res.status(201).json(result)
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'failed to author strategy job'
    res.status(msg.includes('UNIQUE') ? 409 : 400).json({ error: msg })
  }
})


export default router
