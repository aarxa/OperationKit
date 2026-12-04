/**
 * Schema + migrations for one memory file (obj 902180, docs/design/EVENT-LOG-MEMORY.md §4).
 *
 * Every memory file (workspace, restricted, person) has the SAME schema. The
 * version is `PRAGMA user_version`; `migrateMemoryDb` applies each missing step
 * in order, each in its own transaction, and refuses a file that is NEWER than
 * this code (a rollback must not write into a schema it does not know).
 *
 * There are no down-migrations (the repo's schema modules never have them). The
 * memory log is additive: the documented rollback for the whole feature is to
 * switch it off and delete the memory/ files (§13 step 1).
 *
 * A new step is appended to MEMORY_MIGRATIONS; an applied step is never edited.
 * Later cards add their own tables this way (v2: card 902186's derived entity index).
 */
import type Database from 'better-sqlite3'

/** Tables whose rows are never updated and are deleted only under a purge grant. */
export const APPEND_ONLY_TABLES = ['events', 'calls', 'call_segments', 'call_links'] as const

/**
 * Purge-grant targets each append-only table honours. A DELETE goes through
 * only while `purge_grants` holds one of these for the row (card 902185 writes
 * the grants, deletes and empties them in ONE transaction).
 */
const GRANT_TARGETS: Record<typeof APPEND_ONLY_TABLES[number], string> = {
  events: `'events:' || OLD.id`,
  calls: `'calls:' || OLD.id`,
  call_segments: `'call_segments:' || OLD.id, 'call_segments:call=' || OLD.call_id`,
  call_links: `'call_links:' || OLD.id, 'call_links:call=' || OLD.call_id`,
}

function appendOnlyTriggers(table: typeof APPEND_ONLY_TABLES[number]): string {
  return `
CREATE TRIGGER ${table}_no_update BEFORE UPDATE ON ${table}
  BEGIN SELECT RAISE(ABORT, '${table} is append-only'); END;
CREATE TRIGGER ${table}_no_delete BEFORE DELETE ON ${table}
  WHEN NOT EXISTS (SELECT 1 FROM purge_grants WHERE target IN (${GRANT_TARGETS[table]}))
  BEGIN SELECT RAISE(ABORT, '${table} is append-only: purge not recorded'); END;`
}

const V1 = `
CREATE TABLE purge_grants (target TEXT PRIMARY KEY);

-- Calls: one row per meeting or phone call. Metadata is fixed at ingest;
-- corrections (type, company) are call_links rows, never edits.
CREATE TABLE calls (
  id            INTEGER PRIMARY KEY,
  uid           TEXT NOT NULL UNIQUE,
  source        TEXT NOT NULL CHECK (source IN ('granola','supercut','phone','upload','other')),
  title         TEXT NOT NULL,
  started_at    TEXT NOT NULL,
  ended_at      TEXT,
  meeting_type  TEXT NOT NULL CHECK (meeting_type IN ('internal','client','prospect','unknown')),
  company       TEXT,
  company_key   TEXT,
  attendees     TEXT NOT NULL DEFAULT '[]',
  recording_url TEXT,
  source_url    TEXT,
  visibility    TEXT NOT NULL DEFAULT 'workspace' CHECK (visibility IN ('workspace','restricted')),
  retention     TEXT NOT NULL DEFAULT 'keep',
  consent_basis TEXT,
  segment_count INTEGER NOT NULL DEFAULT 0,
  transcript_sha256 TEXT,
  ingested_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  ingested_by   TEXT NOT NULL
);

-- One row per thing that happened. Never updated. Deleted only by a recorded purge.
CREATE TABLE events (
  id            INTEGER PRIMARY KEY,
  uid           TEXT NOT NULL UNIQUE,
  occurred_at   TEXT NOT NULL,
  recorded_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  kind          TEXT NOT NULL,
  actor_type    TEXT NOT NULL CHECK (actor_type IN ('person','bot','worker','reviewer','system','external')),
  actor         TEXT,
  card_id       INTEGER,
  session_id    TEXT,
  chat_lane     TEXT,
  call_id       INTEGER REFERENCES calls(id),
  decision_id   INTEGER,
  title         TEXT NOT NULL DEFAULT '',
  body          TEXT NOT NULL DEFAULT '',
  body_sha256   TEXT,
  body_truncated INTEGER NOT NULL DEFAULT 0,
  raw_ref       TEXT,
  meta          TEXT NOT NULL DEFAULT '{}',
  redactions    INTEGER NOT NULL DEFAULT 0,
  supersedes    INTEGER,
  schema_v      INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX events_card ON events(card_id, occurred_at);
CREATE INDEX events_kind ON events(kind, occurred_at);
CREATE INDEX events_session ON events(session_id, occurred_at);
CREATE INDEX events_call ON events(call_id);
CREATE INDEX events_time ON events(occurred_at);
CREATE INDEX events_supersedes ON events(supersedes) WHERE supersedes IS NOT NULL;

CREATE VIRTUAL TABLE events_fts USING fts5(
  title, body, content='events', content_rowid='id',
  tokenize='porter unicode61 remove_diacritics 2');

-- One row per spoken turn. Searchable on its own (segment-level hits).
CREATE TABLE call_segments (
  id            INTEGER PRIMARY KEY,
  call_id       INTEGER NOT NULL REFERENCES calls(id),
  seq           INTEGER NOT NULL,
  speaker       TEXT,
  speaker_label TEXT,
  side          TEXT CHECK (side IN ('internal','external','unknown')),
  start_ms      INTEGER,
  end_ms        INTEGER,
  text          TEXT NOT NULL,
  redactions    INTEGER NOT NULL DEFAULT 0,
  UNIQUE (call_id, seq)
);
CREATE VIRTUAL TABLE call_segments_fts USING fts5(
  speaker, text, content='call_segments', content_rowid='id',
  tokenize='porter unicode61 remove_diacritics 2');

-- Links from a call to cards and companies (one workspace per file).
CREATE TABLE call_links (
  id      INTEGER PRIMARY KEY,
  call_id INTEGER NOT NULL REFERENCES calls(id),
  action  TEXT NOT NULL CHECK (action IN ('link','unlink','retype','recompany')),
  card_id INTEGER,
  value   TEXT,
  by      TEXT NOT NULL,
  at      TEXT NOT NULL
);
CREATE INDEX call_links_call ON call_links(call_id);

-- Derived, rebuildable summaries (§9). Not append-only: a newer digest supersedes an older one.
CREATE TABLE digests (
  id INTEGER PRIMARY KEY,
  scope TEXT NOT NULL CHECK (scope IN ('card','session','call','day')),
  scope_key TEXT NOT NULL,
  summary TEXT NOT NULL,
  cites TEXT NOT NULL,
  through_event_id INTEGER NOT NULL,
  model TEXT,
  created_at TEXT NOT NULL,
  superseded_by INTEGER
);
CREATE INDEX digests_scope ON digests(scope, scope_key);

-- Per-file ingest cursors and the purge ledger.
CREATE TABLE ingest_cursors (source TEXT PRIMARY KEY, cursor TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE purges (
  id INTEGER PRIMARY KEY,
  target TEXT NOT NULL,
  reason TEXT NOT NULL CHECK (reason IN ('retention','person_request','secret_leak','workspace_removed','legal')),
  requested_by TEXT NOT NULL,
  approved_by TEXT,
  at TEXT NOT NULL,
  rows_removed INTEGER NOT NULL,
  content_sha256 TEXT
);

-- External-content FTS: index on insert; drop the index entry when a purge deletes a row.
-- No UPDATE trigger: UPDATE is refused on both tables.
CREATE TRIGGER events_fts_ai AFTER INSERT ON events BEGIN
  INSERT INTO events_fts(rowid, title, body) VALUES (new.id, new.title, new.body);
END;
CREATE TRIGGER events_fts_ad AFTER DELETE ON events BEGIN
  INSERT INTO events_fts(events_fts, rowid, title, body) VALUES ('delete', old.id, old.title, old.body);
END;
CREATE TRIGGER call_segments_fts_ai AFTER INSERT ON call_segments BEGIN
  INSERT INTO call_segments_fts(rowid, speaker, text) VALUES (new.id, new.speaker, new.text);
END;
CREATE TRIGGER call_segments_fts_ad AFTER DELETE ON call_segments BEGIN
  INSERT INTO call_segments_fts(call_segments_fts, rowid, speaker, text) VALUES ('delete', old.id, old.speaker, old.text);
END;
${APPEND_ONLY_TABLES.map(appendOnlyTriggers).join('\n')}

-- Views the SQL tool can use.
CREATE VIEW card_latest AS
  SELECT card_id, MAX(occurred_at) AS last_at,
         (SELECT json_extract(meta,'$.to') FROM events e2 WHERE e2.card_id = e.card_id AND e2.kind='card.status'
            ORDER BY occurred_at DESC, id DESC LIMIT 1) AS status
  FROM events e WHERE card_id IS NOT NULL GROUP BY card_id;
`

/**
 * v2 (obj 902186, §9 "Entity index"): the DERIVED entity index. Pointers from a
 * person, company, decision, rule, card or PR to the events (and call segments)
 * that mention it. Not append-only and not a source of truth: index-layer.ts can
 * drop and rebuild it from `events` / `calls` / `call_segments` at any time.
 *
 * `event_id` / `segment_id` are NOT NULL with 0 = "none": a NULL inside a
 * primary key is distinct from every other NULL in SQLite, so a nullable key
 * would let a rebuild insert the same pointer twice.
 */
const V2 = `
CREATE TABLE entity_refs (
  entity_kind TEXT NOT NULL CHECK (entity_kind IN ('person','company','decision','rule','card','pr')),
  entity_key  TEXT NOT NULL,
  event_id    INTEGER NOT NULL DEFAULT 0,
  segment_id  INTEGER NOT NULL DEFAULT 0,
  call_id     INTEGER,
  at          TEXT NOT NULL,
  role        TEXT NOT NULL CHECK (role IN ('actor','subject','attendee','speaker','mention')),
  label       TEXT,
  PRIMARY KEY (entity_kind, entity_key, event_id, segment_id),
  CHECK (event_id > 0 OR segment_id > 0)
) WITHOUT ROWID;
CREATE INDEX entity_refs_event ON entity_refs(event_id) WHERE event_id > 0;
CREATE INDEX entity_refs_segment ON entity_refs(segment_id) WHERE segment_id > 0;
CREATE INDEX entity_refs_at ON entity_refs(entity_kind, entity_key, at);
CREATE UNIQUE INDEX digests_current ON digests(scope, scope_key) WHERE superseded_by IS NULL;

-- Where the derived index has read up to (per file), and which extractor version built it.
CREATE TABLE index_cursors (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);

-- One row per entity: its latest label, how many pointers, first and last time seen.
CREATE VIEW entities AS
  SELECT r.entity_kind, r.entity_key,
         (SELECT r2.label FROM entity_refs r2
            WHERE r2.entity_kind = r.entity_kind AND r2.entity_key = r.entity_key AND r2.label IS NOT NULL
            ORDER BY r2.at DESC LIMIT 1) AS label,
         COUNT(*) AS refs, MIN(r.at) AS first_at, MAX(r.at) AS last_at
    FROM entity_refs r GROUP BY r.entity_kind, r.entity_key;
`

/** Ordered steps. Index i takes a file from user_version i to i + 1. */
export const MEMORY_MIGRATIONS: ReadonlyArray<{ name: string; sql: string }> = [
  { name: 'v1 events, calls, segments, links, digests, cursors, purges, FTS, append-only triggers', sql: V1 },
  { name: 'v2 derived entity index (entity_refs, entities view, index_cursors)', sql: V2 },
]

export const MEMORY_SCHEMA_VERSION = MEMORY_MIGRATIONS.length

/**
 * Connection settings every handle the store opens must have.
 * `recursive_triggers` is the load-bearing one: without it `INSERT OR REPLACE`
 * deletes the old row WITHOUT firing the append-only DELETE trigger (§4).
 */
export function applyMemoryPragmas(db: Database.Database, opts: { readonly?: boolean } = {}): void {
  db.pragma('recursive_triggers = ON')
  db.pragma('foreign_keys = ON')
  db.pragma('busy_timeout = 5000')
  if (!opts.readonly) {
    db.pragma('journal_mode = WAL')
    db.pragma('synchronous = NORMAL')
  }
}

/** Bring a memory file up to MEMORY_SCHEMA_VERSION. Returns the versions it applied. */
export function migrateMemoryDb(db: Database.Database): { from: number; to: number } {
  const from = db.pragma('user_version', { simple: true }) as number
  if (from > MEMORY_SCHEMA_VERSION) {
    throw new Error(`memory file schema v${from} is newer than this code (v${MEMORY_SCHEMA_VERSION}); refusing to open it for writing`)
  }
  for (let v = from; v < MEMORY_SCHEMA_VERSION; v++) {
    db.transaction(() => {
      db.exec(MEMORY_MIGRATIONS[v].sql)
      db.pragma(`user_version = ${v + 1}`)
    })()
  }
  return { from, to: MEMORY_SCHEMA_VERSION }
}
