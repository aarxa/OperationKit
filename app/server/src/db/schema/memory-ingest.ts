/**
 * Event-log ingest bookkeeping in the MAIN database (obj 902181,
 * docs/design/EVENT-LOG-MEMORY.md §5). Additive CREATE TABLE only.
 *
 *   memory_ingest_cursors  one row per source ("activity_log", "transcript:<sid>", …):
 *                          how far the ingester has read, plus counters that make a
 *                          failing source visible (errors, consecutive_failures,
 *                          last_error). The cursor is opaque text: a row id, a
 *                          "<time>|<id>" pair for rows read once they finish, or a
 *                          byte offset for a transcript file.
 *   memory_ingest_errors   one row per event (or batch) the log did NOT store: which
 *                          source, which file, the uid, a short error code and
 *                          message. Never the content (the content may be the very
 *                          secret the redactor refused).
 *   setting_changes        an append-only record of admin setting changes (who, when,
 *                          old/new for non-secret keys, why) written by the admin
 *                          routes through lib/setting-changes.ts; the ingester turns
 *                          each row into a `setting.changed` event.
 */
import type Database from 'better-sqlite3'

export function initMemoryIngestSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS memory_ingest_cursors (
      source               TEXT PRIMARY KEY,
      cursor               TEXT NOT NULL DEFAULT '',
      updated_at           TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      rows_read            INTEGER NOT NULL DEFAULT 0,
      events_written       INTEGER NOT NULL DEFAULT 0,
      skipped              INTEGER NOT NULL DEFAULT 0,
      errors               INTEGER NOT NULL DEFAULT 0,
      consecutive_failures INTEGER NOT NULL DEFAULT 0,
      last_skip_reason     TEXT,
      last_error           TEXT,
      last_error_at        TEXT
    );

    CREATE TABLE IF NOT EXISTS memory_ingest_errors (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      source     TEXT NOT NULL,
      file       TEXT,
      uid        TEXT,
      code       TEXT NOT NULL,
      error      TEXT NOT NULL,
      at         TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    );
    CREATE INDEX IF NOT EXISTS idx_memory_ingest_errors_source ON memory_ingest_errors(source, id);

    CREATE TABLE IF NOT EXISTS setting_changes (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      key           TEXT NOT NULL,
      old_value     TEXT,
      new_value     TEXT,
      workspace     TEXT,
      actor         TEXT NOT NULL,
      actor_user_id INTEGER,
      via           TEXT NOT NULL,
      reason        TEXT,
      created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    );
  `)
  // setting_changes is a record, not state: a row is never edited or removed.
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS trg_setting_changes_no_update BEFORE UPDATE ON setting_changes
      BEGIN SELECT RAISE(ABORT, 'setting_changes is append-only'); END;
  `)
}
