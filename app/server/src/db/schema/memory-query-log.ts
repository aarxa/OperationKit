/**
 * One row per memory search / read / SQL query (obj 902183,
 * docs/design/EVENT-LOG-MEMORY.md §8 "Read-only SQL", layer 5). Additive CREATE
 * TABLE only; no existing table is altered.
 *
 * It records WHO asked WHAT KIND of question of WHICH workspace's log, how many
 * rows came back and how long it took — never the question or the answer:
 * `text_sha256` is a hash of the query text (search words or SQL), so repeated
 * queries can be counted without storing what someone searched for.
 *
 *   caller       person:<user id> | key:<agent key id> | card:<objective id>
 *   workspace    the workspace file that was read
 *   kind         search | read | sql | schema
 *   outcome      ok | refused | error
 *   code         refusal / error code (forbidden_keyword, timeout, rate_limited, …); NULL when ok
 */
import type Database from 'better-sqlite3'

export function initMemoryQueryLogSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS memory_query_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      caller TEXT NOT NULL,
      workspace TEXT NOT NULL DEFAULT '',
      kind TEXT NOT NULL CHECK(kind IN ('search', 'read', 'sql', 'schema')),
      text_sha256 TEXT,
      rows INTEGER NOT NULL DEFAULT 0,
      ms INTEGER NOT NULL DEFAULT 0,
      outcome TEXT NOT NULL CHECK(outcome IN ('ok', 'refused', 'error')),
      code TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_memory_query_log_ws ON memory_query_log(workspace, created_at);
    CREATE INDEX IF NOT EXISTS idx_memory_query_log_caller ON memory_query_log(caller, created_at);
  `)
}
