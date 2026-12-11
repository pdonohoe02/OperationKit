/**
 * The ONE static list of in-process schedulers (obj 902559): every loop the
 * Node server runs on a timer, in words, with the switch that gates it.
 *
 * The Workflows page lists these as `background-service` automations. The
 * switch is READ here (settings row / env var, at request time) and never
 * written: nothing on that page can turn a service on or off.
 *
 * Adding a timer to the server? Add a line here. `background-services.test.ts`
 * checks ids are unique and every gate reads a setting/env this file names.
 */
export interface ServiceGateInput {
  /** Value of `setting` in the settings table (null = no row). */
  setting: string | null
  /** Value of `env` in the process environment. */
  env: string | undefined
}

export interface BackgroundService {
  id: string
  name: string
  /** One plain sentence: what it does. */
  purpose: string
  /** How often it wakes, in words. */
  every: string
  /** Interval in ms (the wake cadence; daily jobs list their check interval). */
  interval_ms: number
  /** Settings key that switches it (read only). */
  setting?: string
  /** Env var that switches it (read only). */
  env?: string
  /** On/off from the switch; absent = always on. */
  on?: (g: ServiceGateInput) => boolean
  /** The switch in words, for the map and the "why is it off" line. */
  gate_text: string
  /** Starts only on the real host (never on a scratch copy). */
  host_only: boolean
}

const S = 1000
const M = 60 * S
const H = 60 * M
const lc = (v: string | null | undefined) => (v ?? '').trim().toLowerCase()
const FALSY = ['0', 'false', 'off', 'no']
const TRUTHY = ['1', 'true', 'on', 'yes']
/** On unless the setting is exactly '0'. */
const notZero = (g: ServiceGateInput) => lc(g.setting) !== '0'
/** On only when the setting is '1' (no row = off). */
const isOne = (g: ServiceGateInput) => lc(g.setting) === '1'
/** On unless the env var says off. */
const envNotOff = (g: ServiceGateInput) => !FALSY.includes(lc(g.env))
/** Env var wins when set to a clear value, else the setting must be '1'. */
const envOrSettingOne = (g: ServiceGateInput) => (TRUTHY.includes(lc(g.env)) ? true : FALSY.includes(lc(g.env)) ? false : lc(g.setting) === '1')
const envOrSettingTruthy = (g: ServiceGateInput) => TRUTHY.includes(lc(g.env)) || TRUTHY.includes(lc(g.setting))

export const BACKGROUND_SERVICES: readonly BackgroundService[] = [
  { id: 'state-poller', name: 'State poller', every: 'every 3 s', interval_ms: 3 * S, purpose: 'Watches running card sessions and moves a card on when its session finishes or dies.', gate_text: 'always on', host_only: true },
  { id: 'routine-scheduler', name: 'Scheduled task runner', every: 'every 60 s', interval_ms: 60 * S, purpose: 'Starts each scheduled task when its time comes.', setting: 'routines_enabled', on: g => g.setting == null || g.setting.trim() === '1', gate_text: "on while routines_enabled is '1' (no row = on)", host_only: true },
  { id: 'flow-engine', name: 'Workflow engine', every: 'every 2 s', interval_ms: 2 * S, purpose: 'Runs the next steps of queued workflow runs.', setting: 'flows_enabled', on: isOne, gate_text: "on while flows_enabled is '1'", host_only: true },
  { id: 'flow-okit-tools-rescan', name: 'Workflow tool rescan', every: 'every 5 min', interval_ms: 5 * M, purpose: 'Re-reads the tools folder so a new workflow tool shows up without a restart.', gate_text: 'always on (with the workflow engine)', host_only: true },
  { id: 'high-agency-cron-refresh', name: 'Bot wake-time refresh', every: 'every 10 min', interval_ms: 10 * M, purpose: 'Keeps each High Agency bot wake on the install time zone when the clocks change.', gate_text: 'always on', host_only: true },
  { id: 'high-agency-supervisor', name: 'High Agency supervisor', every: 'daily (checks every 5 min)', interval_ms: 5 * M, purpose: "Once a day, flags bots' cards that are orphaned, duplicated, stalled or over budget.", setting: 'high_agency_supervisor_enabled', env: 'CC_HIGH_AGENCY_SUPERVISOR_ENABLED', on: g => (g.setting != null ? !FALSY.includes(lc(g.setting)) : !FALSY.includes(lc(g.env))), gate_text: "on unless high_agency_supervisor_enabled is '0'", host_only: true },
  { id: 'card-wakes-drain', name: 'Card wakes', every: 'every 15 s', interval_ms: 15 * S, purpose: 'Wakes the owning chat bot when one of its cards needs it.', setting: 'bot_card_wakes_enabled', on: notZero, gate_text: "on unless bot_card_wakes_enabled is '0'", host_only: true },
  { id: 'bot-wake-drain', name: 'Bot-to-bot messages', every: 'every 15 s', interval_ms: 15 * S, purpose: 'Delivers a message one bot sent another and wakes the recipient to answer.', setting: 'bot_messaging_enabled', on: notZero, gate_text: "on unless bot_messaging_enabled is '0'", host_only: true },
  { id: 'followup-wake-drain', name: 'Bot follow-ups', every: 'every 15 s', interval_ms: 15 * S, purpose: 'Fires the "check back in N minutes" reminders bots set for themselves.', setting: 'bot_followups_enabled', on: notZero, gate_text: "on unless bot_followups_enabled is '0'", host_only: true },
  { id: 'agent-webhooks-tick', name: 'Agent webhooks', every: 'every 5 s', interval_ms: 5 * S, purpose: 'Sends signed card events to the webhook URLs of agent keys, with retries.', gate_text: 'always on (each webhook has its own switch)', host_only: true },
  { id: 'standing-merge-sweep', name: 'Standing merge', every: 'every 60 s', interval_ms: 60 * S, purpose: "Merges a bot's passed PR when an owner's grant allows merging without asking.", gate_text: 'always on (does nothing without such a grant)', host_only: true },
  { id: 'dev-ops-tick', name: 'Merge queue and deploy reports', every: 'every 30 s', interval_ms: 30 * S, purpose: 'Merges queued PRs once CI is green and settles finished deploys.', gate_text: 'always on', host_only: true },
  { id: 'chat-deploy-report', name: 'Chat deploy reporter', every: 'every 10 s', interval_ms: 10 * S, purpose: 'Posts the outcome of a deploy started from chat back into that chat.', gate_text: 'always on', host_only: true },
  { id: 'loops-sweep', name: 'Loop sweep', every: 'every 5 min', interval_ms: 5 * M, purpose: 'Copies card moves onto loops, marks stuck loops and nudges their owners.', setting: 'loops_enabled', on: isOne, gate_text: "on while loops_enabled is '1'", host_only: true },
  { id: 'kitchen-loop', name: 'Kitchen loop (shadow)', every: 'every 60 s', interval_ms: 60 * S, purpose: 'Dry-run self-improvement loop; posts nothing to the board.', setting: 'kitchen_loop_enabled', env: 'CC_KITCHEN_LOOP_ENABLED', on: envOrSettingTruthy, gate_text: "on when kitchen_loop_enabled is '1' (read at boot)", host_only: true },
  { id: 'canary-harness', name: 'Canary harness', every: 'every 6 h', interval_ms: 6 * H, purpose: 'Test run of the review gate.', setting: 'canary_harness_enabled', env: 'CC_CANARY_HARNESS_ENABLED', on: envOrSettingTruthy, gate_text: "on when canary_harness_enabled is '1'", host_only: true },
  { id: 'dream-cycle', name: 'Dream cycle', every: 'hourly, full run daily 03:00 UTC', interval_ms: 60 * S, purpose: 'Nightly tidy-up of board state and an hourly refresh of blockers.', env: 'DREAM_CYCLE_ENABLED', on: envNotOff, gate_text: 'on unless DREAM_CYCLE_ENABLED=false', host_only: true },
  { id: 'drift-guard', name: 'Live-checkout drift guard', every: 'every 60 s', interval_ms: 60 * S, purpose: 'Alerts when the running code differs from origin/main.', env: 'DRIFT_GUARD', on: envNotOff, gate_text: 'on unless DRIFT_GUARD=off', host_only: true },
  { id: 'objectives-guard', name: 'Card drop guard', every: 'every 60 s', interval_ms: 60 * S, purpose: 'Alerts if many cards suddenly disappear.', gate_text: 'always on', host_only: true },
  { id: 'objectives-snapshots', name: 'Card snapshots', every: 'every 15 min', interval_ms: 15 * M, purpose: 'Saves a backup copy of every card.', gate_text: 'always on', host_only: true },
  { id: 'pr-health-watchdog', name: 'PR health watchdog', every: 'every 10 min', interval_ms: 10 * M, purpose: 'Checks that every failing PR is being fixed or has been flagged.', setting: 'pr_health_watchdog_enabled', on: isOne, gate_text: "on while pr_health_watchdog_enabled is '1'", host_only: true },
  { id: 'ci-feedback-bridge', name: 'CI feedback bridge', every: 'every 5 min', interval_ms: 5 * M, purpose: 'Posts failing-test summaries back to the card that opened the PR.', setting: 'ci_feedback_bridge_enabled', env: 'CI_FEEDBACK_BRIDGE_ENABLED', on: envOrSettingOne, gate_text: "on when ci_feedback_bridge_enabled is '1'", host_only: true },
  { id: 'dev-feedback-bridge', name: 'Dev feedback bridge', every: 'every 2 min', interval_ms: 2 * M, purpose: 'Turns platform feedback items into board cards and syncs their status back.', env: 'DEV_FEEDBACK_BRIDGE_ENABLED', on: envNotOff, gate_text: 'on unless DEV_FEEDBACK_BRIDGE_ENABLED=false', host_only: true },
  { id: 'posthog-hot-owner-sync', name: 'PostHog hot-owner sync', every: 'every 30 min on weekdays', interval_ms: 60 * S, purpose: 'Syncs hot-owner data from PostHog during working hours.', setting: 'posthog_hot_owner_sync_enabled', env: 'POSTHOG_PERSONAL_API_KEY', on: g => (g.setting == null || g.setting.trim() === '1') && !!g.env, gate_text: 'on with a PostHog key and posthog_hot_owner_sync_enabled not off', host_only: true },
  { id: 'preview-health-watchdog', name: 'PR preview health', every: 'every 10 min', interval_ms: 10 * M, purpose: 'Checks the newest PR preview site and alerts when it is down.', env: 'CC_PREVIEW_HEALTH_WATCHDOG', on: envNotOff, gate_text: 'on unless CC_PREVIEW_HEALTH_WATCHDOG=false', host_only: true },
  { id: 'n8n-watchdog', name: 'n8n watchdog', every: 'every 30 s', interval_ms: 30 * S, purpose: 'Restarts n8n if it dies (only when an n8n container exists).', env: 'N8N_WATCHDOG', on: envNotOff, gate_text: 'on when an n8n container exists, unless N8N_WATCHDOG=off', host_only: true },
  { id: 'disk-watchdog', name: 'Disk watchdog', every: 'every 5 min', interval_ms: 5 * M, purpose: 'Alerts at 85% disk use and cleans up at 90%.', env: 'CC_DISK_WATCHDOG', on: envNotOff, gate_text: 'on unless CC_DISK_WATCHDOG=false', host_only: true },
  { id: 'worktree-reaper', name: 'Worktree reaper', every: 'every 30 min', interval_ms: 30 * M, purpose: 'Removes the work folders of finished cards once they are clean and pushed.', env: 'CC_WORKTREE_REAPER', on: envNotOff, gate_text: 'on unless CC_WORKTREE_REAPER=false', host_only: true },
  { id: 'account-router-drain', name: 'Account queue drain', every: 'every 30 s', interval_ms: 30 * S, purpose: 'Starts queued cards once a rate-limited account is free again.', gate_text: 'always on', host_only: true },
  { id: 'account-health-check', name: 'Account health check', every: 'every 30 min', interval_ms: 30 * M, purpose: 'Tests each Claude sign-in and parks a broken one.', env: 'CC_SLOT_HEALTH_INTERVAL_MIN', on: g => !(g.env != null && g.env.trim() !== '' && Number(g.env) <= 0), gate_text: 'on unless CC_SLOT_HEALTH_INTERVAL_MIN is 0', host_only: true },
  { id: 'model-refresh', name: 'Model list refresh', every: 'hourly check, refresh daily', interval_ms: H, purpose: "Fetches each provider's current list of models.", setting: 'model_refresh_auto', on: notZero, gate_text: "on unless model_refresh_auto is '0'", host_only: true },
  { id: 'mcp-token-refresher', name: 'Connector token refresh', every: 'every 5 min', interval_ms: 5 * M, purpose: 'Renews connector sign-in tokens before they expire.', gate_text: 'always on', host_only: true },
  { id: 'kb-semantic-reconcile', name: 'Knowledge search index', every: 'every 15 min', interval_ms: 15 * M, purpose: 'Keeps the knowledge-base search index in step with the files.', setting: 'kb_embed_provider', on: g => lc(g.setting) !== 'off', gate_text: "on unless kb_embed_provider is 'off'", host_only: true },
  { id: 'vault-index-pages', name: 'Workspace index pages', every: 'every 15 min', interval_ms: 15 * M, purpose: "Rebuilds each workspace's index and active pages in the knowledge base.", setting: 'kb_index_pages_enabled', on: notZero, gate_text: "on unless kb_index_pages_enabled is '0'", host_only: true },
  { id: 'kb-wiki-scheduler', name: 'Knowledge cleanup pass', every: 'nightly (checks every 10 min)', interval_ms: 10 * M, purpose: 'Runs the knowledge-base cleanup pass, then the curator when it is on.', setting: 'kb_lint_schedule', on: g => lc(g.setting) !== 'off', gate_text: "on unless kb_lint_schedule is 'off' (needs the knowledge import starter pack)", host_only: true },
  { id: 'memory-log-ingest', name: 'Event-log ingest', every: 'every 15 s', interval_ms: 15 * S, purpose: 'Copies board, chat and run events into the memory log.', setting: 'memory_log_enabled', env: 'CC_MEMORY_LOG_ENABLED', on: envOrSettingOne, gate_text: "on when memory_log_enabled is '1'", host_only: true },
  { id: 'memory-log-consolidate', name: 'Nightly memory pass', every: 'daily (checks every 10 min)', interval_ms: 10 * M, purpose: 'Updates bot journals from the event log once a night.', setting: 'memory_consolidate_enabled', env: 'CC_MEMORY_CONSOLIDATE_ENABLED', on: envOrSettingOne, gate_text: "on when memory_consolidate_enabled is '1'", host_only: true },
  { id: 'memory-log-retention', name: 'Memory retention purge', every: 'daily (checks every 15 min)', interval_ms: 15 * M, purpose: 'Deletes memory-log rows older than the retention limits, when limits are set.', gate_text: 'runs daily; deletes nothing unless a memory_retention_days limit is set', host_only: true },
  { id: 'host-boot-daemons', name: 'Host helper daemons', every: 'every 5 min', interval_ms: 5 * M, purpose: "Keeps the operator's host helper daemons running.", env: 'HOST_BOOT_DAEMONS_ENABLED', on: envNotOff, gate_text: 'on unless HOST_BOOT_DAEMONS_ENABLED=false', host_only: true },
  { id: 'session-intel-backlog', name: 'Session summary backlog', every: 'every 15 min', interval_ms: 15 * M, purpose: 'Re-summarises finished sessions that are still missing a summary.', gate_text: 'always on (skipped while the summariser is unreachable)', host_only: true },
  { id: 'cost-ledger-backfill', name: 'Cost ledger sweep', every: 'every 15 min', interval_ms: 15 * M, purpose: 'Rebuilds daily cost and token totals from session transcripts.', gate_text: 'always on', host_only: true },
  { id: 'cpu-sampler', name: 'CPU sampler', every: 'every 2 s while the System page is open', interval_ms: 2 * S, purpose: 'Samples CPU use for the admin System page; stops after 5 idle minutes.', gate_text: 'starts on demand', host_only: false },
]
