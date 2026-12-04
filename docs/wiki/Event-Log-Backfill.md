# Event-log backfill: history and vault notes (obj 902189)

The event log (`docs/wiki/Event-Log-Store.md`) only knows what happened after ingest was switched on. This
card loads what came before: the board's own history tables, the vault notes bots kept (journal, profile,
open-loops, decision pages) and the meeting notes the Granola poller wrote. It also adds cites to the
existing lines of a bot's memory files (§13 step 4). Design: `docs/design/EVENT-LOG-MEMORY.md` §5
"Backfill", §6 "Vault backfill", §13 step 4. This page is what was built.

**Everything is a dry run unless you pass `--apply`.** Nothing here changes where the knowledge base lives
(`vault_path`), and the import never changes, moves or deletes a note.

## Import: `memory-log-backfill`

```bash
cd app/server
tsx src/scripts/memory-log-backfill.ts --workspace <ws>                     # dry run: counts, sizes, a redacted sample
tsx src/scripts/memory-log-backfill.ts --workspace <ws> --source notes      # one source: history | notes | meetings (repeatable)
tsx src/scripts/memory-log-backfill.ts --workspace <ws> --kb /tmp/vault-copy # read notes from a copy of the knowledge base
tsx src/scripts/memory-log-backfill.ts --workspace <ws> --apply             # write
```

Other flags: `--history-source <ingester>` (repeatable), `--max-rows <n>`, `--sample <n>`, `--json`,
`--granola-api` (look each meeting note up in Granola first; needs `GRANOLA_API_KEY`).

| Source | Reads | Writes (to `memory/<ws>.db` only) |
|---|---|---|
| `history` | every table ingester of obj 902181 (`TABLE_INGESTERS`) from its first row, with a LOCAL cursor | the same events the live tick would write, only those routed to this workspace's file |
| `notes` | `workspaces/<ws>/bots/<slug>/journal.md`, `journal-archive/*.md`, `profile.md`, `open-loops.md`, and `workspaces/<ws>/decisions/*.md` | `note.journal`, `note.profile`, `note.open_loop` (one event per line), `note.decision_doc` (one per page) |
| `meetings` | `workspaces/<ws>/meetings/*.md` | one call per note through `ingestCall` (segments, card links, visibility, redaction) |

Rules:

- **Dry run writes nothing.** No memory file is created, no tick cursor moves, no note is touched. The
  sample lines are passed through the redactor before they are printed.
- **Apply needs the log switched on**: `memory_log_enabled = '1'` (§13 step 1). Meetings also need
  `memory_call_ingest_enabled = '1'`; without it that one source reports `refused` and the rest still run.
- **Idempotent.** Every item has a stable uid and the one writer ignores a uid it already has, so a second
  apply writes zero rows and a later apply adds only a truly new line, file or row.
  - note line: `vault:<ws>:<journal|profile|open_loop>:<bot>:<sha of the line with its cites removed>[:n]`.
    `journal.md` and the archive share one family, so an entry the server rolled into the archive is one
    event; a cite added later (step 4 below) does not make the line new.
  - decision page: `vault:<ws>:decision_doc:<sha of the path>`.
  - meeting: `granola:<granola_id>`, the same uid the live poller uses (so neither side adds it twice),
    else `other:vault-meeting:<sha of the path>`.
  - history: the ingesters' own uids, so the live tick and the backfill never duplicate each other.
- **Provenance** on every note event: `raw_ref = vault:<path>#L<line>`, `meta.path`, `meta.line`,
  `meta.workspace`, `meta.bot`, `meta.mtime` and `meta.dated_by`: `line` (the line's own date), `heading`
  (a dated heading above it), `front_matter`, `file_name`, or `mtime` as the last resort. A meeting's
  header event carries `meta.vault_path`, `meta.transcript_from` and `meta.truncated_source = true` when the
  vault text was used (the poller cut those at 12,000 characters, with no speakers or times).
- **Redacted** by the store's write-time redactor (§7), like every other row.
- **Workspace wall.** The workspace comes from the folder, never from a note: a meeting note whose front
  matter names another workspace is skipped. Card numbers a line names are kept in `meta.card_refs` only
  when the card lives in this workspace; `card_id` stays empty so imported notes never change what the
  derived views read about a card.
- **Left out on purpose** (counted under `skipped`): lines inside the derived open-loops block and the
  server's own cited journal lines (already derived from the log), `decisions/decision-log.md` (rendered
  from the `decisions` table, which the decisions ingester logs), symlinks, files over 2 MB. Session
  transcripts and bot chats are not in `history`: the live tick tails every transcript from byte 0, and
  chats go to person files, never to a workspace file.

## Cite backfill: `memory-cite-backfill` (§13 step 4)

```bash
tsx src/scripts/memory-cite-backfill.ts --workspace <ws> --bot <chat slug>          # dry run: the cite each line would get
tsx src/scripts/memory-cite-backfill.ts --workspace <ws> --bot <chat slug> --apply  # append them
```

For each line of the bot's `journal.md`, `profile.md` and `open-loops.md` in that workspace that has no
`[src: …]` yet, it looks for the event the line is about in that workspace's log (read-only): card numbers,
PR numbers, decision ids and commit shas in the line, within ± 1 day of the line's date (or the dated
heading above it), closest in time wins. Imported `note.*` rows are never a source. Result:
`[src: card #N · ev E · <time>]`, `[src: card #N · <line date>]` when only the card is in the log, or
`[src: none]`.

Apply appends the cite to the line and never deletes or rewrites a word. Before changing a file it saves
the original next to it as `<file>.pre-cite-backfill-<UTC stamp>.bak`; rollback = copy that back. A line
that already has a cite (including `[src: none]`) is skipped, so a second apply changes nothing. Apply is
refused while the workspace's log has no events (every line would become `[src: none]`): run the import
first. Not built yet: the per-bot button on the bot settings panel (the CLI is the door today).

## Tests

`app/server/src/services/memory-log/backfill/backfill.test.ts`, on a temp copy of the synthetic vault in
`app/server/src/__fixtures__/memory-backfill/vault` (made-up notes, placeholder secrets): dry run writes
nothing; apply writes; a second apply writes zero; a new line and a new meeting are the only additions;
rows carry provenance, are redacted and stay in their workspace; the vault files are byte-identical after
the import; the cite backfill proposes, appends with a rollback copy, resolves back to the event, and is
idempotent. The production backfill is an operator step and is not run by the tests or CI.
