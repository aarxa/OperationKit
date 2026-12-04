/**
 * Call intake for the event log (obj 902184, docs/design/EVENT-LOG-MEMORY.md §6).
 * Additive CREATE TABLE only; nothing existing is altered.
 *
 *   memory_call_intake_tokens — one row per `mci_…` intake token an admin made in the
 *     browser. The token is stored as a sha256 hash only (shown once at creation), and
 *     the row FIXES the workspace every call posted with it lands in: a token holder
 *     can never pick another workspace (same pattern as production_intake_sources).
 *   memory_call_inbox — the "unsorted" queue: a call the Granola poller could not place
 *     in a workspace waits here until a person assigns it (or dismisses it). It is never
 *     written to a default workspace. `payload_json` is the NormalizedCall with every
 *     transcript string already passed through the event-log redactor, and the table is
 *     in SCRUBBED_TABLES as well. Admin-only to read.
 *
 * The calls themselves are written only by `appendCall` (services/memory-log/store.ts)
 * into the workspace's memory file, never into this database.
 */
import type Database from 'better-sqlite3'

export function initMemoryCallsSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS memory_call_intake_tokens (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      workspace TEXT NOT NULL,
      name TEXT NOT NULL,
      token_hash TEXT NOT NULL UNIQUE,
      token_prefix TEXT NOT NULL,
      created_by INTEGER,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      last_used_at TEXT,
      revoked_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_memory_call_intake_tokens_ws ON memory_call_intake_tokens(workspace);

    CREATE TABLE IF NOT EXISTS memory_call_inbox (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      uid TEXT NOT NULL UNIQUE,
      source TEXT NOT NULL,
      title TEXT NOT NULL,
      started_at TEXT NOT NULL,
      reason TEXT NOT NULL,
      suggested_workspace TEXT,
      payload_json TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'assigned', 'dismissed')),
      assigned_workspace TEXT,
      decided_by INTEGER,
      decided_at TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_memory_call_inbox_status ON memory_call_inbox(status, created_at);
  `)
}
