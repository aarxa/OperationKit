/**
 * Phone calls → Deepgram → NormalizedCall (obj 902184, §6 "Sources", §12 "Consent").
 *
 * A phone call arrives as an audio link (or the audio itself, base64) plus a
 * STATED consent basis. No consent basis = refused before anything is sent to
 * Deepgram (§12: "Phone-call ingest refuses a call whose intake request does not
 * state a consent basis"). The audio is transcribed by Deepgram's pre-recorded API
 * with diarization and utterances (shape checked live on 2026-12-04 against a public
 * sample, field names only):
 *   results.utterances[{start, end, confidence, channel, transcript, speaker, id}]  (seconds)
 *   metadata{request_id, sha256, created, duration}
 * Key: DEEPGRAM_API_KEY (by name; read from the server env, which the secrets store fills).
 * The audio is never stored: only the transcript and the recording LINK.
 *
 * The uid is decided BEFORE the paid transcription so a re-import is caught first:
 *   phone:<provider>:<provider call id>     when the provider id is given
 *   phone:sha256:<sha256 of the audio bytes> for uploaded audio
 *   phone:url:<sha256 of the audio URL>     otherwise
 */
import crypto from 'crypto'
import type { NormalizedCall } from '../../../../../shared/memory-log.js'

export const DEEPGRAM_LISTEN_URL = 'https://api.deepgram.com/v1/listen'
export const DEEPGRAM_PARAMS = 'model=nova-3&diarize=true&utterances=true&punctuate=true&smart_format=true'
/** Audio sent inline is capped (base64 inside JSON); longer calls go by URL. */
export const PHONE_AUDIO_MAX_BYTES = 25 * 1024 * 1024

export interface PhoneIntake {
  consent_basis: string
  audio_url?: string
  /** base64 audio bytes (≤ 25 MB decoded). */
  audio_base64?: string
  content_type?: string
  provider?: string
  provider_call_id?: string
  title?: string
  started_at?: string
  /** A link to the recording at the provider (defaults to audio_url). */
  recording_url?: string
  attendees?: Array<{ name?: string; email?: string; side?: 'internal' | 'external' }>
  /** Deepgram speaker number → who it is: { "0": { "name": "Pat", "side": "internal" } }. */
  speakers?: Record<string, { name?: string; side?: 'internal' | 'external' }>
  links?: { card_ids?: number[] }
  meeting_type?: string
  visibility?: string
}

export interface DeepgramResponse {
  metadata?: { request_id?: string; sha256?: string; created?: string; duration?: number }
  results?: { utterances?: Array<{ start?: number; end?: number; transcript?: string; speaker?: number; channel?: number }> }
}

export type PhoneValidation =
  | { ok: true; intake: PhoneIntake; uid: string; audio: { url: string } | { bytes: Buffer; contentType: string } }
  | { ok: false; code: string; error: string }

const SLUG_RE = /^[A-Za-z0-9._-]{1,60}$/
const CALL_ID_RE = /^[\x21-\x7e]{1,200}$/
const sha = (b: Buffer | string) => crypto.createHash('sha256').update(b).digest('hex')

export function validatePhoneIntake(body: unknown): PhoneValidation {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { ok: false, code: 'bad_call', error: 'the request must be a JSON object' }
  const b = body as Record<string, unknown>
  const consent = typeof b.consent_basis === 'string' ? b.consent_basis.trim() : ''
  if (!consent) {
    return { ok: false, code: 'consent_required', error: 'consent_basis is required for a phone call: say how the people on the call were told it is recorded (for example "announced at call start").' }
  }
  if (consent.length > 500) return { ok: false, code: 'bad_call', error: 'consent_basis is longer than 500 characters' }
  const provider = typeof b.provider === 'string' && b.provider.trim() ? b.provider.trim().toLowerCase() : null
  if (provider !== null && !SLUG_RE.test(provider)) return { ok: false, code: 'bad_call', error: 'provider must be letters, digits, dot, dash or underscore' }
  const providerId = typeof b.provider_call_id === 'string' && b.provider_call_id.trim() ? b.provider_call_id.trim() : null
  if (providerId !== null && !CALL_ID_RE.test(providerId)) return { ok: false, code: 'bad_call', error: 'provider_call_id must be printable with no spaces' }
  if (providerId && !provider) return { ok: false, code: 'bad_call', error: 'provider is required with provider_call_id' }

  let audio: { url: string } | { bytes: Buffer; contentType: string }
  if (typeof b.audio_url === 'string' && b.audio_url.trim()) {
    let u: URL
    try { u = new URL(b.audio_url.trim()) } catch { return { ok: false, code: 'bad_call', error: 'audio_url is not a URL' } }
    if (u.protocol !== 'https:') return { ok: false, code: 'bad_call', error: 'audio_url must be an https link' }
    audio = { url: u.toString() }
  } else if (typeof b.audio_base64 === 'string' && b.audio_base64) {
    if (b.audio_base64.length > Math.ceil(PHONE_AUDIO_MAX_BYTES / 3) * 4 + 4) return { ok: false, code: 'too_large', error: 'audio_base64 is over 25 MB; send an audio_url instead' }
    const bytes = Buffer.from(b.audio_base64, 'base64')
    if (bytes.length === 0) return { ok: false, code: 'bad_call', error: 'audio_base64 is empty or not base64' }
    const ct = typeof b.content_type === 'string' && /^audio\/[a-z0-9.+-]{1,40}$/i.test(b.content_type) ? b.content_type : 'audio/mpeg'
    audio = { bytes, contentType: ct }
  } else {
    return { ok: false, code: 'bad_call', error: 'audio_url (https) or audio_base64 is required' }
  }
  if (b.started_at !== undefined && (typeof b.started_at !== 'string' || Number.isNaN(Date.parse(b.started_at)))) {
    return { ok: false, code: 'bad_call', error: 'started_at must be an ISO date-time' }
  }
  const uid = providerId
    ? `phone:${provider}:${providerId}`
    : 'bytes' in audio ? `phone:sha256:${sha(audio.bytes)}` : `phone:url:${sha(audio.url)}`
  return { ok: true, intake: { ...(b as unknown as PhoneIntake), consent_basis: consent, provider: provider ?? undefined, provider_call_id: providerId ?? undefined }, uid, audio }
}

type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body: string | Buffer; signal?: AbortSignal }) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>

export class DeepgramError extends Error {
  constructor(public status: number, message: string) { super(message) }
}

/** Transcribe with Deepgram (diarized utterances). The error never carries the response or the key. */
export async function transcribeWithDeepgram(
  audio: { url: string } | { bytes: Buffer; contentType: string },
  apiKey: string,
  fetchImpl: FetchLike = fetch as unknown as FetchLike,
): Promise<DeepgramResponse> {
  if (!apiKey) throw new DeepgramError(503, 'DEEPGRAM_API_KEY is not set on this install (Settings → Secrets)')
  const isUrl = 'url' in audio
  const res = await fetchImpl(`${DEEPGRAM_LISTEN_URL}?${DEEPGRAM_PARAMS}`, {
    method: 'POST',
    headers: { Authorization: `Token ${apiKey}`, 'Content-Type': isUrl ? 'application/json' : audio.contentType },
    body: isUrl ? JSON.stringify({ url: audio.url }) : audio.bytes,
    signal: AbortSignal.timeout(10 * 60_000),
  })
  if (!res.ok) throw new DeepgramError(res.status === 401 || res.status === 403 ? 502 : res.status >= 500 ? 502 : 422, `Deepgram answered ${res.status}`)
  return (await res.json()) as DeepgramResponse
}

/** A Deepgram response + the intake → a NormalizedCall (speaker numbers resolved through `speakers`). */
export function deepgramToCall(resp: DeepgramResponse, intake: PhoneIntake, uid: string, opts: { ingestedBy?: string; audioUrl?: string | null } = {}): NormalizedCall {
  const started = intake.started_at && !Number.isNaN(Date.parse(intake.started_at))
    ? new Date(Date.parse(intake.started_at)).toISOString()
    : resp.metadata?.created && !Number.isNaN(Date.parse(resp.metadata.created)) ? new Date(Date.parse(resp.metadata.created)).toISOString() : new Date().toISOString()
  const t0 = Date.parse(started)
  const at = (sec: unknown) => (typeof sec === 'number' && Number.isFinite(sec) && sec >= 0 ? new Date(t0 + Math.round(sec * 1000)).toISOString() : null)
  const segments = (resp.results?.utterances ?? [])
    .filter(u => typeof u.transcript === 'string' && u.transcript.trim())
    .map((u, i) => {
      const label = typeof u.speaker === 'number' ? `Speaker ${u.speaker}` : 'Speaker'
      const who = typeof u.speaker === 'number' ? intake.speakers?.[String(u.speaker)] : undefined
      return { seq: i, speaker_label: label, speaker: who?.name?.trim() || label, side: who?.side ?? null, start: at(u.start), end: at(u.end), text: String(u.transcript).trim() }
    })
  const duration = typeof resp.metadata?.duration === 'number' ? resp.metadata.duration : null
  const attendees: NonNullable<NormalizedCall['attendees']> = [...(Array.isArray(intake.attendees) ? intake.attendees : [])]
  for (const [n, s] of Object.entries(intake.speakers ?? {})) {
    const name = s?.name?.trim()
    if (name && !attendees.some(a => (a.name ?? '').toLowerCase() === name.toLowerCase())) attendees.push({ name, side: s.side, speaker_labels: [`Speaker ${n}`] })
  }
  return {
    uid,
    source: 'phone',
    title: intake.title?.trim() || `Phone call ${started.slice(0, 16).replace('T', ' ')}`,
    started_at: started,
    ended_at: duration ? new Date(t0 + Math.round(duration * 1000)).toISOString() : null,
    // Passed through as given; ingestCall validates both (and the rules decide the type when they can).
    meeting_type: (intake.meeting_type ?? 'unknown') as NormalizedCall['meeting_type'],
    visibility: intake.visibility as NormalizedCall['visibility'],
    attendees,
    recording_url: intake.recording_url ?? opts.audioUrl ?? null,
    source_url: null,
    consent_basis: intake.consent_basis,
    segments,
    links: intake.links,
    ingested_by: opts.ingestedBy ?? 'phone-intake',
  }
}
