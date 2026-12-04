# Event-log store (obj 902180)

The permanent, append-only event log that bot memory is built on. This page is the reference for the
**store**: files, tables, the kinds list, the only two writers and how append-only is enforced. The
why, the ingesters, search, calls, redaction and purges are in `docs/design/EVENT-LOG-MEMORY.md`
(§4 is what this card built). The ingesters that fill it are card 902181 (`docs/wiki/Event-Log-Ingest.md`),
off until `settings.memory_log_enabled = '1'` (§13 step 1).

Code: `app/shared/memory-log.ts` (kinds, types), `app/server/src/services/memory-log/schema.ts`
(DDL + migrations), `…/memory-log/store.ts` (writers, readers, paths).

## Files — the workspace wall is the file

| File | Holds | Opened as |
|---|---|---|
| `memory/<ws>.db` | one workspace's board, session, decision, approval, run and non-restricted call events | `appendEvents('<ws>', …)` / `{kind:'workspace', workspace}` |
| `memory/<ws>.restricted.db` | every row of that workspace's **restricted** calls (call, segments, links, header events) | `appendCall` with `visibility: 'restricted'` / `{kind:'restricted', workspace}` |
| `memory/people/<userId>.db` | one person's bot chats (`chat.*`, `bot.*`) | `{kind:'person', userId}` |

`memory/` = `$CC_MEMORY_DIR`, else next to the main database (production `/app/data/memory`). Folders
`0700`, files `0600`, WAL. A workspace slug must match `^[a-z0-9][a-z0-9_-]{0,63}$`, so no slug can
reach another file (`../x`) or a restricted file (`x.restricted`). A read-only handle
(`openMemoryReader` / `withMemoryReader`, `query_only` on) can only see its own file, so a query —
FTS included — cannot return another workspace's rows. A file that does not exist has no rows
(`openMemoryReader` returns `null`).

Chat kinds are refused in a workspace or restricted file, and board kinds are refused in a person
file (`kindAllowedInFile`).

## Tables (same schema in every file)

| Table | One row per | Append-only? |
|---|---|---|
| `events` | thing that happened | yes |
| `events_fts` | FTS5 index over `events.title` + `events.body` (external content, `porter unicode61 remove_diacritics 2`) | maintained by triggers |
| `calls` | meeting or phone call (metadata fixed at ingest) | yes |
| `call_segments` | spoken turn of a call | yes |
| `call_segments_fts` | FTS5 index over `call_segments.speaker` + `text` | maintained by triggers |
| `call_links` | link / unlink / retype / recompany of a call (corrections are rows, never edits) | yes |
| `digests` | derived summary (card 902186); rebuildable, not append-only | no |
| `ingest_cursors` | reserved; card 902181 keeps its cursors in the MAIN DB (`memory_ingest_cursors`) instead | no |
| `purges` | recorded purge: target, reason, who, count, hash — never content (card 902185) | no |
| `purge_grants` | transient grant a purge writes and empties in ONE transaction | no |
| view `card_latest` | card: last event time and newest `card.status` → `meta.to` | — |

### `events` columns

| Column | Meaning |
|---|---|
| `id` | per-file id; cited as `ev <id>` (`ev r<id>` restricted file, `ev p<id>` person file) |
| `uid` | UNIQUE idempotency key `<source>:<source row id>[:<part>]`; a repeat is ignored, never an update |
| `occurred_at` | when it happened (source time), stored as ISO-8601 UTC |
| `recorded_at` | when the row was written |
| `kind` | one of `MEMORY_EVENT_KINDS` (below) |
| `actor_type` | `person` / `bot` / `worker` / `reviewer` / `system` / `external` (CHECK) |
| `actor` | user id, bot slug, session id or speaker name |
| `card_id`, `session_id`, `chat_lane`, `call_id`, `decision_id` | source refs (`call_id` → `calls.id`) |
| `title` | one line, searchable (newlines folded, ≤ 500 chars) |
| `body` | redacted text, searchable, capped (below) |
| `body_sha256` | hash of the FULL redacted body before the cap |
| `body_truncated` | 1 when the cap cut it |
| `raw_ref` | where the original lives: `transcript:<sid>.jsonl#L812`, `table:decisions#41` |
| `meta` | redacted JSON (from/to status, PR number, tool name, …) |
| `redactions` | how many `[REDACTED:…]` the writer inserted |
| `supersedes` | a correction points at the event id it corrects (checked to exist at write; no FK so a purge can remove either row) |
| `schema_v` | row format version (1) |

`calls`, `call_segments`, `call_links`, `digests`, `purges` columns are exactly as in
`EVENT-LOG-MEMORY.md` §4; segment `start_ms`/`end_ms` are offsets from `calls.started_at`.

## Kinds (`MEMORY_EVENT_KINDS`, `app/shared/memory-log.ts`)

A new kind is added there; `appendEvents` refuses an unknown kind.

| Group | Kinds |
|---|---|
| Card | `card.created`, `card.status`, `card.verdict`, `card.pr`, `card.blocked`, `card.needs_secret`, `card.deleted`, `card.audit`, `card.moved` |
| Session | `session.start`, `session.end`, `session.prompt`, `session.assistant`, `session.tool_call`, `session.tool_result`, `session.followup`, `session.warning`, `session.chain_reset` |
| Activity | `activity.<event_type>` for the 8 `activity_log.event_type` values (`session_start`, `session_end`, `progress`, `decision`, `blocker`, `file_change`, `milestone`, `error`) |
| Chat (person file only) | `chat.user`, `chat.assistant`, `chat.tool`, `chat.error`, `chat.undone`, `chat.cleared`, `bot.message`, `bot.reply`, `bot.card_wake`, `bot.followup` |
| Decisions | `decision.raised`, `decision.question`, `decision.answer`, `decision.decided`, `decision.applied`, `decision.withdrawn` |
| Approvals and access | `approval.grant_created`, `approval.grant_revoked`, `approval.used`, `approval.denied`, `full_auto.changed`, `full_access.changed`, `dev_ops.action`, `session_command`, `secret.captured`, `secret.requested`, `secret.filled`, `secret.rotation_flagged` (names only) |
| Runs | `routine.run`, `flow.run`, `flow.step` |
| Calls | `call.recorded`, `call.linked` |
| Settings | `setting.changed` |
| Memory | `memory.purged` (any file) |

## The only writers

- `appendEvents(target, events[])` — one file, one transaction. Every event is validated first
  (kind, kind-vs-file, actor type, time, uid); one bad event writes nothing. Each string (title, body,
  every string inside `meta`, refs) passes `redactForLog` before the insert. Returns
  `{id, inserted, uid}` per event; a repeated uid returns the existing id with `inserted: false`.
- `appendCall(workspace, NormalizedCall)` — the call row, every segment, a `call_links` row per linked
  card, a `call.recorded` header event and a `call.linked` event per card, in one transaction, in the
  workspace or restricted file by `visibility`. A repeated call uid writes nothing.

Inserts use `ON CONFLICT(uid) DO NOTHING`, not `INSERT OR IGNORE`: OR IGNORE would also swallow a CHECK
or NOT NULL failure silently. `redactForLog` is the hardened §7 redactor (`memory-log/redact.ts`, card 902182; wired
in by card 902181). It fails closed: a field it cannot clean throws and nothing of that batch is stored.

**Guard:** `memory-log-writer.guard.test.ts` fails if any other file inserts into `events`, `calls`,
`call_segments` or `call_links`, if anything but `schema.ts` writes an FTS table, or if any file
REPLACEs, UPSERTs with `DO UPDATE`, UPDATEs or DELETEs FROM a log table (the purge path of card
902185 goes on its `DELETE_ALLOWED` list).

## Append-only, enforced by the database

- `BEFORE UPDATE` on `events`, `calls`, `call_segments`, `call_links` → `RAISE(ABORT, '<table> is append-only')`.
- `BEFORE DELETE` on the same four → aborts unless `purge_grants` holds `events:<id>` / `calls:<id>` /
  `call_segments:<id>` or `call_segments:call=<call id>` / `call_links:<id>` or `call_links:call=<call id>`.
- Every handle runs `PRAGMA recursive_triggers = ON`. Without it `INSERT OR REPLACE` deletes the old row
  without firing the DELETE trigger; with it the REPLACE aborts (both behaviours are tested).
- FTS: an `AFTER INSERT` trigger indexes each row; an `AFTER DELETE` trigger removes it (purges only).
- A correction is a new row with `supersedes` = the old id.

## Body caps (settings, read at point of use)

`memory_body_max_chars` (32,000) for messages, summaries and transcripts; `memory_tool_result_max_chars`
(8,000) for `session.tool_result` / `chat.tool`, kept as the head plus the last 1,000 chars. Values below
2,000 are ignored. `body_sha256` and `raw_ref` point at the whole original. Call segments are not capped.

## Migrations

`PRAGMA user_version` is the schema version; `migrateMemoryDb` applies each missing step from
`MEMORY_MIGRATIONS` in its own transaction (a failed step leaves the file at the old version) and
refuses a file newer than the code. There are no down-migrations, as elsewhere in this repo; the
feature's rollback is to switch it off and delete the `memory/` files (§13 step 1). A later card adds a
table by appending a step; an applied step is never edited.

## Backups

`install/backup.sh run` writes `memory.tar.gz` next to `command-center.db`: with the app running, each
memory file is copied with SQLite's online backup API and integrity-checked
(`db-backup.ts --memory <src> <dest>`, `backupMemoryDir`); with the app stopped, the folder is archived as
files (with any `-wal`). `data.tar.gz` leaves `memory/` out. `restore` puts `memory.tar.gz` back; an older
backup without it restores `memory/` from its `data.tar.gz` as before. Purge-aware backup retention and
the restore-time purge replay are card 902185.

## Tests

`services/memory-log/schema.test.ts` (empty file, re-run, newer file refused, rollback of a failed step,
a copy of the current production main-DB schema), `store.test.ts` (insert, uniqueness, UPDATE / DELETE /
REPLACE / UPSERT refused, granted purge, read-only reader, corrections, workspace + restricted + person
isolation incl. FTS, FTS stemming and snippets, calls, caps, redaction), `memory-log-writer.guard.test.ts`,
`scripts/db-backup.test.ts`, `install/test/backup-wal-restore-test.sh`.
