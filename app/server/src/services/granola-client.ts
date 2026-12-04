// Granola public API client — https://public-api.granola.ai/v1
// Requires Business/Enterprise plan. Auth via GRANOLA_API_KEY (grn_* prefix).

const BASE_URL = 'https://public-api.granola.ai/v1'

export interface GranolaAttendee {
  name: string
  email: string
}

/**
 * One speaker-attributed line of the transcript. Kept alongside the flattened
 * `transcript_text` because voice-profile extraction needs to know WHICH lines
 * the owner said — flattening first and diarizing later is unrecoverable.
 */
export interface GranolaSegment {
  /**
   * Granola's label for the line: `speaker.attribution` (a name or a label),
   * else the older `speaker.diarization_label`, else the audio track (`microphone` /
   * `speaker`), else 'unknown'.
   */
  speaker: string
  /** True when this line is the note owner speaking (the voice-profile source). */
  is_owner: boolean
  text: string
  /** The audio track: 'microphone' = the note owner, 'speaker' = everyone else (obj 902184). */
  source?: string
  /** ISO start / end of the line, as Granola sends them (obj 902184). Null when absent. */
  start_time?: string | null
  end_time?: string | null
}

/** The calendar event Granola attached to a note (obj 902184). */
export interface GranolaCalendarEvent {
  event_title?: string
  invitees?: Array<{ email?: string; name?: string }>
  organiser?: string
  scheduled_start_time?: string
  scheduled_end_time?: string
}

export interface GranolaTranscript {
  id: string
  title: string
  created_at: string
  updated_at: string
  attendees: GranolaAttendee[]
  transcript_text: string
  /** Speaker-attributed lines, in order. Empty when Granola returned no transcript. */
  segments: GranolaSegment[]
  notes_text: string
  /** The note owner (the person whose microphone track is `microphone`). */
  owner?: { name: string; email: string } | null
  /** Link to the note in Granola. Granola keeps no recording, so this is the only link. */
  web_url?: string | null
  calendar_event?: GranolaCalendarEvent | null
}

// Raw shapes from the Granola API. Checked against the live API on 2026-12-04
// (field names only): each transcript line carries `start_time` / `end_time` as ISO
// strings and `speaker: { source, attribution }`; the note has `summary_text`, not
// `summary`. The old field names are still read as fallbacks.
interface RawTranscriptSegment {
  speaker?: { source?: string; attribution?: string; diarization_label?: string }
  text: string
  start_time?: string
  end_time?: string
}

interface RawNote {
  id: string
  title: string
  web_url?: string
  owner?: { name?: string; email?: string }
  attendees?: Array<{ name?: string; email?: string }>
  calendar_event?: GranolaCalendarEvent | null
  summary?: string
  summary_text?: string
  transcript?: RawTranscriptSegment[]
  created_at?: string
  updated_at?: string
}

interface NotesListResponse {
  notes: RawNote[]
  hasMore: boolean
  cursor?: string
}

/**
 * Resolve the key for a call. Callers that serve a specific content owner MUST
 * pass that owner's key explicitly — the process env is a single global and
 * falling back to it across owners would pull another person's meetings.
 */
function getApiKey(explicit?: string): string {
  const key = explicit || process.env.GRANOLA_API_KEY
  if (!key) {
    throw new Error('GRANOLA_API_KEY is not set — connect Granola on the Content page, or add it in Settings → Secrets')
  }
  return key
}

async function granolaGet<T>(path: string, apiKey?: string): Promise<T> {
  const res = await fetch(`${BASE_URL}${path}`, {
    headers: {
      Authorization: `Bearer ${getApiKey(apiKey)}`,
      'Content-Type': 'application/json',
    },
  })

  if (!res.ok) {
    const body = await res.text().catch(() => '')
    throw new Error(`Granola API error ${res.status} for ${path}: ${body}`)
  }

  return res.json() as Promise<T>
}

// Granola attributes each line by AUDIO TRACK, not by name: `speaker.source` is
// 'microphone' for the note owner's own mic and 'speaker' for system audio (everyone
// else on the call). Verified against 24 live transcripts / 6,296 segments — those are
// the only two values the API emits; 'me' is kept only as a defensive alias.
// Anything we cannot attribute is treated as NOT the owner, so a voice profile is
// never polluted with someone else's phrasing.
const OWNER_SOURCES = new Set(['microphone', 'me'])

function toSegments(raw: RawTranscriptSegment[] | undefined): GranolaSegment[] {
  if (!raw || raw.length === 0) return []
  return raw
    .filter(s => typeof s.text === 'string' && s.text.trim())
    .map(s => {
      const source = (s.speaker?.source || '').toLowerCase()
      const label = s.speaker?.attribution || s.speaker?.diarization_label || s.speaker?.source || ''
      return {
        speaker: label || 'unknown',
        is_owner: OWNER_SOURCES.has(source),
        text: s.text.trim(),
        source: source || undefined,
        start_time: typeof s.start_time === 'string' ? s.start_time : null,
        end_time: typeof s.end_time === 'string' ? s.end_time : null,
      }
    })
}

function joinTranscript(segments: GranolaSegment[]): string {
  if (segments.length === 0) return ''
  return segments.map(s => s.text).join(' ').trim()
}

function normalizeNote(raw: RawNote): GranolaTranscript {
  const attendees: GranolaAttendee[] = []

  // Include owner as first attendee if present
  if (raw.owner?.email) {
    attendees.push({ name: raw.owner.name ?? '', email: raw.owner.email })
  }

  // Merge additional attendees, deduplicating by email
  const seen = new Set(attendees.map(a => a.email))
  for (const a of raw.attendees ?? []) {
    if (a.email && !seen.has(a.email)) {
      seen.add(a.email)
      attendees.push({ name: a.name ?? '', email: a.email })
    }
  }

  const now = new Date().toISOString()
  const segments = toSegments(raw.transcript)
  return {
    id: raw.id,
    title: raw.title ?? '',
    created_at: raw.created_at ?? now,
    updated_at: raw.updated_at ?? raw.created_at ?? now,
    attendees,
    transcript_text: joinTranscript(segments),
    segments,
    notes_text: raw.summary_text ?? raw.summary ?? '',
    owner: raw.owner?.email || raw.owner?.name ? { name: raw.owner?.name ?? '', email: raw.owner?.email ?? '' } : null,
    web_url: typeof raw.web_url === 'string' ? raw.web_url : null,
    calendar_event: raw.calendar_event && typeof raw.calendar_event === 'object' ? raw.calendar_event : null,
  }
}

/**
 * Returns all meetings created or updated after the given date.
 * Handles cursor-based pagination automatically.
 */
export async function listRecentMeetings(since: Date, apiKey?: string): Promise<GranolaTranscript[]> {
  const results: GranolaTranscript[] = []
  const createdAfter = since.toISOString()
  let cursor: string | undefined

  do {
    const qs = new URLSearchParams({ created_after: createdAfter })
    if (cursor) qs.set('cursor', cursor)

    const page = await granolaGet<NotesListResponse>(`/notes?${qs}`, apiKey)

    for (const note of page.notes ?? []) {
      results.push(normalizeNote(note))
    }

    cursor = page.hasMore ? page.cursor : undefined
  } while (cursor)

  return results
}

/**
 * Fetches a single meeting with its full transcript.
 */
export async function getMeeting(id: string, apiKey?: string): Promise<GranolaTranscript> {
  const raw = await granolaGet<RawNote>(`/notes/${id}?include=transcript`, apiKey)
  return normalizeNote(raw)
}

/**
 * Cheapest authenticated call that proves a key works. Returns the owning
 * account's identity so the UI can confirm WHICH Granola account got connected
 * (a pasted key is easy to get wrong, and a silently-wrong account would quietly
 * ingest someone else's meetings).
 */
export async function verifyApiKey(
  apiKey: string
): Promise<{ ok: true; account: string } | { ok: false; error: string }> {
  try {
    const page = await granolaGet<NotesListResponse>('/notes?limit=1', apiKey)
    const owner = page.notes?.[0]?.owner
    return { ok: true, account: owner?.email || owner?.name || '' }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'verification failed' }
  }
}
