# Index layer over the event log: entities and digests (obj 902186)

Part of the event-log memory redesign (`docs/design/EVENT-LOG-MEMORY.md` §9). The store is
`docs/wiki/Event-Log-Store.md`, the write path `docs/wiki/Event-Log-Ingest.md`, search
`docs/wiki/Memory-Search.md`, rules `docs/wiki/Event-Log-Rules.md`.

**The index is derived from the log. It is never a second source of truth.** Everything in it is
computed from `events`, `calls`, `call_segments` and `call_links` of ONE memory file, with no model
call. It can be dropped at any time and rebuilt; when it disagrees with the log, the log wins and
the index is regenerated.

## What it holds

Inside each workspace file (`memory/<ws>.db`) and each restricted file (`memory/<ws>.restricted.db`).
Person (chat) files are not indexed.

| Table / view | One row per | Columns that matter |
|---|---|---|
| `entity_refs` (schema v2) | pointer from an entity to one event OR one call segment | `entity_kind`, `entity_key`, `event_id` (0 = none), `segment_id` (0 = none), `call_id`, `at`, `role`, `label` |
| `entities` (view) | entity | `label` (latest), `refs`, `first_at`, `last_at` |
| `digests` (schema v1 table, now filled) | version of a session / card / call / day summary | `summary` (≤ 600 chars), `cites` (JSON `[{kind:'event'|'segment', id}]`), `through_event_id`, `superseded_by` |
| `index_cursors` (schema v2) | cursor | `version`, `events`, `segments`, `links`, `purges` |

### Entity kinds and keys

| Kind | Key | Taken from |
|---|---|---|
| `person` | lowercased email, `user:<id>`, or `name:<lowercased name>` | `actor` of a `person` event (role `actor`); call attendees (role `attendee`, on the `call.recorded` event); each speaker turn (role `speaker`, a segment; a bare `Speaker 1` label resolves through the attendee's `speaker_labels`). Bots and workers are not people. |
| `company` | the call's `company_key` | the `call.recorded` event; a later `recompany` link replaces it |
| `decision` | decision id | `events.decision_id` (label = the `decision.raised` title) |
| `rule` | the rule's subject key (`ruleSubjectKey`) | `rule.set` / `rule.retired` (a retire with no text joins the rule it ends). Which rule is in force is NOT decided here: ask `effectiveRules` (`services/memory-log/rules.ts`). |
| `card` | card id | `events.card_id` (role `subject`) and `#123` mentions in title/body (role `mention`; not `PR #`, `issue #`, `&#…;`, `abc#1`) |
| `pr` | PR number | `meta.pr_number` (role `subject`) and `PR 12` / `PR #12` / `pull request #12` / `/pull/12` mentions |

### Digests

Deterministic text. **Every sentence ends with a `[src: …]` cite** in the format of
`shared/memory-cite.ts`, and `cites` lists every event / segment id the summary rests on. Text taken
from events is flattened to one line and any `[src:` inside it is defused, so an event cannot plant
a fake cite.

| Scope | Key | When it exists | Says |
|---|---|---|---|
| `session` | session id | the session has a `session.end` | brief's first line, how it ended (turns, top tools), the PR linked during it, the worker's summary |
| `card` | card id | the card has any event | title, current status, PR, AI review, sessions + last summary, the last two decisions, linked calls |
| `call` | call id (`r12` = restricted file) | the call exists | title/date/type/company, people, turns and length, up to two "agreed / next step / follow-up" turns quoted with `call N@hh:mm:ss` |
| `day` | `YYYY-MM-DD` (UTC) | any event that day | counts by kind group, the busiest cards (with status), calls, decisions decided |

A changed digest is a NEW row; the old row keeps its text and points at the new one
(`superseded_by`). At most one current digest per scope key (`digests_current` unique index).

Digests are not appended to the log as `digest.*` events (§9 proposed that): the log would then
hold derived text, and a rebuild could not tell its own output from a source.

## How it stays in step with the log (`services/memory-log/index-layer.ts`)

| Function | What it does |
|---|---|
| `refreshIndex(file, {limit})` | reads up to 5,000 events after the cursor, adds their pointers, recomputes the digests of every session / card / call / day they touched; `more: true` = call again. A call that gained segments or links has its call pointers replaced as a set. |
| `rebuildIndex(file)` | drops `entity_refs`, `digests` and `index_cursors` and recomputes everything, in ONE transaction (a reader sees the old or the new index, never half) |
| `checkIndex(file)` | recomputes the whole index in memory on a read-only handle and lists every difference: missing / extra / changed pointers, missing / extra / edited digests, any digest citing a row the log no longer has, events not read yet |
| `reconcileIndex(file)` | `checkIndex`, then `rebuildIndex` when anything differs — the log wins |
| `refreshAllIndexes()` | `refreshIndex` on every workspace and restricted file in `memory/` |

`refreshIndex` turns itself into a rebuild (`reason`) when extending the stored index could be
wrong: `version` (the extractor changed, `INDEX_VERSION`), `purge` (a `purges` row was recorded since
— pointers and digests may name removed rows), `log_behind_cursor` (a restored, shorter file), or
`no_cursor` (index rows with no cursor).

**Switch.** The ingest tick runs `refreshAllIndexes()` after each ingest pass only when
`settings.memory_index_enabled = '1'` (env `CC_MEMORY_INDEX_ENABLED` wins). No row = off. The
ingest switch `memory_log_enabled` must be on too (the tick returns before it otherwise).

**Writer wall.** `withIndexWriter` (`store.ts`) hands out the write handle of an EXISTING file (a
refresh never creates a file). `memory-log-writer.guard.test.ts` fails when any file other than
`index-layer.ts` writes `entity_refs` / `digests` / `index_cursors` or takes that handle; the log
tables stay `appendEvents` / `appendCall` only.

**Workspace wall.** Every call names ONE file and the handle sees only that file, so a rebuild of
workspace A cannot read a row of workspace B (proved with the same card number in both files).

## Reading it

| Door | What |
|---|---|
| `GET /api/memory/entities?kind=&q=&limit=` | one row per entity (the `entities` view). Whole-file callers only (`index_list_not_allowed` otherwise). |
| `GET /api/memory/entities/:kind/:key?limit=&cursor=` | every pointer to one entity the caller may see, newest first, with the event or segment it names and its `cite` |
| `GET /api/memory/digests/:scope/:key?history=1` | the current digest (+ superseded ones) with `cites` as `ev N` / `segment N` refs |
| `/api/internal/objectives/:id/memory-log/entities/:kind/:key`, `…/digests/(card|session|call)/:key` | the card worker's mirror (own token, on `CARD_SESSION_ROUTES`, framed as boundary 20) |
| `POST /api/memory/sql` | `entity_refs` and `entities` are readable objects; join back to `events` |

Same "who may search" table as memory search: a worker sees pointers on its own card's events and
its linked calls; a member limited to their own cards sees those cards and calls; listing every
entity and day digests need a whole-file caller; restricted-file digests (`call/r12`) need an admin
in the browser. A pointer whose row is gone is dropped from the answer.

## Operator commands

```bash
tsx src/scripts/memory-index.ts --workspace operationkit             # check (exit 1 when it disagrees with the log)
tsx src/scripts/memory-index.ts --workspace operationkit --rebuild   # drop and recompute
tsx src/scripts/memory-index.ts --all --reconcile                    # every file: rebuild where it disagrees
```

## Not in this card

- Model-written card and call digests (§9 suggests the cheapest model; this ships the deterministic
  version only — `digests.model` stays NULL).
- A chat-bot / MCP tool over the index and a worker prompt block (the memory search follow-up).
- Purge integration: card 902185's purge should also delete the index rows citing what it removes;
  until then the next refresh sees the `purges` row and rebuilds.

Tests: `services/memory-log/index-layer.test.ts` (fixture log → exact ids, idempotent rebuilds,
workspace isolation, the log is authoritative), `routes/memory.test.ts` ("index routes").
