# Event-log ingest: what gets written, and how (obj 902181)

Part of the event-log memory redesign (`docs/design/EVENT-LOG-MEMORY.md` §5). The store is
`docs/wiki/Event-Log-Store.md`; this page is the write path that fills it.

## Turning it on

Off by default. `settings.memory_log_enabled = '1'` turns the tick on (no restart needed; env
`CC_MEMORY_LOG_ENABLED=1|0` wins). It runs only on the real host, never on a scratch copy. Nothing
reads the log yet (that is card 902183), so this is §13 step 1, "shadow ingest".

The tick runs every 15 seconds and reads one batch (500 rows) per source, starting from that source's
cursor. A fresh install starts at cursor 0, so the first hours of ticks ARE the backfill.

## What lands where

| Source | Event kinds | File |
|---|---|---|
| `objective_events` (card triggers) | `card.created`, `card.status`, `card.verdict`, `card.pr`, `card.blocked`, `card.needs_secret`, `card.deleted`, `session.end` | the card's workspace |
| `objective_audit` | `card.audit` (actor, pathway, reason) | row's workspace, else the card's |
| `activity_log` | `activity.<event_type>` with `meta.kind`, `decision_id` | row's workspace, else the card's |
| `session_starts` | `session.start` (who or what started it, why) | the card's workspace |
| session transcripts | `session.prompt`, `session.followup` (with the sender stamp), `session.assistant`, `session.tool_call`, `session.tool_result`, `session.warning`, `session.chain_reset`, `session.end` | the card's workspace |
| `delegation_audit` | `approval.grant_created`, `approval.grant_revoked`, `approval.used`, `approval.denied` | row's workspace |
| `full_auto_audit` | `full_auto.changed` | row's workspace |
| `agent_chat_bot_full_access_audit`, `agent_chat_sandbox_audit` | `full_access.changed` (`meta.event` says which) | row's workspace |
| `dev_ops_audit` | `dev_ops.action` | the card's workspace; every workspace when there is no card |
| `session_command_audit` | `session_command` | the workspace the person NAMED (a refused cross-workspace try never reaches the target's file) |
| `secret_access_log` (create / update / delete / rollback / rotate only) | `secret.filled` (name + action, never a value) | the secret's workspace; every workspace for a global secret |
| `routine_runs` (finished), `flow_runs` (finished) | `routine.run`, `flow.run` (output kept as head + tail, 8,000 chars) | the run's workspace |
| `external_check_remediations` | `ci.check` (a failing check on a card's PR) | the card's workspace |
| `chat_deploys`, `dev_ops_deploys` (finished) | `deploy.result` | the chat's workspace; every workspace for a host deploy |
| `setting_changes` | `setting.changed` (key, old → new, via, reason) | the setting's workspace; every workspace for an install setting |
| `agent_chat_messages` | `chat.user`, `chat.assistant`, `chat.tool`, `chat.error` | the person's own file |
| `bot_messages` | `bot.message`, `bot.reply` | the person who started the thread |
| `bot_card_wakes`, `bot_followups` (finished) | `bot.card_wake`, `bot.followup` | the person the bot acted for |

Not here: the `decisions` table itself (card 902190 adds a trigger table for it). The `activity_log`
rows the decision routes already write (`decision_raised`, `decision_question`, `decision_decided`, …)
are logged, with `decision_id` set.

## Who, when, why

Every event the ingest writes must have an actor, a valid time, a known kind and actor type, and a
`raw_ref` pointing at the source row (`table:activity_log#812`, `transcript:<sid>.jsonl@1024`).
`checkIngestEvent` (`ingest/core.ts`) refuses anything else. A reason goes in `meta.reason` when the
source has one, and the asking message's id in `meta.source_message_id` (deploys).

Actor strings follow what the board already writes (`user:3`, `bot:dev`, `agent_key:7:…`,
`state-poller`, a session id) and `actorTypeOf` turns them into `person` / `bot` / `worker` /
`reviewer` / `system` / `external`. A card trigger row has no actor of its own, so it is `board`
(system); the matching `card.audit` row carries the person or bot.

## The workspace wall

The file an event goes to is decided from SERVER data only: the source row's workspace column, or
the card's workspace. Text inside a row cannot pick a file. `appendScopedEvents` (for in-process
hooks) refuses a whole call when any event names a card that lives in another workspace. Chat kinds
can only go to a person's file (the store refuses them anywhere else).

## When a write fails

The rule: the log never breaks the action that produced the row. Ingest runs after the fact, on its
own tick. Two kinds of failure:

- **Deterministic** (the redactor refused a field, a missing field, a wall refusal): that one event
  is dropped, one `memory_ingest_errors` row is written (source, file, uid, short code, never the
  content), and the cursor moves on. The rest of the batch still lands.
- **Storage** (disk full, a lock, a file that cannot be opened): the cursor does NOT move;
  `memory_ingest_cursors.consecutive_failures` and `last_error` show it, and the next tick retries.
  Appends are idempotent on `uid`, so a retry never writes twice.

Status for operators: `memoryIngestStatus()` (`ingest/tick.ts`) returns every source's counters
(rows read, events written, skipped with the last reason, errors, consecutive failures, last error)
and the 50 newest not-stored events. The Health panel (card 902191) reads the same tables.

## Undo and Clear chat

Clearing a chat is not forgetting it. `clearChat` and the undo of an unanswered message
(`agent-chat/engine.ts`) call `noteChatRemoval` (`ingest/chat-hooks.ts`) just before their DELETE:
the rows go to the person's file (same uids the ingester uses) plus one `chat.cleared` /
`chat.undone` event. The hook never throws; a failure is counted on the `chat-hooks` cursor row and
the chat is cleared anyway. Queued messages are never logged (only the delivered copy is).

## Setting changes

`setting_changes` (main DB, append-only) is written by `recordSettingChange` (`lib/setting-changes.ts`)
from the admin settings routes that have no audit table of their own: the reviewer model preference
(`PUT /api/models/reviewer-settings`), the routines kill switch (`PATCH /api/internal/routines/settings`)
and the chat install settings (`PUT /api/agent-chat/settings`). A credential-looking key's values are
stored as `[withheld]`. A new admin settings route without its own audit should call it too.

## Redaction

Both store writers run the hardened write-time redactor (`memory-log/redact.ts`, card 902182): known
secret values and their encodings, token shapes, header and query values, credential-named JSON
fields (replaced whole), emails (local part). It fails closed: an event it cannot clean is not
stored. Tests: `ingest/ingest.test.ts` (a known secret, a bearer token and an `api_key` field never
reach a stored row, the FTS index or the file bytes).
