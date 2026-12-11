/**
 * Secure credential entry in a bot chat (obj 902617). Mounted on the agent-chat
 * router, so every path is under /api/agent-chat and behind requireAuth.
 *
 *   GET    /secret-requests/:id          the form (names, labels, fields, status; never a value)
 *   POST   /secret-requests/:id/save     {values: {FIELD: value}, scope?, name?} → encrypted store
 *   POST   /secret-requests/:id/cancel
 *   DELETE /secret-requests/:id/secret   delete what the form saved
 *   POST   /agents/:slug/secret-requests {name, value, thread_id?, scope?}
 *          the composer's "this looks like a key, save it securely" button:
 *          saves it without the message ever being sent
 *
 * A form belongs to the ONE person whose chat it is in: anyone else gets a 404.
 * Saving and deleting need that person's signed-in BROWSER (httpOnly cookie):
 * never an agent key, a Bearer token or a card session token, so no bot can
 * fill a form for itself. The scope must be one Settings → Secrets would let
 * the person write. The response and every line posted to the chat name the
 * secret only; the request body is never logged.
 */
import { Router, type Response } from 'express'
import type { SecretRequestScope } from '@operationkit/shared'
import { isBrowserPerson, type AuthRequest } from '../middleware/auth.js'
import { canAccessScope } from './secrets.js'
import { addMessage, findAgent, workspaceFor } from '../services/agent-chat/engine.js'
import { resolveLane, ThreadRejected } from '../services/agent-chat/threads.js'
import {
  cancelChatSecretRequest,
  chatStoreScope,
  createChatSecretRequest,
  getChatSecretRequest,
  removeChatSecretRequest,
  saveChatSecretRequest,
  scopeFromLabel,
  savedLineFor,
  toChatSecretRequestView,
  type ChatSecretRequestRow,
} from '../services/agent-chat/chat-secret-requests.js'
import { parseRequestScope } from '../services/secret-requests.js'
import type { ChatLane } from '../services/agent-chat/threads.js'

const router: Router = Router()

function ownRow(req: AuthRequest, res: Response): ChatSecretRequestRow | null {
  if (req.authVia === 'agent_api_key') {
    res.status(403).json({ error: 'Secret forms are answered by a person in the web app' })
    return null
  }
  const id = Number(req.params.id)
  const row = Number.isInteger(id) && id > 0 ? getChatSecretRequest(id) : undefined
  if (!row || row.user_id !== req.user!.id) {
    res.status(404).json({ error: 'Not found' })
    return null
  }
  return row
}

function browserOnly(req: AuthRequest, res: Response): boolean {
  if (isBrowserPerson(req)) return true
  res.status(403).json({ error: 'Type the value in the web app, signed in. A key, token or bot cannot fill a secret form.' })
  return false
}

function laneOf(row: ChatSecretRequestRow): ChatLane {
  return row.thread_id === null ? { kind: 'main' } : { kind: 'thread', id: Number(row.thread_id) }
}

/** One line in the chat so the bot (and the person) see what happened. Names only. */
function postLine(row: ChatSecretRequestRow, content: string, kind: string): void {
  try {
    addMessage(row.user_id, row.agent_slug, { role: 'tool', content, provider: null, model: null, tool_name: 'request_secret', meta: { ok: true, kind, secret_request_id: row.id } }, [], laneOf(row))
  } catch (err) {
    console.warn('[chat-secret-requests] could not post the chat line:', err instanceof Error ? err.message : 'unknown')
  }
}

router.get('/secret-requests/:id', (req: AuthRequest, res) => {
  const row = ownRow(req, res)
  if (!row) return
  res.json({ request: toChatSecretRequestView(row) })
})

router.post('/secret-requests/:id/save', (req: AuthRequest, res) => {
  const row = ownRow(req, res)
  if (!row || !browserOnly(req, res)) return
  saveAndAnswer(req, res, row, req.body ?? {})
})

/** Shared by Save on a form and the composer's save-a-paste button. */
function saveAndAnswer(req: AuthRequest, res: Response, row: ChatSecretRequestRow, body: Record<string, unknown>): void {
  const scope: SecretRequestScope | null = body.scope === undefined ? 'workspace' : parseRequestScope(body.scope)
  if (!scope) {
    res.status(400).json({ error: 'scope must be one of: workspace, global, workspace_user' })
    return
  }
  if (!canAccessScope(req.user!, chatStoreScope(scope, row.workspace, req.user!.id))) {
    res.status(403).json({ error: `You cannot write ${scope === 'global' ? 'shared (every workspace)' : scope} secrets in ${row.workspace}` })
    return
  }
  const values = body.values && typeof body.values === 'object' && !Array.isArray(body.values) ? (body.values as Record<string, unknown>) : null
  if (!values) {
    res.status(400).json({ error: 'values is required' })
    return
  }
  const out = saveChatSecretRequest(row, { values, scope, actorUserId: req.user!.id, name: typeof body.name === 'string' ? body.name.trim() : undefined })
  if (!out.ok) {
    res.status(out.status).json({ error: out.error })
    return
  }
  postLine(out.row, savedLineFor(out.saved, out.scope), 'secret_saved')
  res.json({ request: toChatSecretRequestView(out.row), saved: out.saved, replaced: out.replaced, scope: out.scope })
}

router.post('/agents/:slug/secret-requests', (req: AuthRequest, res) => {
  if (req.authVia === 'agent_api_key') {
    res.status(403).json({ error: 'Secret forms are answered by a person in the web app' })
    return
  }
  if (!browserOnly(req, res)) return
  const agent = findAgent(String(req.params.slug))
  if (!agent) {
    res.status(404).json({ error: 'Not found' })
    return
  }
  let lane: ChatLane
  try {
    lane = resolveLane(req.user!.id, agent.slug, req.body?.thread_id)
  } catch (err) {
    res.status(err instanceof ThreadRejected ? err.status : 400).json({ error: err instanceof Error ? err.message : 'Bad thread' })
    return
  }
  const value = req.body?.value
  if (typeof value !== 'string' || !value.trim()) {
    res.status(400).json({ error: 'value is required' })
    return
  }
  const row = createChatSecretRequest({
    userId: req.user!.id,
    slug: agent.slug,
    lane,
    workspace: workspaceFor(req.user!.id, agent.slug),
    origin: 'pasted',
    raw: { name: req.body?.name, label: 'Saved from the message box', description: 'You saved a key from the message box instead of sending it.' },
  })
  if ('error' in row) {
    res.status(400).json({ error: row.error })
    return
  }
  saveAndAnswer(req, res, row, { values: { '': value }, scope: req.body?.scope })
})

router.post('/secret-requests/:id/cancel', (req: AuthRequest, res) => {
  const row = ownRow(req, res)
  if (!row) return
  const was = row.status
  const next = cancelChatSecretRequest(row)
  if (was === 'pending') postLine(next, `The person closed the form for ${row.name} without saving it.`, 'secret_cancelled')
  res.json({ request: toChatSecretRequestView(next) })
})

router.delete('/secret-requests/:id/secret', (req: AuthRequest, res) => {
  const row = ownRow(req, res)
  if (!row || !browserOnly(req, res)) return
  // Re-check the scope NOW: a person who has since left the workspace (or lost
  // the admin role, for a shared save) must not delete it through an old form.
  const scope = row.status === 'saved' ? scopeFromLabel(row.saved_scope, row.user_id) : null
  if (scope && !canAccessScope(req.user!, scope)) {
    res.status(403).json({ error: `You can no longer change ${scope.scopeType === 'global' ? 'shared (every workspace)' : scope.scopeType} secrets in ${row.workspace}` })
    return
  }
  const out = removeChatSecretRequest(row, req.user!.id)
  if (!out.ok) {
    res.status(out.status).json({ error: out.error })
    return
  }
  postLine(out.row, `${out.removed.join(', ') || row.name} was deleted from the secrets store by the person. Do not use it any more.`, 'secret_removed')
  res.json({ request: toChatSecretRequestView(out.row), removed: out.removed })
})

export default router
