// ── Golden tests: the real wiring (obj 902573) ───────────────────────────────
// Which models are in use comes from the model registry and the bot list; the
// model call is the seat pool (runner.seatPoolModelCaller, the default). Tests
// build their own GoldenDeps with fakes instead of this.
import type { ServerMessage } from '@operationkit/shared'
import { getDefaultModelId, getPlannerModelId, getGruntModelId, getReviewerModelId } from '../model-registry.js'
import { listAgents } from '../agent-chat/engine.js'
import type { GoldenDeps } from './scheduler.js'

function broadcastLater(msg: ServerMessage): void {
  void import('../../ws/index.js').then(m => m.broadcast(msg)).catch(() => undefined)
}

export function hostGoldenDeps(): GoldenDeps {
  return {
    inUse: {
      defaultModel: getDefaultModelId,
      plannerModel: getPlannerModelId,
      gruntModel: getGruntModelId,
      reviewerModel: () => getReviewerModelId(),
      botModels: () => listAgents().agents
        .filter(a => typeof a.model === 'string' && a.model.trim())
        .map(a => [a.slug, String(a.model)] as [string, string]),
    },
    broadcast: broadcastLater,
  }
}
