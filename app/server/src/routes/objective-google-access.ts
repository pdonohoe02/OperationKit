/**
 * GET /api/objectives/:id/google-access — the card's ONE Google prompt
 * (obj 902591), or `{ prompt: null }`.
 *
 * Recorded by the session broker when a card's Google tool is refused for a
 * reason only the owner can fix (services/google-access-requests.ts). Re-checked
 * on every read: once the owner connects or adds the permission, the prompt
 * clears itself. Read-only; the button the card page renders goes through the
 * existing consent flow (POST /api/connectors/google-workspace/connect), which
 * always acts for the person who clicks.
 */
import { Router } from 'express'
import { getDb } from '../db/index.js'
import { requireAuth, type AuthRequest } from '../middleware/auth.js'
import { userHasWorkspace } from '../middleware/workspace.js'
import { cardGoogleAccessView } from '../services/google-access-requests.js'

export const objectiveGoogleAccessRouter = Router()
objectiveGoogleAccessRouter.use('/:id/google-access', requireAuth)

objectiveGoogleAccessRouter.get('/:id/google-access', (req: AuthRequest, res) => {
  const id = Number(req.params.id)
  if (!Number.isInteger(id) || id <= 0) {
    res.status(400).json({ error: 'Bad card id' })
    return
  }
  const obj = getDb().prepare('SELECT id, workspace FROM objectives WHERE id = ? AND deleted_at IS NULL').get(id) as
    | { id: number; workspace: string }
    | undefined
  if (!obj) {
    res.status(404).json({ error: 'Objective not found' })
    return
  }
  const user = req.user!
  if (user.role !== 'admin' && !userHasWorkspace(user.id, obj.workspace)) {
    res.status(404).json({ error: 'Objective not found' })
    return
  }
  res.setHeader('Cache-Control', 'private, no-store')
  res.json({ prompt: cardGoogleAccessView(obj.id, typeof user.id === 'number' ? user.id : null) })
})
