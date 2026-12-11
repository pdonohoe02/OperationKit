// ── What a chat agent can DO (obj 719987) ──
//
// Facade + typed tool dispatch for chat agents. Every tool runs inside this
// Node process with three hard limits that the model cannot talk its way around:
//   1. Knowledge: paths must fall inside one of the agent's knowledge_folders
//      and granted workspaces (`kb-tools.ts`).
//   2. Email / calendar: draft-only (`chat-connector-tools.ts`). Delivery
//      happens only on the person's own click in `routes/agent-chat.ts`.
//   3. Board: reads use `visibilityClause` (`board-read-tools.ts`); card
//      creation goes through the guarded bot-job path (`objective-create-tool.ts`).
import { getDb } from '../../db/index.js'
import { withResolvedKnowledgeFolders } from './knowledge-folders.js'
import { FULL_ACCESS_FNS, fullAccessToolSpecs, runFullAccessTool, withFullAccess } from './full-access-tools.js'
import { CARD_WAKE_FNS, runCardWakeTool } from './card-wake-tools.js'
import { beginSelfAction, endSelfAction, SELF_ACTION_TOOLS } from './card-wake-routing.js'
import { CARD_SANDBOX_FNS, cardSandboxToolSpecs, runCardSandboxTool } from './card-sandbox-tools.js'
import { GRANT_MERGE_FNS, grantMergeToolSpecs, runGrantMergeTool } from './grant-merge-tool.js'
import { CHAT_DEPLOY_FNS, chatDeployToolSpecs, runChatDeployTool } from './chat-deploy-tool.js'
import { unstickWakeToolRefusal } from '../../lib/unstick-wake.js'
import { DEV_OPS_ALL_FNS, devOpsToolSpecs, devOpsWakeToolAllowed, runDevOpsTool } from './dev-ops-tools.js'
import { voiceToolRefusal } from '../../lib/voice-input.js'
import { FOLLOWUP_FNS, followupToolSpecs, runFollowupTool } from './followups.js'
import { LOOP_FNS, loopToolSpecs, runLoopTool } from './loop-tools.js'
import { writeDevOpsAudit } from '../dev-ops/audit.js'
import { CARD_BROWSER_FNS, cardBrowserToolSpecs, runCardBrowserTool } from './card-browser-tools.js'
import { SETUP_FNS, runSetupTool, setupToolSpecs } from './setup-tools.js'
import { REQUEST_SECRET_FNS, requestSecretToolSpecs, runRequestSecretTool } from './chat-secret-requests.js'
import {
  ToolUseError,
  effectiveTools,
  type ToolContext,
  type ToolOutcome,
  type ToolSpec,
} from './tool-types.js'
import { owningTool, SPECS, toolSpecsFor } from './tool-specs.js'
import { botHasSecretsAccessInWorkspace, workspaceHasBrokerableSecrets } from './bot-secret-access.js'
import {
  kbWorkspacesForChat,
  runAppRoutesTool,
  runBoardBriefingTool,
  runGetObjectiveTool,
  runListObjectivesTool,
} from './board-read-tools.js'
import {
  runAttachImageTool,
  runFileAnswerChecked,
  runFileAnswerSync,
  runFlagKnowledgeTool,
  runListFoldersTool,
  runReadFileTool,
  runSearchToolAsync,
  runSearchToolSync,
  runWriteDocTool,
} from './kb-tools.js'
import {
  runCreateObjectiveTool,
  runProposeOutcomeTool,
  runRaiseDecisionTool,
  runReviseProposedOutcomeTool,
} from './objective-create-tool.js'
import {
  BOT_MESSAGE_FNS,
  MAIL_CALENDAR_FNS,
  SECRET_FNS,
  WEB_FNS,
  runBotMessageTool,
  runMailCalendarTool,
  runSecretTool,
  runWebTool,
} from './chat-connector-tools.js'

// Re-export facade so callers importing `./tools.js` stay unchanged.
export {
  MAX_READ_CHARS,
  ToolUseError,
  agentHasTool,
  effectiveTools,
  type ToolContext,
  type ToolOutcome,
  type ToolSpec,
} from './tool-types.js'
export { toolSpecsFor } from './tool-specs.js'
export {
  boardBriefing,
  botWorkspacesForPerson,
  chatCardModel,
  chatOwnerBotName,
  getBoardCard,
  kbWorkspacesForChat,
  listBoardCards,
  visibleCardStatuses,
  type BoardCard,
  type BoardList,
  type CardContextExtras,
  type ChatCardStatus,
} from './board-read-tools.js'
export { kbWorkspaceGuard, missingPathError, resolveKnowledgePath } from './kb-tools.js'
export {
  botJobIdempotencyKey,
  chatCardAgent,
  createCard,
  type CreateCardOutcome,
} from './objective-create-tool.js'

/**
 * The function specs for one TURN (obj 900972): what the bot's file lists, plus
 * what Full access adds while it counts for this bot, this person and this
 * workspace. Full access NEVER adds the secrets tools.
 */
export function toolSpecsForContext(ctx: ToolContext): ToolSpec[] {
  const elevated = withFullAccess(ctx)
  const out = toolSpecsFor(elevated.agent)
  // obj 902736: every bot defaults to full secret access in its workspace unless
  // explicitly restricted (or blocked by Full access). Offer secrets_list /
  // secret_http when the workspace actually has brokerable workspace secrets.
  if (
    !out.some(s => s.function.name === 'secret_http') &&
    botHasSecretsAccessInWorkspace(ctx.agent, ctx.workspace, ctx.now?.()) &&
    workspaceHasBrokerableSecrets(ctx.workspace)
  ) {
    out.push(...SPECS.secrets)
  }
  out.push(
    ...fullAccessToolSpecs(ctx),
    ...cardSandboxToolSpecs(ctx),
    ...cardBrowserToolSpecs(ctx),
    ...grantMergeToolSpecs(ctx),
    ...chatDeployToolSpecs(ctx),
    ...followupToolSpecs(ctx),
    ...devOpsToolSpecs(ctx),
    ...loopToolSpecs(ctx),
    ...setupToolSpecs(ctx),
    // obj 902617: every bot may ask the person for a credential through a masked form.
    ...requestSecretToolSpecs(ctx),
  )
  return out
}

// ── typed dispatch tables ──

type AsyncFamilyHandler = (ctx: ToolContext, fnName: string, args: Record<string, unknown>) => Promise<ToolOutcome>
type SyncToolHandler = (ctx: ToolContext, args: Record<string, unknown>) => ToolOutcome

const ASYNC_FAMILY_DISPATCH: ReadonlyArray<{ fns: ReadonlySet<string>; run: AsyncFamilyHandler }> = [
  { fns: FULL_ACCESS_FNS, run: runFullAccessTool },
  { fns: CARD_SANDBOX_FNS, run: runCardSandboxTool },
  { fns: GRANT_MERGE_FNS, run: runGrantMergeTool },
  { fns: CHAT_DEPLOY_FNS, run: runChatDeployTool },
  { fns: FOLLOWUP_FNS, run: runFollowupTool },
  { fns: LOOP_FNS, run: runLoopTool },
  { fns: DEV_OPS_ALL_FNS, run: runDevOpsTool },
  { fns: CARD_BROWSER_FNS, run: runCardBrowserTool },
  { fns: BOT_MESSAGE_FNS, run: runBotMessageTool },
  { fns: SECRET_FNS, run: runSecretTool },
  { fns: MAIL_CALENDAR_FNS, run: runMailCalendarTool },
  { fns: WEB_FNS, run: runWebTool },
  { fns: SETUP_FNS, run: runSetupTool },
  { fns: REQUEST_SECRET_FNS, run: runRequestSecretTool },
]

let asyncDispatchByFn: Map<string, AsyncFamilyHandler> | null = null
function getAsyncDispatchByFn(): Map<string, AsyncFamilyHandler> {
  if (!asyncDispatchByFn) {
    asyncDispatchByFn = new Map<string, AsyncFamilyHandler>(
      ASYNC_FAMILY_DISPATCH.flatMap(({ fns, run }) => [...fns].map(name => [name, run] as const)),
    )
  }
  return asyncDispatchByFn
}

const SYNC_TOOL_DISPATCH: Readonly<Record<string, SyncToolHandler>> = {
  search: runSearchToolSync,
  list_folders: runListFoldersTool,
  read_file: runReadFileTool,
  write_doc: runWriteDocTool,
  file_answer: runFileAnswerSync,
  flag_knowledge: runFlagKnowledgeTool,
  attach_image: runAttachImageTool,
  create_objective: runCreateObjectiveTool,
  propose_outcome: runProposeOutcomeTool,
  revise_proposed_outcome: runReviseProposedOutcomeTool,
  raise_decision: runRaiseDecisionTool,
  get_objective: runGetObjectiveTool,
  list_objectives: runListObjectivesTool,
  app_routes: runAppRoutesTool,
  board_briefing: runBoardBriefingTool,
}

/**
 * obj 900948 / 900972: resolve the agent's knowledge folders for this KB's
 * layout and overlay active Full access grants. Idempotent.
 */
function withKbFolders(ctx: ToolContext): ToolContext {
  const agent = withResolvedKnowledgeFolders(ctx.agent, ctx.kbRoot, kbWorkspacesForChat(ctx.userId, ctx.agent.slug))
  return withFullAccess(agent === ctx.agent ? ctx : { ...ctx, agent })
}

/**
 * obj 901394: bracket a tool call that changes a card, so the objective_events it
 * writes are known to be the bot's own doing and never wake the bot for them.
 */
async function withSelfAction(ctx: ToolContext, fnName: string, args: Record<string, unknown>, run: () => Promise<ToolOutcome>): Promise<ToolOutcome> {
  if (!SELF_ACTION_TOOLS.has(fnName)) return run()
  const ids = (Array.isArray(args.card_ids) ? args.card_ids : [args.id ?? args.objective_id ?? args.card_id])
    .map(v => Number(v))
    .filter(n => Number.isInteger(n) && n > 0)
    .slice(0, 100)
  if (ids.length === 0) return run()
  const now = ctx.now?.() ?? new Date()
  const actions = ids.map(id => beginSelfAction(getDb(), { slug: ctx.agent.slug, objectiveId: id, tool: fnName }, now))
  try {
    return await run()
  } finally {
    for (const a of actions) endSelfAction(getDb(), a)
  }
}

async function runChatToolInner(ctxIn: ToolContext, fnName: string, args: Record<string, unknown>): Promise<ToolOutcome> {
  const ctx = withKbFolders(ctxIn)
  const asyncHandler = getAsyncDispatchByFn().get(fnName)
  if (asyncHandler) return asyncHandler(ctx, fnName, args)
  if (fnName === 'search') {
    const hybrid = await runSearchToolAsync(ctx, args)
    if (hybrid) return hybrid
  }
  if (fnName === 'file_answer') return runFileAnswerChecked(ctx, args)
  return runTool(ctx, fnName, args)
}

/** The engine's single entry point for a built-in tool call (obj 900671). */
export async function runChatTool(ctxIn: ToolContext, fnName: string, args: Record<string, unknown>): Promise<ToolOutcome> {
  const voiceRefused = ctxIn.voiceTurn ? voiceToolRefusal(fnName) : null
  if (voiceRefused) throw new ToolUseError(voiceRefused)
  // obj 902669: an unstick wake is the bot, never the person. It never merges, deploys or approves.
  const unstickRefused = ctxIn.cardWake?.unstick ? unstickWakeToolRefusal(fnName) : null
  if (unstickRefused) throw new ToolUseError(unstickRefused)
  if (ctxIn.cardWake) {
    if (devOpsWakeToolAllowed(ctxIn, fnName)) return withSelfAction(ctxIn, fnName, args, () => runDevOpsTool(withKbFolders(ctxIn), fnName, args))
    if (DEV_OPS_ALL_FNS.has(fnName)) {
      writeDevOpsAudit({ bot_slug: ctxIn.agent.slug, user_id: ctxIn.userId, username: ctxIn.username, action: fnName, outcome: 'refused', code: 'wake_turn', detail: 'asked for in a card wake' })
      return runCardWakeTool(ctxIn, fnName, args)
    }
    if (ctxIn.cardWake.toolScope !== 'chat' || CARD_WAKE_FNS.has(fnName)) return withSelfAction(ctxIn, fnName, args, () => runCardWakeTool(ctxIn, fnName, args))
  }
  return withSelfAction(ctxIn, fnName, args, () => runChatToolInner(ctxIn, fnName, args))
}

export function runTool(ctxIn: ToolContext, fnName: string, args: Record<string, unknown>): ToolOutcome {
  const ctx = withKbFolders(ctxIn)
  const tool = owningTool(fnName)
  if (!tool || !effectiveTools(ctx.agent).includes(tool)) throw new ToolUseError(`Tool "${fnName}" is not allowed for this agent.`)
  if (MAIL_CALENDAR_FNS.has(fnName)) throw new ToolUseError(`Tool "${fnName}" runs through runChatTool (it may call the connected mailbox).`)
  const handler = Object.prototype.hasOwnProperty.call(SYNC_TOOL_DISPATCH, fnName) ? SYNC_TOOL_DISPATCH[fnName] : undefined
  if (!handler) throw new ToolUseError(`Unknown tool "${fnName}".`)
  return handler(ctx, args)
}
