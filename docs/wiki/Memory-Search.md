# Memory search — read-only search over the event log (obj 902183)

Bots, agents and people can search the permanent event log (`docs/wiki/Event-Log-Store.md`) instead of
trusting a summary someone wrote earlier. Three tools, one core, read-only, one workspace per call. The
design is `docs/design/EVENT-LOG-MEMORY.md` §8; this page is what was built.

**Off by default.** Nothing answers until `settings.memory_tools_enabled = '1'` (env
`CC_MEMORY_TOOLS_ENABLED` wins). Off = every route answers `403 memory_tools_disabled` and the MCP tools
return that error. This is §13 step 2; step 1 (the ingesters that fill the log) is a separate card.

## The three tools

| Tool | What it does |
|---|---|
| `memory_search {q, kinds?, card?, call?, company?, actor?, since?, until?, limit ≤ 50, cursor?}` | FTS5 search over events (`events_fts`) and call transcript segments (`call_segments_fts`), best first (bm25), newest first on ties. `q` is plain words by default: each word is quoted, so `AND`, `NEAR`, `*`, `:` or `"` typed by a model are searched as text and can never break the query. `syntax=fts` passes FTS5 syntax through (a bad query is a 400 `bad_query`). `kinds` takes exact kinds (`card.status`), groups (`card`, `session`, `decision`, `approval`, `call`, …) or `call.segment`. |
| `memory_read {event_id \| call_id \| card_id}` | One event with up to 20 rows around it in the same session (else card, else call) and the ids of rows that correct it (`superseded_by`); one call with its links and segments in a time range (`from`/`to` as `hh:mm:ss`); or a card's whole timeline, oldest first, paged. |
| `memory_sql {sql, params?, limit?}` | One read-only query. Call it without `sql` to get the readable tables, columns, kinds, limits and five example queries. |

Every hit carries what a bot needs to cite it: `ref` (`ev 123`, `ev r12` for a restricted call, `call 4@00:14:32`),
`occurred_at`, `kind`, `actor_type`/`actor`, `card_id`, `session_id`, `call_id`, `decision_id`, `title`, `snippet`,
`raw_ref`, `supersedes` and a ready-made `cite` in the §10 format: `[src: card #101 · ev 123 · 2026-12-01 10:00Z]`.
The internal idempotency key (`uid`) is never returned.

## Doors

| Door | Who | Workspace |
|---|---|---|
| `GET /api/memory/search`, `/events/:id`, `/calls/:id`, `/cards/:id/timeline`, `/schema`; `POST /api/memory/sql` | a signed-in person, or an agent key (`board:read`) | `?workspace=` (body `workspace` for SQL); defaults to the caller's only workspace |
| `GET /api/internal/objectives/:id/memory-log/{search,events/:id,calls/:id,cards/:id/timeline,schema}`, `POST …/memory-log/sql` | a card worker with its OWN `X-CC-Session-Token` for card `:id` (on `CARD_SESSION_ROUTES`, so a jailed worker can call it) | the card's workspace; a `workspace` parameter is a 400 |
| MCP `memory_search` / `memory_read` / `memory_sql` (`routes/agent-mcp.ts`) | an agent key over `POST /api/mcp` | re-issued to `/api/memory/*` with the same key, so the key guard and the route checks apply |

Code: `services/memory-log/access.ts` (who may search), `search.ts` (search, read, timeline, schema, framing),
`sql-guard.ts` + `sql.ts` + `memory-sql-runner.mjs` (SQL), `routes/memory.ts` (both doors).

## Who may search what

The workspace always comes from the caller, never from the query. Membership is checked by the route itself.

| Caller | Rows | SQL |
|---|---|---|
| Admin (browser, httpOnly cookie) | the whole workspace file, plus the restricted-call file | yes |
| Admin's agent key | the whole workspace file, never the restricted file (a key never inherits admin powers) | yes |
| Member whose card visibility is `all` | the whole workspace file | yes |
| Member limited to their own cards | events of cards they can open (the board's `visibilityClause`), plus call events and segments | no (`403 sql_not_allowed`: free SQL cannot be filtered per card) |
| Agent key | as its user, inside the key's workspace list; a key with **no** workspace list is refused (`key_needs_workspace_list`) | as its user |
| Card worker | its own card's events plus calls linked to its card (`memory_worker_scope='own_card'`, the default); the whole workspace when `memory_worker_scope='workspace'` | only when widened |
| A row the caller may not see | answered as "not found" (404), never "forbidden", so existence does not leak | — |

## Why another workspace cannot leak

- **The file is the wall.** Each workspace has its own SQLite file (`memory/<ws>.db`). Every query — FTS, read,
  context window, SQL — runs on a read-only handle to that one file, chosen by the server from the caller. There is
  no `workspace` column to forget to filter; another workspace's rows are not in the file.
- **ATTACH is refused twice**: as a keyword in the text, and because better-sqlite3 reports `stmt.reader === false`
  for it. It is the only way SQL could open a second file.
- **Restricted calls** live in `<ws>.restricted.db`. Search merges it only for an admin in the browser; SQL never
  opens it.

## Read-only SQL: the layers

1. **Text** (`checkMemorySqlText`): starts with `SELECT` or `WITH` after comments; one statement (a trailing `;` is
   fine); no `ATTACH`, `DETACH`, `PRAGMA`, `VACUUM`, `INSERT`, `UPDATE`, `DELETE`, `REPLACE` (as a statement),
   `CREATE`, `DROP`, `ALTER`, transaction keywords or `RETURNING`; no `load_extension`, `randomblob`, `zeroblob`,
   `readfile`, `writefile`, `edit`, `fts3_tokenizer`, `sqlite_compileoption_*` (quoted names too); no `pragma_*`
   table functions, `sqlite_dbpage`, `dbstat`, `sqlite_stmt`. Comments and string literals are skipped, so a keyword
   inside `'…'` is text. At most 8,000 characters, up to 32 bound params (strings, numbers, nulls).
2. **Plan** (`checkMemorySqlPlan`, on the real file): better-sqlite3 must report `reader` and `readonly`; every
   schema object the text names must be one of `events`, `events_fts`, `calls`, `call_segments`,
   `call_segments_fts`, `call_links`, `digests`, `card_latest`, `sqlite_schema` / `sqlite_master` (so `purges`,
   `purge_grants`, `ingest_cursors` and the FTS shadow tables are refused); the `EXPLAIN` program may only open
   b-trees of those tables in the main database (by root page, so no spelling slips past) and may only call allowed
   functions (by the opcode's own function name).
3. **A separate process** (`memory-sql-runner.mjs`): bare `node`, an empty environment (no secrets), the file opened
   read-only with `query_only` and `trusted_schema = OFF`, killed at **3 s** (`408 timeout`), at most **500 rows**
   and **256 KB** of JSON (`truncated_by: rows | bytes`; a caller's `limit` can only lower the row cap). On Linux the
   child runs under `ulimit -v` (1 GiB, `CC_MEMORY_SQL_VMEM_KB`): SQLite's own `hard_heap_limit` does nothing in
   better-sqlite3's build (memory statistics are compiled off), so the OS limit is what turns a runaway allocation
   into an `out of memory` error inside the child. If the limit cannot be set, the child does not start.
4. **Rate and log**: per caller per minute, 30 SQL queries, 120 searches, 240 reads, 60 schema reads (`429
   rate_limited`). Every call is one `memory_query_log` row in the main database: caller, workspace, kind, a
   SHA-256 of the query text, rows, ms, outcome, code — never the text or the result.

Refusals are `400` with a `code`: `empty`, `too_long`, `not_select`, `multiple_statements`, `forbidden_keyword`,
`forbidden_function`, `forbidden_table`, `not_read_only`, `sql_error`, `bad_params`; `memory_limit` when the child ran
out of memory.

## Untrusted content (boundary 20)

The log holds chat messages, tool output and call transcripts written by people and models. The internal mirror
answers with the whole JSON result inside one `<<<UNTRUSTED-CONTENT source="memory-log" scope="<ws>">>>` frame by
default (`?format=json` gives bare JSON); the MCP tools return `{workspace, untrusted: true, result: <frame>}`. Both
go through `frameAndScan`, so a forged closing marker or sender stamp is neutralised and a suspicious payload is
logged (never blocked). The public `/api/memory/*` JSON is a machine API. See `docs/security/untrusted-content.md`.

## Secrets

The search tools rely on write-time redaction (`redactForLog`, §7): nothing is redacted again on read. They return
no field the store does not already hold redacted, and never the `uid` or file paths.

## Not in this card (follow-ups)

- The chat-bot `memory` tool and the worker prompt block (§8 "Bot tools") — the chat tool resolves its workspace from
  `kbWorkspacesForChat` and needs the person's own chat file.
- Searching a person's chat file (`memory/people/<userId>.db`) — nothing writes it yet.
- `GET /api/memory/status` and the health panel (card 902191).
- `memory_restricted_call_bots` (bots that may read restricted calls).
