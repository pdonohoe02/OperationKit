/**
 * Workflows page: every real automation + folders (obj 902559).
 *
 *   GET    /api/admin/automations                 the unified list (read-only)
 *   POST   /api/admin/automation-folders          { name, workspace? }        create
 *   PATCH  /api/admin/automation-folders/:id      { name }                    rename
 *   DELETE /api/admin/automation-folders/:id                                  delete (409 when not empty)
 *   PUT    /api/admin/automations/folder          { automation_id, folder_id } move (null = unfiled)
 *
 * Admin-only (the admin.ts facade). The list never writes; the folder routes
 * write only the two folder tables. Nothing here pauses, resumes or edits an
 * automation, a setting or a schedule.
 */
import { Router } from 'express'
import type { Response } from 'express'
import type { AuthRequest } from '../middleware/auth.js'
import { getDb } from '../db/index.js'
import { buildAutomations } from '../services/automations/list.js'
import { createFolder, deleteFolder, FolderError, moveAutomation, renameFolder } from '../services/automations/folders.js'
import { detectScratchInstance } from '../services/scratch-instance.js'

const router = Router()

function fail(res: Response, err: unknown): void {
  if (err instanceof FolderError) { res.status(err.status).json({ error: err.message, code: err.code }); return }
  res.status(500).json({ error: err instanceof Error ? err.message : 'Something went wrong' })
}

router.get('/automations', (_req: AuthRequest, res) => {
  try {
    res.json(buildAutomations(getDb(), { scratch: detectScratchInstance().scratch }))
  } catch (err) {
    fail(res, err)
  }
})

router.post('/automation-folders', (req: AuthRequest, res) => {
  try { res.status(201).json({ folder: createFolder(getDb(), req.body ?? {}) }) } catch (err) { fail(res, err) }
})

router.patch('/automation-folders/:id', (req: AuthRequest, res) => {
  try { res.json({ folder: renameFolder(getDb(), Number(req.params.id), req.body ?? {}) }) } catch (err) { fail(res, err) }
})

router.delete('/automation-folders/:id', (req: AuthRequest, res) => {
  try { deleteFolder(getDb(), Number(req.params.id)); res.json({ ok: true }) } catch (err) { fail(res, err) }
})

router.put('/automations/folder', (req: AuthRequest, res) => {
  const b = (req.body ?? {}) as { automation_id?: unknown; folder_id?: unknown }
  try { res.json(moveAutomation(getDb(), b.automation_id, b.folder_id ?? null)) } catch (err) { fail(res, err) }
})

export default router
