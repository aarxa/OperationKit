# Memory health and the recall eval (obj 902191)

Two ways to tell whether the event log (`docs/wiki/Event-Log-Store.md`) is healthier than the stale summaries it
replaces: a health view with counts and freshness, and an offline eval that checks search returns the right
source rows and that a note still cites them. Design: `docs/design/EVENT-LOG-MEMORY.md` §16.

## Health view

**Where:** Jobs page → **Memory log health** (global admins), reading `GET /api/memory/status`. Read-only:
nothing on it starts, stops or changes ingest or search. Not behind `memory_tools_enabled`, so an admin can watch
shadow ingest (§13 step 1) before anyone searches the log.

**Counts only.** The route returns numbers, kinds, times and error codes. It never returns an event title or body,
a call title, a company, a speaker or a transcript line, because the log holds client and prospect calls and chat
text. `routes/memory-status.test.ts` seeds placeholder transcript words and fails if any of them appears in the
response. Ingest error MESSAGES are not returned either, only the code before the first `:`.

`GET /api/memory/status?workspace=&window_hours=24&days=14` (`services/memory-log/health.ts`):

| per workspace | from |
|---|---|
| `file` exists + bytes (db + WAL) | `memory/<ws>.db` |
| `events`: total, last `occurred_at`, last write (`recorded_at`) and `write_lag_seconds`, redactions and rows carrying one, truncated bodies, corrections (`supersedes`), counts per kind group, rows and bytes per day written | the workspace file |
| `calls`: total, segments, linked to cards, per meeting type | the workspace file |
| `restricted`: calls, segments, events (`visible: true`) or just `visible: false` | `memory/<ws>.restricted.db`, admin in the browser only |
| `digests`, `purges`, `file_cursors` (per-file `ingest_cursors`) | the workspace file |
| `ingest_errors`: total, in the window, **redaction failures** (`code LIKE 'redaction:%'`), per code, last time | main DB `memory_ingest_errors` rows whose file is `workspace:<ws>` (+ `restricted:<ws>` for the browser admin); `null` when that table does not exist |
| `queries`: total, ok, refused, errors, p95 ms, per kind, per code (search errors) | main DB `memory_query_log` |

| install-wide (`install`, admins only) | from |
|---|---|
| `log_enabled` (`memory_log_enabled`, env `CC_MEMORY_LOG_ENABLED` wins), `tools_enabled` | settings |
| `ingest.sources`: cursor, last moved + lag, rows read, events written, skipped, errors, consecutive failures, last error code, `state` | main DB `memory_ingest_cursors` (transcript files rolled into one `transcripts` row) |
| `ingest.backfill`: how many sources are `advancing` / `idle` (cursor has not moved for 10 min) / `failing` / `not_started` | the same rows; backfill is the ingesters run from cursor 0 (§5) |
| `ingest.unscoped_errors` | errors with no target file, and person-file errors |
| `person_files` count + bytes, `files_without_workspace` | `memory/people/`, the memory folder |

The ingest tables come from card 902181 and are created by `initDb` (`db/schema/memory-ingest.ts`), so on a
current server `ingest.available` is `true`. Until writing to the log is switched on (`memory_log_enabled`), no
source has a cursor: `sources` is empty, every backfill count is 0, and the panel says "No source has been read yet".
Every read still checks the table exists first, so a database without those tables (an older copy opened by a
script) reports `available: false` and `unscoped_errors: null` instead of failing.

**Who sees what** (`memoryHealthAccessForRequest`, `services/memory-log/access.ts`):

| caller | workspaces | restricted counts | install-wide |
|---|---|---|---|
| admin signed in in the browser | every workspace | yes | yes |
| admin with a Bearer JWT | every workspace | no | yes |
| member | the workspaces they are in | no | no |
| agent key, card session, card browser | refused (403; the key guard also marks the route off-surface) | | |

`?workspace=<slug>` narrows to one workspace the caller may already see; naming another is a 403, never an empty
200. Bot-chat (person) files are never counted per workspace.

Not here yet: the note marks (`newer` / `missing` / `uncited` per bot note) need card 902187's `verifyNoteCites`;
the view should add them when that lands.

## Recall eval

`docs/evals/memory-recall/` (README there): a synthetic fixture log (two made-up workspaces, a client call, an
internal call, a restricted prospect call), 14 questions with the source rows each must return and the rows it
must never see, and two derived notes with the mark each line must get. `services/memory-log/recall-eval.ts`
seeds the fixture into a throwaway folder through `appendEvents` / `appendCall`, asks through `searchMemory` as a
named caller (admin, member, a card worker, a member of the other workspace), and grades:

- **recall**: every expected row in the top `top_k`;
- **wall**: no must-not row (another workspace, a restricted call for a member or worker, another card for a worker);
- **regenerated note**: a note line written from the top hit cites the expected row with the expected mark,
  following a `newer` lead once like §10 tells a bot to;
- **derived notes**: each line gets its expected `ok` / `newer` / `missing` / `uncited` mark.

```bash
cd app && npx tsx server/src/scripts/memory-recall-eval.ts      # report; exit 1 on any failure
```

CI: `services/memory-log/recall-eval.test.ts` (unit job) runs the eval, pins the numbers, and proves it fails when
search misses a known event, a restricted call or another card's row leaks, or a note mark changes.

**First finding (2026-12-04):** keyword search ranks the older row first for 4 of the 6 note questions (an old
status above the newer one, "flagged" above "rotated"), so a note written from the top hit alone would be stale.
A recency or supersession boost in search (card 902183's code) would close it.
