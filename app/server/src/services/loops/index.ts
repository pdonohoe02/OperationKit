/**
 * Loops service (obj 902217, card 1 of docs/design/LOOPS.md). Read by the REST
 * routes and MCP tools (card 2, `routes/loops.ts`; who may see / write is
 * `access.ts`, feed rows `feed.ts`, the duplicate guard `dedupe.ts`). No chat
 * tool, wake, sweep or UI yet (cards 4-7), and `loops_enabled` stays '0'.
 * Every function takes the `db` explicitly.
 */
export {
  LoopError, loopsEnabled, loopsStuckAfterHours, loopsIdleNudgeHours, loopsWakePostToChat,
  getLoop, requireLoop, activeHelpers,
  type LoopActor, type LoopErrorCode,
} from './core.js'
export { appendLoopEvent, listLoopEvents, type AppendLoopEventInput } from './events.js'
export { createLoop, type CreateLoopInput, type CreateLoopResult } from './create.js'
export {
  linkCards, unlinkCard, linkInheritedLoop, loopIdOfCard, listLoopCardLinks, MAX_LINK_CARDS,
  type LinkCardsResult, type UnlinkCardResult, type LoopCardLink,
} from './cards.js'
export { addHelper, removeHelper, handoffLoop, type BotCheck, type HandoffOptions } from './bots.js'
export { postLoopUpdate, editLoop, type EditLoopInput } from './updates.js'
export {
  completeLoop, closeLoop, sendBackLoop, dropLoop, reopenLoop, mayPersonCloseLoop,
  openDecisionIdsForLoop, unfinishedCardsForLoop, UNFINISHED_CARD_STATUSES, fyiRefusals, assertPersonMayClose,
  type CompleteLoopInput, type PersonActionInput,
} from './lifecycle.js'
export {
  loopCloseCards, closeLoopWithCards, undoCloseLoop,
  type CloseCardFn, type CloseCardResult, type CloseLoopWithCardsInput, type CloseLoopWithCardsResult, type UndoCloseResult,
} from './close-cards.js'
