/**
 * Call ingest (obj 902184, EVENT-LOG-MEMORY.md §6): every source (Granola, Supercut,
 * phone via Deepgram, upload) writes a call event plus segment rows with speaker,
 * time, attendees, date, company, meeting type, source and recording link; segment
 * FTS returns the turn and cites the call; a re-import is a duplicate; workspace A's
 * call is invisible from workspace B; transcripts are redacted before they persist;
 * card links never cross a workspace.
 *
 * Every value is SYNTHETIC (src/__fixtures__/calls/README.md). Nothing here is a real
 * credential, person or call.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { fileURLToPath } from 'url'

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-memory-calls-'))
process.env.DB_PATH = path.join(TMP, 'db.sqlite')
process.env.CC_MEMORY_DIR = path.join(TMP, 'memory')
process.env.JWT_SECRET ||= 'test-secret-memory-calls-0123456789'
delete process.env.CC_MEMORY_CALL_INGEST_ENABLED

const FIX = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../__fixtures__/calls')
const fixture = <T = Record<string, unknown>>(name: string): T => JSON.parse(fs.readFileSync(path.join(FIX, name), 'utf8')) as T

const { initDb, getDb } = await import('../../../db/index.js')
const { closeMemoryStore, withMemoryReader, memoryFilePath } = await import('../store.js')
const { searchMemory } = await import('../search.js')
const { clearRegisteredSecretsForTests, registerKnownSecret } = await import('../../secret-redaction.js')
const { getMeeting } = await import('../../granola-client.js')
const classify = await import('./classify.js')
const { ingestCall, validateCallInput, findExistingCall } = await import('./ingest.js')
const { granolaMeetingToCall, granolaWorkspaceFor, logGranolaMeeting } = await import('./granola.js')
const { supercutToCall, fetchSupercutRecording } = await import('./supercut.js')
const { validatePhoneIntake, transcribeWithDeepgram, deepgramToCall } = await import('./phone.js')
const { uploadToCalls, clockToMs } = await import('./upload.js')
const { listUnsortedCalls, unsortedCallPayload } = await import('./intake-store.js')
const { buildCallDirectory } = await import('./directory.js')

const WS_A = 'alpha-calls'
const WS_B = 'beta-calls'
const ALL = { kind: 'all' } as const
const scopeA = { workspace: WS_A, cards: ALL, restricted: false }
const scopeB = { workspace: WS_B, cards: ALL, restricted: false }

function setSetting(key: string, value: string | null): void {
  if (value === null) getDb().prepare('DELETE FROM settings WHERE key = ?').run(key)
  else getDb().prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value)
}

/** The Granola fixture through the REAL client (stubbed HTTP), so the client fix is exercised. */
async function granolaFixtureMeeting() {
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, json: async () => fixture('granola-note.json'), text: async () => '' })))
  try { return await getMeeting('not_fixture0001', 'grn_placeholder_key') } finally { vi.unstubAllGlobals() }
}

function callRow(ws: string, uid: string, file: 'workspace' | 'restricted' = 'workspace') {
  return withMemoryReader({ kind: file, workspace: ws }, db => db.prepare('SELECT * FROM calls WHERE uid = ?').get(uid) as Record<string, unknown> | undefined, undefined)
}
function segmentsOf(ws: string, callId: number) {
  return withMemoryReader({ kind: 'workspace', workspace: ws }, db => db.prepare('SELECT * FROM call_segments WHERE call_id = ? ORDER BY seq').all(callId) as Array<Record<string, unknown>>, [])
}
function headerEvent(ws: string, callId: number) {
  return withMemoryReader({ kind: 'workspace', workspace: ws }, db => db.prepare(`SELECT * FROM events WHERE call_id = ? AND kind = 'call.recorded'`).get(callId) as Record<string, unknown> | undefined, undefined)
}

beforeAll(() => {
  initDb()
  const db = getDb()
  for (const ws of [WS_A, WS_B]) db.prepare('INSERT OR IGNORE INTO workspaces (slug, name) VALUES (?, ?)').run(ws, ws)
  db.prepare(`INSERT INTO users (id, username, password_hash, role, email) VALUES (1, 'admin', 'x', 'admin', 'riley@ourco.example')`).run()
  const card = db.prepare(`INSERT INTO objectives (id, title, workspace, status, created_by) VALUES (?, ?, ?, ?, 1)`)
  card.run(4242, 'Automate propellant inventory report', WS_A, 'working')
  card.run(5151, 'Billing export (workspace B card)', WS_B, 'working')
  card.run(6161, 'Rocketry Co renewal', WS_A, 'queue')
  card.run(6162, 'Rocketry Co old pilot', WS_A, 'done')
})

afterAll(() => {
  closeMemoryStore()
  try { getDb().close() } catch { /* ignore */ }
  fs.rmSync(TMP, { recursive: true, force: true })
})

beforeEach(() => {
  setSetting('memory_call_ingest_enabled', '1')
  setSetting('memory_internal_email_domains', null)
  setSetting('memory_client_domains', null)
  setSetting('memory_call_visibility:client', null)
  clearRegisteredSecretsForTests()
})

// ── Rules ───────────────────────────────────────────────────────────────────

describe('meeting type, company and card refs (rules, no model)', () => {
  const dir = { internalDomains: new Set(['ourco.example']), clientDomains: new Set(['client.example']), clientCompanies: new Set(['acme rockets']), companyNames: new Map([['client.example', 'Client Example Ltd']]) }
  const a = (email: string) => ({ email })

  it('internal when every address is ours, client / prospect / unknown otherwise', () => {
    expect(classify.meetingTypeFor([a('x@ourco.example'), a('y@mail.ourco.example')], dir)).toBe('internal')
    expect(classify.meetingTypeFor([a('x@ourco.example'), a('z@client.example')], dir)).toBe('client')
    expect(classify.meetingTypeFor([a('x@ourco.example'), a('z@new.example')], dir)).toBe('prospect')
    expect(classify.meetingTypeFor([a('x@ourco.example'), a('z@new.example')], dir, 'Acme Rockets')).toBe('client')
    expect(classify.meetingTypeFor([{ name: 'No Address' }], dir)).toBe('unknown')
  })

  it('company = most common external non-free-mail domain, named from contacts', () => {
    expect(classify.companyFor([a('a@ourco.example'), a('b@fastmail.com'), a('c@client.example')], dir)).toEqual({ company: 'Client Example Ltd', company_key: 'client.example' })
    expect(classify.companyFor([a('a@ourco.example'), a('b@new-rockets.example'), a('c@new-rockets.example')], dir)).toEqual({ company: 'New Rockets', company_key: 'new-rockets.example' })
    expect(classify.companyFor([a('b@fastmail.com')], dir)).toEqual({ company: null, company_key: null })
  })

  it('finds card numbers said or typed, not other numbers', () => {
    expect(classify.extractCardRefs('see #4242 and card 5151, obj #777; not 2026 or a&#39; or issue/#88')).toEqual([4242, 5151, 777])
  })

  it('the directory reads internal domains from users and clients from tagged contacts', () => {
    getDb().prepare(`INSERT INTO contacts_index (vault_path, name, email, company, tags, workspace) VALUES ('c/dana.md', 'Dana', 'dana@rocketry.example', 'Rocketry Co', '["client"]', ?)`).run(WS_A)
    const d = buildCallDirectory(getDb(), WS_A)
    expect([...d.internalDomains]).toEqual(['ourco.example'])
    expect(d.clientDomains.has('rocketry.example')).toBe(true)
    expect(d.companyNames.get('rocketry.example')).toBe('Rocketry Co')
    expect(buildCallDirectory(getDb(), WS_B).clientDomains.has('rocketry.example')).toBe(false)
  })
})

// ── Granola ─────────────────────────────────────────────────────────────────

describe('Granola fixture → call event + searchable segments', () => {
  it('the client keeps segment times and attribution (the §6 client fix)', async () => {
    const m = await granolaFixtureMeeting()
    expect(m.segments[0]).toMatchObject({ speaker: 'Riley Ops', is_owner: true, source: 'microphone', start_time: '2026-11-30T16:00:05.000Z', end_time: '2026-11-30T16:00:12.000Z' })
    expect(m.segments[1]).toMatchObject({ speaker: 'speaker', is_owner: false, source: 'speaker' })
    expect(m.web_url).toBe('https://notes.granola.ai/d/fixture0001')
    expect(m.calendar_event?.scheduled_start_time).toBe('2026-11-30T16:00:00.000Z')
    expect(m.notes_text).toContain('propellant')
  })

  it('writes a call with every §6 field and segments with speaker + offset', async () => {
    const call = granolaMeetingToCall(await granolaFixtureMeeting())
    const r = ingestCall(WS_A, call, { ingestedBy: 'granola-poller' })
    expect(r).toMatchObject({ ok: true, outcome: 'ingested', workspace: WS_A })
    if (!r.ok) return
    const row = callRow(WS_A, 'granola:not_fixture0001')!
    expect(row).toMatchObject({
      source: 'granola', title: 'Rocketry Co onboarding kickoff', started_at: '2026-11-30T16:00:00.000Z', ended_at: '2026-11-30T16:45:00.000Z',
      meeting_type: 'client', company: 'Rocketry Co', company_key: 'rocketry.example', source_url: 'https://notes.granola.ai/d/fixture0001',
      recording_url: null, segment_count: 5, visibility: 'workspace', ingested_by: 'granola-poller',
    })
    const attendees = JSON.parse(String(row.attendees)) as Array<{ email?: string; side?: string }>
    expect(attendees.map(x => [x.email, x.side])).toEqual(expect.arrayContaining([['riley@ourco.example', 'internal'], ['dana@rocketry.example', 'external'], ['sam@ourco.example', 'internal']]))
    const segs = segmentsOf(WS_A, r.call.id)
    expect(segs.map(s => s.speaker_label)).toEqual(['Riley Ops', 'speaker', 'Riley Ops', 'speaker', 'Riley Ops'])
    expect(segs.map(s => [s.speaker, s.side, s.start_ms])).toEqual([
      // Two people besides the owner (Dana, Sam), so the system-audio track stays "Other speaker".
      ['Riley Ops', 'internal', 5000], ['Other speaker', 'unknown', 13000], ['Riley Ops', 'internal', 872000], ['Other speaker', 'unknown', 881000], ['Riley Ops', 'internal', 1200000],
    ])
    // The header event (call.recorded) is the "call event".
    expect(headerEvent(WS_A, r.call.id)).toMatchObject({ kind: 'call.recorded', title: 'Rocketry Co onboarding kickoff' })
  })

  it('segment FTS returns the matching turn, its neighbours and a cite to the call', () => {
    const res = searchMemory(scopeA, { q: 'propellant inventory', kinds: 'call.segment' })
    expect(res.hits.length).toBeGreaterThan(0)
    const hit = res.hits[0]
    expect(hit).toMatchObject({ source: 'call_segment', speaker: 'Other speaker', offset: '00:00:13', title: 'Rocketry Co onboarding kickoff' })
    expect(hit.cite).toMatch(/^\[src: call \d+@00:00:13 · 2026-11-30 16:00Z\]$/)
    expect(hit.context?.map(c => c.seq)).toEqual([0, 1, 2, 3])
    expect(hit.context?.find(c => c.hit)?.text).toContain('propellant inventory')
    // A time-range query: only the segment at 14:32 matches "automate" in that call.
    const timed = searchMemory(scopeA, { q: 'automate', kinds: 'call.segment', company: 'rocketry.example' })
    expect(timed.hits.map(h => h.offset)).toEqual(['00:14:32'])
  })

  it('links only cards of the SAME workspace (said in the transcript, or an open card naming the company)', () => {
    const row = callRow(WS_A, 'granola:not_fixture0001')!
    const links = withMemoryReader({ kind: 'workspace', workspace: WS_A }, db => db.prepare(`SELECT card_id FROM call_links WHERE call_id = ? ORDER BY card_id`).all(row.id) as Array<{ card_id: number }>, [])
    // #4242 said in the call (workspace A) + open card 6161 naming "Rocketry Co". 5151 is a WS_B card: dropped. 6162 is done.
    expect(links.map(l => l.card_id)).toEqual([4242, 6161])
  })

  it('redacts transcripts before they persist: email local parts, known secrets (stored row AND FTS)', () => {
    const row = callRow(WS_A, 'granola:not_fixture0001')!
    const texts = segmentsOf(WS_A, Number(row.id)).map(s => String(s.text))
    expect(texts.join('\n')).toContain('[REDACTED:EMAIL]@rocketry.example')
    expect(texts.join('\n')).not.toContain('dana@rocketry.example')
    // Structured attendees keep the real address (§7 step 5).
    expect(String(row.attendees)).toContain('dana@rocketry.example')

    const SECRET = 'zq9PLACEHOLDERsecretVALUE7731xx'
    registerKnownSecret('FIXTURE_VENDOR_KEY', SECRET)
    const r = ingestCall(WS_A, {
      uid: 'other:secret-read-aloud', source: 'other', title: 'Key read aloud', started_at: '2026-12-01T09:00:00Z',
      segments: [{ seq: 0, speaker: 'Riley Ops', text: `the vendor key is ${SECRET} okay` }],
    }, { ingestedBy: 'user:1' })
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(String(segmentsOf(WS_A, r.call.id)[0].text)).toBe('the vendor key is [REDACTED:FIXTURE_VENDOR_KEY] okay')
    expect(searchMemory(scopeA, { q: SECRET }).hits).toEqual([])
    const raw = fs.readFileSync(memoryFilePath(WS_A))
    expect(raw.includes(Buffer.from(SECRET))).toBe(false)
  })

  it('re-importing the same Granola note does not create a second call', async () => {
    const before = withMemoryReader({ kind: 'workspace', workspace: WS_A }, db => (db.prepare('SELECT COUNT(*) AS n FROM calls').get() as { n: number }).n, 0)
    const again = ingestCall(WS_A, granolaMeetingToCall(await granolaFixtureMeeting()), { ingestedBy: 'granola-poller' })
    expect(again).toMatchObject({ ok: true, outcome: 'duplicate' })
    const after = withMemoryReader({ kind: 'workspace', workspace: WS_A }, db => (db.prepare('SELECT COUNT(*) AS n FROM calls').get() as { n: number }).n, 0)
    expect(after).toBe(before)
    const segs = withMemoryReader({ kind: 'workspace', workspace: WS_A }, db => (db.prepare(`SELECT COUNT(*) AS n FROM call_segments s JOIN calls c ON c.id = s.call_id WHERE c.uid = 'granola:not_fixture0001'`).get() as { n: number }).n, 0)
    expect(segs).toBe(5)
  })

  it('a call in workspace A is invisible from workspace B (search, file, dedupe lookup)', () => {
    expect(searchMemory(scopeB, { q: 'propellant' }).hits).toEqual([])
    expect(callRow(WS_B, 'granola:not_fixture0001')).toBeUndefined()
    expect(findExistingCall(WS_B, 'granola:not_fixture0001')).toBeNull()
    expect(fs.existsSync(memoryFilePath(WS_B)) ? withMemoryReader({ kind: 'workspace', workspace: WS_B }, db => (db.prepare('SELECT COUNT(*) AS n FROM call_segments').get() as { n: number }).n, 0) : 0).toBe(0)
  })

  it('the poller sends a meeting it cannot place to the unsorted queue, never a default workspace', async () => {
    const m = await granolaFixtureMeeting()
    const moved = { ...m, id: 'not_fixture_unsorted' }
    expect(granolaWorkspaceFor(getDb(), 'example', false)).toBeNull()
    expect(granolaWorkspaceFor(getDb(), 'not-a-board-ws', true)).toBeNull()
    expect(granolaWorkspaceFor(getDb(), WS_A, true)).toBe(WS_A)
    setSetting('memory_granola_workspace_map', JSON.stringify({ example: WS_B }))
    expect(granolaWorkspaceFor(getDb(), 'example', true)).toBe(WS_B)
    setSetting('memory_granola_workspace_map', null)

    const out = await logGranolaMeeting(getDb(), moved, 'example', false)
    expect(out).toMatchObject({ outcome: 'unsorted', reason: 'classifier_output_invalid' })
    const queued = listUnsortedCalls(getDb())
    expect(queued.map(q => q.uid)).toContain('granola:not_fixture_unsorted')
    const payload = unsortedCallPayload(getDb(), queued[0].id)!
    // Transcript text in the queue is already redacted; only the structured attendees keep the address.
    expect(payload.call.segments.map(s => s.text).join(' ')).not.toContain('dana@rocketry.example')
    expect(payload.call.segments.map(s => s.text).join(' ')).toContain('[REDACTED:EMAIL]@rocketry.example')
    for (const ws of [WS_A, WS_B]) expect(findExistingCall(ws, 'granola:not_fixture_unsorted')).toBeNull()

    setSetting('memory_call_ingest_enabled', '0')
    expect(await logGranolaMeeting(getDb(), { ...m, id: 'not_fixture_off' }, WS_A, true)).toEqual({ outcome: 'off' })
  })
})

// ── Supercut ────────────────────────────────────────────────────────────────

describe('Supercut fixture → call', () => {
  it('fetches with a User-Agent + bearer and maps sentences (seconds) to segments', async () => {
    const calls: Array<{ url: string; headers: Record<string, string> }> = []
    const fakeFetch = async (url: string, init?: { headers?: Record<string, string> }) => {
      calls.push({ url, headers: init?.headers ?? {} })
      const data = url.endsWith('/transcript') ? fixture('supercut-transcript.json') : fixture('supercut-recording.json')
      return { ok: true, status: 200, json: async () => ({ data }) }
    }
    const { recording, transcript } = await fetchSupercutRecording('sc_fixture0001', 'sk_u_placeholder', fakeFetch)
    expect(calls.map(c => c.url)).toEqual(['https://api.supercut.ai/v1/recordings/sc_fixture0001', 'https://api.supercut.ai/v1/recordings/sc_fixture0001/transcript'])
    expect(calls[0].headers['User-Agent']).toBeTruthy()
    expect(calls[0].headers.Authorization).toBe('Bearer sk_u_placeholder')
    await expect(fetchSupercutRecording('../x', 'k', fakeFetch)).rejects.toThrow(/recording id/)

    const r = ingestCall(WS_A, supercutToCall(recording, transcript), { ingestedBy: 'supercut-import:user:1' })
    expect(r).toMatchObject({ ok: true, outcome: 'ingested' })
    const row = callRow(WS_A, 'supercut:sc_fixture0001')!
    expect(row).toMatchObject({ source: 'supercut', recording_url: 'https://app.supercut.ai/v/sc_fixture0001', started_at: '2026-12-01T10:00:00.000Z', ended_at: '2026-12-01T10:01:35.000Z', segment_count: 3 })
    const segs = segmentsOf(WS_A, Number(row.id))
    expect(segs.map(s => [s.speaker, s.speaker_label, s.start_ms])).toEqual([['Riley Ops', 'supercut:unattributed', 400], ['Riley Ops', 'supercut:unattributed', 4500], ['Riley Ops', 'supercut:unattributed', 61000]])
    const hit = searchMemory(scopeA, { q: 'tarmac inspection' }).hits[0]
    expect(hit.cite).toMatch(/@00:01:01 · 2026-12-01 10:00Z\]$/)
    expect(ingestCall(WS_A, supercutToCall(recording, transcript), { ingestedBy: 'x' })).toMatchObject({ ok: true, outcome: 'duplicate' })
  })
})

// ── Phone (Deepgram) ────────────────────────────────────────────────────────

describe('phone call → Deepgram → call (consent required)', () => {
  it('refuses a phone call with no consent basis before anything is sent', () => {
    expect(validatePhoneIntake({ audio_url: 'https://audio.example/c.mp3' })).toMatchObject({ ok: false, code: 'consent_required' })
    expect(validatePhoneIntake({ audio_url: 'http://audio.example/c.mp3', consent_basis: 'x' })).toMatchObject({ ok: false })
    const v = validatePhoneIntake({ audio_url: 'https://audio.example/c.mp3', consent_basis: 'announced at call start', provider: 'TestPhone', provider_call_id: 'CA123' })
    expect(v).toMatchObject({ ok: true, uid: 'phone:testphone:CA123' })
    const bytes = validatePhoneIntake({ audio_base64: Buffer.from('fake audio').toString('base64'), consent_basis: 'ok' })
    expect(bytes.ok && bytes.uid).toMatch(/^phone:sha256:[0-9a-f]{64}$/)
  })

  it('sends diarize + utterances to Deepgram with the key as a Token header', async () => {
    let seen: { url: string; headers: Record<string, string>; body: unknown } | null = null
    const resp = await transcribeWithDeepgram({ url: 'https://audio.example/c.mp3' }, 'dg_placeholder', async (url, init) => {
      seen = { url, headers: init.headers, body: init.body }
      return { ok: true, status: 200, json: async () => fixture('deepgram-response.json') }
    })
    expect(seen!.url).toMatch(/^https:\/\/api\.deepgram\.com\/v1\/listen\?.*diarize=true.*utterances=true/)
    expect(seen!.headers.Authorization).toBe('Token dg_placeholder')
    expect(JSON.parse(String(seen!.body))).toEqual({ url: 'https://audio.example/c.mp3' })
    expect(resp.results?.utterances).toHaveLength(3)
    await expect(transcribeWithDeepgram({ url: 'https://a.example/x' }, '', async () => { throw new Error('not called') })).rejects.toThrow(/DEEPGRAM_API_KEY/)
  })

  it('maps utterances to speaker turns with times, keeps the consent basis and the recording link', () => {
    const v = validatePhoneIntake({
      audio_url: 'https://audio.example/c.mp3', consent_basis: 'announced at call start', provider: 'testphone', provider_call_id: 'CA123',
      started_at: '2026-12-02T09:00:00Z', title: 'Hovercraft quote call',
      attendees: [{ name: 'Pat Pilot', email: 'pat@hover.example' }, { name: 'Riley Ops', email: 'riley@ourco.example' }],
      speakers: { 0: { name: 'Riley Ops' }, 1: { name: 'Pat Pilot' } },
    })
    if (!v.ok) throw new Error(v.error)
    const call = deepgramToCall(fixture('deepgram-response.json'), v.intake, v.uid, { audioUrl: 'https://audio.example/c.mp3', ingestedBy: 'intake-token:1' })
    const r = ingestCall(WS_A, call, { ingestedBy: 'intake-token:1' })
    expect(r).toMatchObject({ ok: true, outcome: 'ingested' })
    const row = callRow(WS_A, 'phone:testphone:CA123')!
    expect(row).toMatchObject({ source: 'phone', consent_basis: 'announced at call start', recording_url: 'https://audio.example/c.mp3', meeting_type: 'prospect', company: 'Hover', company_key: 'hover.example', ended_at: '2026-12-02T09:03:02.500Z' })
    const segs = segmentsOf(WS_A, Number(row.id))
    expect(segs.map(s => [s.speaker, s.speaker_label, s.side, s.start_ms])).toEqual([
      ['Riley Ops', 'Speaker 0', 'internal', 500], ['Pat Pilot', 'Speaker 1', 'external', 4200], ['Riley Ops', 'Speaker 0', 'internal', 125000],
    ])
    expect(searchMemory(scopeA, { q: 'hovercraft skirts' }).hits[0]).toMatchObject({ offset: '00:02:05', speaker: 'Riley Ops' })
    expect(ingestCall(WS_A, call, { ingestedBy: 'intake-token:1' })).toMatchObject({ outcome: 'duplicate' })
  })
})

// ── Upload ──────────────────────────────────────────────────────────────────

describe('uploaded transcript file → call', () => {
  it('reads a .vtt with voice tags into timed segments; the same file again is a duplicate', () => {
    expect(clockToMs('1:02:03')).toBe(3723000)
    expect(clockToMs('02:03')).toBe(123000)
    const buf = fs.readFileSync(path.join(FIX, 'team-sync.vtt'))
    const [call] = uploadToCalls('team-sync.vtt', buf, {
      title: 'Lighthouse sync', started_at: '2026-12-03T08:00:00Z',
      attendees: [{ name: 'Riley Ops', email: 'riley@ourco.example' }, { name: 'Sam Build', email: 'sam@ourco.example' }],
    }, { ingestedBy: 'user:1' })
    expect(call.uid).toMatch(/^upload:[0-9a-f]{64}$/)
    const r = ingestCall(WS_A, call, { ingestedBy: 'user:1' })
    expect(r).toMatchObject({ ok: true, outcome: 'ingested', call: { meeting_type: 'internal' } })
    if (!r.ok) return
    const segs = segmentsOf(WS_A, r.call.id)
    expect(segs.map(s => [s.speaker, s.side, s.start_ms])).toEqual([['Riley Ops', 'internal', 1000], ['Sam Build', 'internal', 6000], ['Riley Ops', 'internal', 90000]])
    expect(r.call.card_ids).toEqual([4242])
    const [again] = uploadToCalls('renamed.vtt', buf, { started_at: '2026-12-03T08:00:00Z' })
    expect(ingestCall(WS_A, again, { ingestedBy: 'user:1' })).toMatchObject({ outcome: 'duplicate' })
  })
})

// ── Validation, switches, visibility ────────────────────────────────────────

describe('ingest guards', () => {
  const minimal = (uid: string, extra: Record<string, unknown> = {}) => ({ uid, source: 'other', title: 't', started_at: '2026-12-01T00:00:00Z', segments: [{ text: 'hello there' }], ...extra })

  it('refuses everything while call ingest is off (no row = off)', () => {
    setSetting('memory_call_ingest_enabled', null)
    expect(ingestCall(WS_A, minimal('other:off'), { ingestedBy: 'x' })).toMatchObject({ ok: false, status: 403, code: 'call_ingest_disabled' })
  })

  it('validates untrusted calls', () => {
    expect(validateCallInput(minimal('granola:x'))).toMatchObject({ ok: false, error: expect.stringMatching(/must start with "other:"/) })
    expect(validateCallInput(minimal('other:has space'))).toMatchObject({ ok: false })
    expect(validateCallInput(minimal('other:x', { segments: [] }))).toMatchObject({ ok: false })
    expect(validateCallInput(minimal('other:x', { recording_url: 'javascript:alert(1)' }))).toMatchObject({ ok: false, error: expect.stringMatching(/http/) })
    expect(validateCallInput(minimal('other:x', { meeting_type: 'vip' }))).toMatchObject({ ok: false })
    expect(validateCallInput(minimal('other:x', { segments: [{ seq: 1, text: 'a' }, { seq: 1, text: 'b' }] }))).toMatchObject({ ok: false, error: expect.stringMatching(/repeated/) })
    const ok = validateCallInput(minimal('other:x', { segments: [{ text: 'a', start_ms: 1500 }], retention: 'forever', ingested_by: 'spoofed' }))
    expect(ok.ok && ok.call.segments[0].start).toBe('2026-12-01T00:00:01.500Z')
    expect(ok.ok && ok.call.ingested_by).toBe('unset')
    expect(ingestCall('no-such-ws', minimal('other:x'), { ingestedBy: 'x' })).toMatchObject({ ok: false, status: 404 })
    expect(ingestCall('../escape', minimal('other:x'), { ingestedBy: 'x' })).toMatchObject({ ok: false, status: 400 })
  })

  it('a caller can tighten visibility but never loosen the workspace setting; a restricted call is still deduped', () => {
    setSetting('memory_call_visibility:client', 'restricted')
    setSetting('memory_client_domains', 'vip.example')
    const r = ingestCall(WS_A, minimal('other:vip-call', { visibility: 'workspace', attendees: [{ email: 'a@ourco.example' }, { email: 'b@vip.example' }] }), { ingestedBy: 'x' })
    expect(r).toMatchObject({ ok: true, outcome: 'ingested', call: { file: 'restricted', meeting_type: 'client', visibility: 'restricted' } })
    expect(r.ok && r.call.ref).toMatch(/^call r\d+$/)
    expect(callRow(WS_A, 'other:vip-call')).toBeUndefined()
    expect(callRow(WS_A, 'other:vip-call', 'restricted')).toMatchObject({ visibility: 'restricted' })
    expect(searchMemory(scopeA, { q: 'hello' }).hits.filter(h => h.title === 't' && h.file === 'restricted')).toEqual([])
    // The same uid again (even asking for workspace visibility after the setting is cleared) is a duplicate.
    setSetting('memory_call_visibility:client', null)
    expect(ingestCall(WS_A, minimal('other:vip-call', { attendees: [{ email: 'b@vip.example' }] }), { ingestedBy: 'x' })).toMatchObject({ outcome: 'duplicate', call: { file: 'restricted' } })
    // An internal call asking for restricted is restricted.
    expect(ingestCall(WS_A, minimal('other:tight', { visibility: 'restricted' }), { ingestedBy: 'x' })).toMatchObject({ call: { file: 'restricted' } })
  })
})
