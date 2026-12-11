import type Database from 'better-sqlite3'

/**
 * obj 902617 — a bot chat's `request_secret` asks. One row = one masked form
 * shown in ONE person's chat lane with ONE bot. Names, labels and the field
 * list only: there is no value column by construction. The value goes from the
 * browser straight into the encrypted store (`secrets` table); this row only
 * remembers that it was saved, where, and a masked tail (`••••abcd`, the last
 * four characters of a 16+ character token, nothing for anything shorter).
 */
export function initChatSecretRequestsSchema(db: Database.Database): void {
  db.exec(`CREATE TABLE IF NOT EXISTS agent_chat_secret_requests (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    agent_slug TEXT NOT NULL,
    thread_id INTEGER,
    workspace TEXT NOT NULL,
    name TEXT NOT NULL,
    label TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    kind TEXT NOT NULL DEFAULT 'token',
    fields_json TEXT NOT NULL DEFAULT '[]',
    origin TEXT NOT NULL DEFAULT 'bot',
    status TEXT NOT NULL DEFAULT 'pending',
    tail TEXT,
    saved_scope TEXT,
    saved_names TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    resolved_at TEXT
  )`)
  db.exec('CREATE INDEX IF NOT EXISTS idx_agent_chat_secret_requests_lane ON agent_chat_secret_requests (user_id, agent_slug, status)')
}
