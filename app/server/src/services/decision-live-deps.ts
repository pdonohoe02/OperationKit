/**
 * The session-layer wiring of `applyDecision` (moved out of routes/decisions.ts
 * in obj 902654 so a service can apply a decision too: a choice that waited for
 * access is applied by `settleAccessWaits` once the access is there).
 */
import type { ApplyDeps } from './decision-apply.js'
import { consumeDelivery, deliverDecisionToBot, deliverDecisionToChat, deliverDecisionToLoop } from './decision-delivery.js'
import { enqueueLoopWake } from './agent-chat/loop-wakes.js'
import { notifyBotMessage } from './agent-chat/sidebar-live.js'
import { listAgents as listChatAgents } from './agent-chat/engine.js'
import { getSessionState } from './session-control.js'
import { resolveFollowUpSessionId } from './objective-sessions.js'
import { recordFollowUpInJsonl, sendFollowUp } from './session-manager.js'
import { enqueueFollowUp } from './followup-queue.js'
import { noteStartReason } from './session-start-reasons.js'
import { logObjectiveAudit } from './objective-audit.js'
import { mapObjective } from './objectives-helpers.js'
import { broadcast } from '../ws/index.js'

/** The real delivery path, wired to the session layer. */
export function liveDecisionApplyDeps(userId: number | null = null): ApplyDeps {
  return {
    // obj 902219: a choice on a loop-only decision goes to the loop's owner bot (no chat post).
    // obj 902221: and wakes it with the choice (docs/design/LOOPS.md §8.3, `bot_card_wakes.loop_id`);
    // the wake's answer goes on the loop's timeline, not in the chat.
    // obj 902656: answers to several questions on one loop go out together, in ONE wake.
    deliverToLoop: (db, d, loop, o) =>
      deliverDecisionToLoop(db, d, loop, { userId }, {
        botName: slug => listChatAgents().agents.find(a => a.slug === slug)?.name ?? null,
        queueWake: o?.wake === false ? undefined : (wdb, dec, l) => {
          const why = o?.together && o.together.length > 1
            ? `the person answered decisions ${o.together.map(id => `#${id}`).join(', ')} on this loop together: act on all of the answers`
            : `the person answered decision #${dec.id} on this loop: act on the answer`
          enqueueLoopWake(wdb, { loopId: l.id, kind: 'decision_answered', why, userId, sourceId: dec.id })
        },
      }),
    // obj 901151: a choice on a finished bot card goes to the bot, not a dead end.
    deliverToBot: (db, d, o) => deliverDecisionToBot(db, d, o, { userId }, { notify: notifyBotMessage }),
    consumeDelivery: (db, id, objectiveId) => consumeDelivery(db, id, objectiveId),
    // obj 901453: a deploy / merge answer goes to the bot's chat (the only place it can run).
    deliverToChat: (db, d, action) =>
      deliverDecisionToChat(db, d, action, { userId }, {
        notify: notifyBotMessage,
        botName: slug => listChatAgents().agents.find(a => a.slug === slug)?.name ?? null,
      }),
    getSessionState,
    resolveSessionId: (db, o) => resolveFollowUpSessionId(db, o),
    recordInJsonl: (sid, text, sender, queued) => recordFollowUpInJsonl(sid, text, undefined, sender, queued ? { queued: true } : undefined),
    enqueue: (db, id, sid, text, sender) => { enqueueFollowUp(db, id, sid, text, sender) },
    sendFollowUp: (sid, text, objective, sender) => { sendFollowUp(sid, text, objective, { skipJsonl: true, sender }) },
    audit: (db, o, actor) =>
      logObjectiveAudit(db, {
        objectiveId: o.id,
        eventType: 'status_change',
        fromStatus: o.status,
        toStatus: 'review',
        actor,
        pathway: 'decision-reopen-and-apply',
        sessionId: o.session_id ?? null,
        titleSnapshot: o.title ?? null,
        workspace: o.workspace ?? null,
      }),
    broadcast: o => broadcast({ type: 'objective_updated', payload: mapObjective(o) }),
    noteStart: (id, actor) => noteStartReason(id, 'follow_up', actor, 'decision'),
    defer: fn => setImmediate(fn),
  }
}

