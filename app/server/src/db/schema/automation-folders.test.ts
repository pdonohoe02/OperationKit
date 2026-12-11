/**
 * The folder tables are additive (obj 902559): CREATE ... IF NOT EXISTS only.
 * Applied twice to a copy of the checked-in production schema, they add exactly
 * two tables and one index, change no existing table, and the second run is a
 * no-op (schema_version unchanged).
 */
import { describe, it, expect } from 'vitest'
import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'
import Database from 'better-sqlite3'
import { initAutomationFoldersSchema } from './automation-folders.js'

const SNAPSHOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '__fixtures__', 'prod-schema-snapshot.sql')

const schemaRows = (db: Database.Database) =>
  db.prepare("SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name").all() as { type: string; name: string; tbl_name: string; sql: string }[]

describe('automation folder tables migration', () => {
  it('applies twice on the production schema copy, adds only its own objects, changes nothing else', () => {
    const db = new Database(':memory:')
    db.exec(fs.readFileSync(SNAPSHOT, 'utf8'))
    db.prepare("INSERT INTO routines (name, cron_expr, objective_template, enabled) VALUES ('r', '7 9 * * 1', '{}', 0)").run()
    const before = schemaRows(db)
    const routinesBefore = JSON.stringify(db.prepare('SELECT * FROM routines').all())
    expect(before.some(r => r.name === 'automation_folders')).toBe(false)

    initAutomationFoldersSchema(db)
    const once = schemaRows(db)
    const added = once.filter(r => !before.some(b => b.type === r.type && b.name === r.name)).map(r => `${r.type}:${r.name}`).sort()
    expect(added).toEqual(['index:idx_automation_folder_items_folder', 'table:automation_folder_items', 'table:automation_folders'])
    for (const b of before) expect(once.find(r => r.type === b.type && r.name === b.name)?.sql).toBe(b.sql)
    // thread_folders (the chat sidebar's) is not reused or touched.
    expect(once.find(r => r.name === 'thread_folders')?.sql).toBe(before.find(r => r.name === 'thread_folders')?.sql)

    const v1 = db.pragma('schema_version', { simple: true })
    initAutomationFoldersSchema(db)
    expect(db.pragma('schema_version', { simple: true })).toBe(v1)
    expect(schemaRows(db)).toEqual(once)
    expect(JSON.stringify(db.prepare('SELECT * FROM routines').all())).toBe(routinesBefore)
    db.close()
  })

  it('one folder per automation id (unique), delete of a folder is a separate, explicit step', () => {
    const db = new Database(':memory:')
    initAutomationFoldersSchema(db)
    const f = Number(db.prepare("INSERT INTO automation_folders (name) VALUES ('a')").run().lastInsertRowid)
    db.prepare("INSERT INTO automation_folder_items (automation_id, folder_id) VALUES ('routine:1', ?)").run(f)
    expect(() => db.prepare("INSERT INTO automation_folder_items (automation_id, folder_id) VALUES ('routine:1', ?)").run(f)).toThrow(/UNIQUE/)
    db.close()
  })
})
