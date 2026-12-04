# Decisions and standing rules in the event log (obj 902190)

Part of the event-log memory redesign (`docs/design/EVENT-LOG-MEMORY.md` §5 "decisions" and §10
"Rules and who wrote them"). The store is `docs/wiki/Event-Log-Store.md`, the write path
`docs/wiki/Event-Log-Ingest.md`, search `docs/wiki/Memory-Search.md`.

**The rule this page encodes: the owner's own typed messages and approvals always outrank
instructions a bot writes.** A bot-written rule never overrides something the owner typed himself.
Nothing is deleted to make that true: an old rule stays in the log, and a newer event marks it
superseded.

## What gets written

Same tick, same switch as the rest of the ingest (`settings.memory_log_enabled = '1'`).

| Source | Event kinds | Who it is credited to |
|---|---|---|
| `decision_changes` (new, see below) | `decision.raised` (also when a briefing is rewritten, `meta.update='briefing'`), `decision.decided`, `decision.applied` (outcome, and `meta.delivery` when an answer was delivered to a bot), `decision.withdrawn` | raised: the bot that owns the ask (`agent_slug`), else the worker. Decided: the person in `decided_by` — **owner** when that user is an install admin (the decide route is cookie owner/admin only), else member. Applied / withdrawn: the system. |
| `decision_messages` | `decision.question` (a person asked), `decision.answer` (the bot answered, or a server note with `meta.role='system'`) | question: the person (owner if admin). answer: the bot / the system. |
| `outcome_rules` | `rule.set` when a person saves a standing rule; `rule.retired` when it is removed (second ingester, cursor on `deleted_at`) | the person who clicked (the routes are signed-in-browser only): **owner** when an install admin, else member |
| session transcripts (existing, card 902181) | `session.followup` now also carries `meta.author` / `rank` | only a `VERIFIED … (owner, typed in UI)` stamp is the owner; a relay whose TEXT claims approval is a bot |

Every decision and rule event carries `meta.author` (`owner` / `member` / `bot` / `worker` / `system`),
`meta.author_basis` (why), `meta.rank` (1 / 2 / 3), `meta.scope` (`workspace`, `card:<id>` or
`bot:<slug>`) and a `raw_ref` back to the source row (`table:decisions#41`,
`table:outcome_rules#3`, `transcript:<sid>.jsonl#L12`).

### `decision_changes` (main DB)

`decisions` is edited in place, so polling it misses changes. Two additive triggers on `decisions`
(`AFTER INSERT`, and `AFTER UPDATE` when state, choice, outcome, delivery or the briefing changed)
copy a snapshot of the row into `decision_changes` (`db/schema/decision-changes.ts`, created from
`initDecisionSchema`). The table has no CHECK / FK / NOT NULL a trigger insert could trip, so it can
never fail a decision update, and a no-UPDATE trigger keeps it append-only. A bookkeeping update
(the delivery claim stamps) writes nothing. The first time the table is created it seeds one
`backfill` row per existing decision, so the log fills from cursor 0 with no separate script.

## Rules: `rule.set` and `rule.retired`

New kinds in `MEMORY_EVENT_KINDS` (`shared/memory-log.ts`). A rule has a **subject** (normalized key;
two rules conflict when their subjects match: case, punctuation and spacing do not matter) and a
**scope**. Writers:

- the `outcome_rules` ingester (above);
- `recordRule(db, workspace, input, provenance)` (`services/memory-log/rules.ts`) for in-process hooks
  (a later "save as rule" action, a profile writer). It goes through `appendScopedEvents`, so a
  card-scoped rule for a card in another workspace is refused whole.

### Who wrote it: server data only

`ruleAuthorship(db, provenance)` is the one mapping. Provenance is what the server already holds:
a stamped `MessageSender`, a user id plus "clicked in the browser", a decide-route username, a bot
slug, a session id. Only a VERIFIED owner stamp, a decision an install admin chose, or an install
admin's browser click is `owner`.

The resolver does not trust the stored `meta.author` either: `authorOfRow` re-derives it. Rank 1
needs `actor_type = 'person'` AND `author = 'owner'` AND an owner basis from `OWNER_RULE_BASES`
(`verified_owner_message`, `owner_decision`, `owner_click`). A bot row that claims `owner` is a bot
rule; a person row without an owner basis is a member. A bot citing an owner message is still a bot
rule.

| Author | Rank |
|---|---|
| `owner` | 1 (wins) |
| `member` | 2 |
| `bot`, `worker`, `system` | 3 |

### Which rules are in force: `resolveRuleSet` / `effectiveRules`

For a context (the workspace, plus optionally one card and/or one bot):

1. **Explicit replacement.** A row whose `supersedes` (event id) or `meta.supersedes_uid` names a rule
   replaces it (`rule.set`) or ends it (`rule.retired`) **only when its rank is the same or better**.
   A bot row that points at an owner rule is itself `overruled` and changes nothing.
2. **Same subject, same scope, same rank:** the newest is in force; older ones are `superseded`.
3. **Conflicts across ranks** (same subject, any scope that applies): best rank wins, then the
   narrower scope (card / bot over workspace), then the newest. Every other live rule on that subject
   is `overruled` by it. So a NEWER bot rule never beats an OLDER owner rule.

Rules scoped to another card or bot are not part of the context and are left out. Every row comes
back: in force in `effective`, the rest in `history` with `status` (`superseded`, `overruled`,
`retired`; a retire row is `applied` or `overruled`) and `by_event_id`. Each carries a
`[src: ev <id> · <time>]` cite.

`effectiveRules(workspace, ctx)` opens a read-only handle on `memory/<ws>.db` only, so a rule from
another workspace can never appear.

### Reading them

- `GET /api/memory/rules?workspace=&card=&bot=&subject=&history=0` (people and agent keys; same
  access as memory search, `settings.memory_tools_enabled='1'`). A card rule is included only for a
  card the caller may open (own-cards members: their cards).
- `GET /api/internal/objectives/:id/memory-log/rules` (a card worker, own token; the context is
  its own card; on `CARD_SESSION_ROUTES`; framed as untrusted content unless `?format=json`).
- Memory search: a `rule.set` / `rule.retired` hit carries `rule: {status, by_event_id, author, rank}`.
- The index layer (card 902187) and derived profile notes should call `effectiveRules` /
  `ruleStatusById` rather than re-deciding precedence.

## What this does not do

- No new approval flow and no new UI: it records what the decide route, the Q&A thread, the
  standing-rule buttons and the stamped card messages already capture.
- No "save as rule" button and no owner-confirms-a-bot-rule flow yet (§10 option (b)). Until then the
  owner-ranked rules in the log come from standing outcome rules and from `recordRule` callers.
- Bot `profile.md` lines are not ingested as `rule.set` yet (they are files, not table rows); a
  profile writer can call `recordRule` with `{kind: 'bot', slug}`.
- `vault_path` and the vault decision-capture layout (`lib/vault-layout.ts`) are unchanged; the
  decision log page in the vault (`decisions/decision-log.md`) is still written as before.

Tests: `services/memory-log/rules.test.ts` (the acceptance fixtures),
`services/memory-log/ingest/sources-decisions.test.ts`, `routes/memory.test.ts` (rules block).
