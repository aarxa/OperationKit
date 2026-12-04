# Calls in the event log — Granola, Supercut, phone, uploads (obj 902184)

Meetings and phone calls are first-class events in the permanent event log (`docs/wiki/Event-Log-Store.md`):
internal team meetings, client meetings and prospect meetings. Each call is stored once, in its workspace's
memory file, as a `calls` row (metadata), one `call_segments` row per spoken turn (speaker + time), its card
links, and a `call.recorded` header event. Every turn is searchable on its own (`docs/wiki/Memory-Search.md`).
The design is `docs/design/EVENT-LOG-MEMORY.md` §6; this page is what was built.

**Off by default.** Nothing is written until `settings.memory_call_ingest_enabled = '1'` (env
`CC_MEMORY_CALL_INGEST_ENABLED` wins). Off = every write door answers `403 call_ingest_disabled`, and the
Granola poller skips the log (its vault notes are unchanged). Reading calls needs `memory_tools_enabled` as
for all memory reads. No live production ingest ran as part of this card.

## What is stored per call

| Field | From |
|---|---|
| `source` | `granola`, `supercut`, `phone`, `upload`, `other` |
| `uid` | `granola:<note id>`, `supercut:<recording id>`, `phone:<provider>:<call id>` (or `phone:sha256:<audio hash>`, `phone:url:<url hash>`), `upload:<file sha256>[:n]` — the dedupe key |
| `title`, `started_at`, `ended_at` | the source |
| `attendees` | `[{name, email, side: internal|external, speaker_labels}]`, full addresses (not redacted, so the rules and "forget a person" can see them) |
| `meeting_type` | `internal` / `client` / `prospect` / `unknown`, by rules (below) |
| `company`, `company_key` | the most common external email domain (free-mail domains never name a company), named from contacts |
| `recording_url` | a LINK only; media is never copied (Granola keeps no recording: empty, and `source_url` is the note link) |
| `consent_basis` | as the source states it; required for phone calls |
| `visibility` | `workspace`, or `restricted` (then every row goes to `<ws>.restricted.db`) |
| segments | `seq`, `speaker` (resolved name), `speaker_label` (the source's raw label), `side`, `start_ms`/`end_ms` from the call start, `text` (redacted) |

## Ways in

All of them build one `NormalizedCall` and go through `ingestCall` (`services/memory-log/calls/ingest.ts`):
validation of untrusted input, the rules, same-workspace card links, dedupe, then `appendCall` (the only
writer), which redacts every transcript string before the INSERT (`services/memory-log/redact.ts`: secrets,
tokens, card numbers, and the name part of email addresses).

| Door | Who | Notes |
|---|---|---|
| `POST /api/memory/calls` | an `mci_` intake token (`X-Intake-Token`, `Authorization: Bearer mci_…` or `?token=`), or a member signed in in the browser (`workspace` in the body) | a `NormalizedCall` as JSON; segment times as ISO `start`/`end` or ms offsets `start_ms`/`end_ms` |
| `POST /api/memory/calls/upload` | same | multipart `file` (`.vtt .srt .txt .docx .md .json`, ≤ 10 MB) + optional `title`, `started_at`, `attendees` (JSON), `recording_url`, `consent_basis`, `meeting_type`, `visibility`, `card_ids` (JSON). Readers: `services/kb-wiki/conversations.ts` |
| `POST /api/memory/calls/phone` | same | `{audio_url (https) \| audio_base64 ≤ 25 MB, consent_basis, provider?, provider_call_id?, started_at?, title?, attendees?, speakers: {"0": {name, side}}, recording_url?}` → Deepgram (`DEEPGRAM_API_KEY`) with diarization + utterances. No `consent_basis` = 400 `consent_required` before anything is sent. A re-import is caught BEFORE the paid transcription |
| `POST /api/memory/calls/supercut` | an admin in the browser | `{workspace, recording_id}`; pulls with the install's `SUPERCUT_API_TOKEN` (it is one person's account, so not open to members or tokens) |
| Granola poller (`scripts/granola-ingest.ts`) | the host cron | after the vault note, `logGranolaMeeting` writes the call. Workspace: the classifier's when it is a real board workspace (or mapped by `memory_granola_workspace_map`, JSON `{classifier name: board slug}`); otherwise the **unsorted queue** — never a default workspace (the vault note keeps its own `'example'` fallback) |

Agent keys and card sessions cannot write calls (403); use an intake token. A token writes only to its own
workspace (`workspace` in the body that differs = 403 `workspace_fixed_by_token`). 60 writes a minute per
token or person.

**Intake tokens** (`memory_call_intake_tokens`): made and revoked by an admin in the browser
(`POST /api/memory/call-intake/tokens {workspace, name}` → the token once; `DELETE …/tokens/:id`); stored as a
sha256 hash. **Unsorted queue** (`memory_call_inbox`, redacted text, in `SCRUBBED_TABLES`): `GET
/api/memory/calls-unsorted`, `POST /api/memory/calls-unsorted/:id/assign {workspace}` or `/dismiss`, admin in
the browser. UI: Context → **Calls** (`/knowledge/calls`): the list, "Add a transcript", and for admins the
tokens and the queue. `GET /api/memory/calls?workspace=` lists calls (no transcript).

## Sources as checked (field names only, 2026-12-04)

- **Granola** `GET /v1/notes/:id?include=transcript`: `transcript[{text, start_time, end_time, speaker{source,
  attribution}}]`, `web_url`, `owner`, `attendees`, `calendar_event{event_title, invitees, organiser,
  scheduled_start_time, scheduled_end_time}`, `summary_text`. The client (`services/granola-client.ts`) now reads
  `attribution` (it read `diarization_label`, which is not sent), keeps each line's times, the note link, the
  calendar event and `summary_text`. `microphone` = the note owner (side internal); the other track takes the
  attribution when it names someone, else the only other attendee, else "Other speaker".
- **Supercut** `https://api.supercut.ai/v1/recordings/:id` and `/transcript`: `sentences[{text, start, end}]` in
  SECONDS, with **no speaker labels**. Each sentence is attributed to the recording owner with
  `speaker_label = supercut:unattributed`, so nobody reads it as diarization. The API needs an explicit
  `User-Agent` (Cloudflare). Personal tokens work for reads.
- **Deepgram** `POST https://api.deepgram.com/v1/listen?model=nova-3&diarize=true&utterances=true…`:
  `results.utterances[{start, end, transcript, speaker}]` (seconds), `metadata{created, duration}`. Speaker
  numbers become `Speaker 0`, `Speaker 1`… unless the request names them in `speakers`.

## Rules (no model)

- **Meeting type** (`calls/classify.ts`): every attendee with an address on the install's domains → internal;
  an external domain (or company) that is a known client → client; any other external address → prospect; no
  address at all → unknown (then a type the caller gave is kept). Install domains: `memory_internal_email_domains`
  (comma list), else the domains of users' emails. Clients: `memory_client_domains` / `memory_client_domains:<ws>`,
  plus contacts tagged `client`/`customer`. (Loops are not read: a loop's party has no domain, and reading loops
  rewrites loop files.)
- **Visibility**: the stricter of the caller's ask and `memory_call_visibility[:<ws>]:<type>` (`workspace` default,
  or `restricted`). A caller can tighten privacy, never loosen it. The access and retention rules on top of that
  tag are card 902185 (§12).
- **Card links**: card numbers said or typed in the title or transcript (`#902150`, `card 902150`, `obj 902150`),
  open cards whose title names the company (≤ 5), and `links.card_ids` the caller gave — **only cards of the same
  workspace**. A card elsewhere is dropped exactly like a card that does not exist (counted in `dropped_links`), so
  nothing about another workspace leaks.
- **Dedupe**: the uid is checked in BOTH the workspace file and the restricted file before writing; a repeat
  returns `outcome: 'duplicate'` with the existing call and writes nothing. Calls are fixed at ingest.

## Segment search

`memory_search` (and `GET /api/memory/search`) returns a call segment as its own hit: the speaker, the offset
(`00:14:32`), the call title and company, a cite `[src: call 42@00:14:32 · 2026-12-02 15:00Z]`, and since this
card a `context` list with the two turns before and after it (the hit marked). `company=` narrows to calls of one
company; `call=` to one call; `memory_read {call_id, from, to}` reads a time range.

## Tests

`services/memory-log/calls/calls.test.ts` (each source end to end from synthetic fixtures in
`src/__fixtures__/calls/`, rules, redaction in rows + FTS + raw file bytes, dedupe, workspace wall, restricted
routing, unsorted queue, switch off) and `routes/memory-calls.test.ts` (who may write where, tokens, upload,
phone consent + pre-transcription dedupe, list, search across the wall). Client: `components/calls/CallsPage.test.tsx`.
Fixtures are invented; never add real call content.
