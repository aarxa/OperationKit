# Synthetic call fixtures (obj 902184)

Every file here is INVENTED for tests: the people, companies, words and ids do not
exist. Domains use the reserved `.example` TLD. No real client, prospect or team call
content may ever be added here (card 902184 constraint; §12 of
docs/design/EVENT-LOG-MEMORY.md).

| File | Shape |
|---|---|
| `granola-note.json` | Granola `GET /v1/notes/:id?include=transcript` (field names checked live 2026-12-04) |
| `supercut-recording.json`, `supercut-transcript.json` | Supercut `GET /v1/recordings/:id` and `/transcript` `data` objects |
| `deepgram-response.json` | Deepgram pre-recorded `POST /v1/listen?diarize=true&utterances=true` |
| `team-sync.vtt` | a WebVTT caption file with `<v Name>` voice tags |
