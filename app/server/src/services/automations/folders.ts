/**
 * Workflows page folders (obj 902559). Organization only: nothing here reads or
 * writes a routine, a flow, a setting or a schedule. Tables: db/schema/automation-folders.ts.
 */
import type Database from 'better-sqlite3'
import type { AutomationFolder } from '../../../../shared/automations.js'
import { AUTOMATION_ID_RE } from '../../../../shared/automations.js'
import { initAutomationFoldersSchema } from '../../db/schema/automation-folders.js'

const ready = new WeakSet<Database.Database>()
function ensure(db: Database.Database): void {
  if (ready.has(db)) return
  initAutomationFoldersSchema(db)
  ready.add(db)
}

export class FolderError extends Error {
  constructor(public status: 400 | 404 | 409, message: string, public code: string) { super(message) }
}

const NAME_MAX = 80
function cleanName(v: unknown): string {
  const name = typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : ''
  if (!name) throw new FolderError(400, 'Give the folder a name.', 'name_required')
  if (name.length > NAME_MAX) throw new FolderError(400, `A folder name can be at most ${NAME_MAX} characters.`, 'name_too_long')
  return name
}
function cleanWorkspace(v: unknown): string | null {
  if (v == null || v === '') return null
  if (typeof v !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(v)) throw new FolderError(400, 'That workspace name is not valid.', 'workspace_invalid')
  return v
}

export function listFolders(db: Database.Database): AutomationFolder[] {
  ensure(db)
  return db.prepare('SELECT id, workspace, name, sort_order, created_at, updated_at FROM automation_folders ORDER BY sort_order, name COLLATE NOCASE, id').all() as AutomationFolder[]
}

export function folderIdsByAutomation(db: Database.Database): Map<string, number> {
  ensure(db)
  const rows = db.prepare('SELECT automation_id, folder_id FROM automation_folder_items').all() as { automation_id: string; folder_id: number }[]
  return new Map(rows.map(r => [r.automation_id, r.folder_id]))
}

function getFolder(db: Database.Database, id: number): AutomationFolder {
  const row = Number.isInteger(id) && id > 0
    ? db.prepare('SELECT id, workspace, name, sort_order, created_at, updated_at FROM automation_folders WHERE id = ?').get(id) as AutomationFolder | undefined
    : undefined
  if (!row) throw new FolderError(404, 'That folder does not exist any more.', 'folder_not_found')
  return row
}

export function createFolder(db: Database.Database, input: { name?: unknown; workspace?: unknown }): AutomationFolder {
  ensure(db)
  const name = cleanName(input.name)
  const workspace = cleanWorkspace(input.workspace)
  const next = (db.prepare('SELECT COALESCE(MAX(sort_order), 0) + 1 AS n FROM automation_folders').get() as { n: number }).n
  const id = db.prepare('INSERT INTO automation_folders (workspace, name, sort_order) VALUES (?, ?, ?)').run(workspace, name, next).lastInsertRowid as number
  return getFolder(db, id)
}

export function renameFolder(db: Database.Database, id: number, input: { name?: unknown }): AutomationFolder {
  ensure(db)
  getFolder(db, id)
  const name = cleanName(input.name)
  db.prepare("UPDATE automation_folders SET name = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?").run(name, id)
  return getFolder(db, id)
}

/** Delete a folder only when nothing is filed in it (409 otherwise). */
export function deleteFolder(db: Database.Database, id: number): void {
  ensure(db)
  getFolder(db, id)
  const n = (db.prepare('SELECT COUNT(*) AS n FROM automation_folder_items WHERE folder_id = ?').get(id) as { n: number }).n
  if (n > 0) {
    throw new FolderError(409, `This folder still has ${n} ${n === 1 ? 'automation' : 'automations'} in it. Move ${n === 1 ? 'it' : 'them'} out first, then delete the folder.`, 'folder_not_empty')
  }
  db.prepare('DELETE FROM automation_folders WHERE id = ?').run(id)
}

/** File an automation in a folder, or take it out (folderId null = unfiled). */
export function moveAutomation(db: Database.Database, automationId: unknown, folderId: unknown): { automation_id: string; folder_id: number | null } {
  ensure(db)
  if (typeof automationId !== 'string' || !AUTOMATION_ID_RE.test(automationId)) {
    throw new FolderError(400, 'That is not an automation id.', 'automation_id_invalid')
  }
  if (folderId == null) {
    db.prepare('DELETE FROM automation_folder_items WHERE automation_id = ?').run(automationId)
    return { automation_id: automationId, folder_id: null }
  }
  const fid = Number(folderId)
  getFolder(db, fid)
  db.prepare(`INSERT INTO automation_folder_items (automation_id, folder_id) VALUES (?, ?)
              ON CONFLICT(automation_id) DO UPDATE SET folder_id = excluded.folder_id`).run(automationId, fid)
  return { automation_id: automationId, folder_id: fid }
}
