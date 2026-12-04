/**
 * Supercut → NormalizedCall (obj 902184, §6 "Sources").
 *
 * Checked against the live API on 2026-12-04 (field names only, no content kept):
 *   GET https://api.supercut.ai/v1/recordings                 data{items[{public_id, link, title, created_at, duration_ms, …}], next_cursor}
 *   GET https://api.supercut.ai/v1/recordings/:id             data{public_id, link, title, status, duration_ms, created_at, owner{public_id, name}, summary, chapters[…], …}
 *   GET https://api.supercut.ai/v1/recordings/:id/transcript  data{public_id, status, language, duration_ms, sentences[{text, start, end}]}
 * `start` / `end` are SECONDS from the start of the recording, and sentences carry NO
 * speaker. Auth is `Authorization: Bearer <SUPERCUT_API_TOKEN>`; the API sits behind
 * Cloudflare and refuses a request without an explicit User-Agent (vault decision
 * 2026-09-13), so every call sends one.
 *
 * Mapping: one segment per sentence; speaker = the recording owner, speaker_label
 * `supercut:unattributed` (Supercut does not diarize; the label says so, so a reader
 * never mistakes it for a per-turn attribution). recording_url = the Supercut link.
 */
import type { NormalizedCall } from '../../../../../shared/memory-log.js'

export const SUPERCUT_API_BASE = 'https://api.supercut.ai/v1'
const USER_AGENT = 'operation-kit-memory/1.0'
const ID_RE = /^[A-Za-z0-9_-]{1,100}$/

export interface SupercutRecording {
  public_id: string
  link?: string
  title?: string
  status?: string
  duration_ms?: number
  created_at?: string
  owner?: { public_id?: string; name?: string } | null
  public_link?: string
}

export interface SupercutTranscript {
  public_id?: string
  status?: string
  language?: string
  duration_ms?: number
  sentences?: Array<{ text?: string; start?: number; end?: number }>
}

export class SupercutError extends Error {
  constructor(public status: number, message: string) { super(message) }
}

type FetchLike = (url: string, init?: { headers?: Record<string, string> }) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>

async function supercutGet<T>(path: string, token: string, fetchImpl: FetchLike): Promise<T> {
  const res = await fetchImpl(`${SUPERCUT_API_BASE}${path}`, {
    headers: { Authorization: `Bearer ${token}`, 'User-Agent': USER_AGENT, Accept: 'application/json' },
  })
  // The error never carries the response body: it can echo transcript text.
  if (!res.ok) throw new SupercutError(res.status, `Supercut API answered ${res.status} for ${path.replace(/\/recordings\/[^/?]+/, '/recordings/<id>')}`)
  const body = (await res.json()) as { data?: T }
  if (!body || typeof body !== 'object' || !body.data) throw new SupercutError(502, 'Supercut API answered without a data object')
  return body.data
}

/** One recording and its transcript. `token` is the caller's Supercut API token (by name: SUPERCUT_API_TOKEN). */
export async function fetchSupercutRecording(id: string, token: string, fetchImpl: FetchLike = fetch as unknown as FetchLike): Promise<{ recording: SupercutRecording; transcript: SupercutTranscript }> {
  if (!ID_RE.test(id)) throw new SupercutError(400, 'recording_id must be a Supercut recording id')
  const enc = encodeURIComponent(id)
  const recording = await supercutGet<SupercutRecording>(`/recordings/${enc}`, token, fetchImpl)
  const transcript = await supercutGet<SupercutTranscript>(`/recordings/${enc}/transcript`, token, fetchImpl)
  return { recording, transcript }
}

export function supercutToCall(recording: SupercutRecording, transcript: SupercutTranscript, opts: { ingestedBy?: string } = {}): NormalizedCall {
  if (!recording?.public_id || !ID_RE.test(recording.public_id)) throw new Error('Supercut recording has no public_id')
  const startedAt = recording.created_at && !Number.isNaN(Date.parse(recording.created_at)) ? new Date(Date.parse(recording.created_at)).toISOString() : new Date().toISOString()
  const t0 = Date.parse(startedAt)
  const at = (sec: unknown) => (typeof sec === 'number' && Number.isFinite(sec) && sec >= 0 ? new Date(t0 + Math.round(sec * 1000)).toISOString() : null)
  const owner = recording.owner?.name?.trim() || 'Recording owner'
  const segments = (transcript.sentences ?? [])
    .filter(s => typeof s.text === 'string' && s.text.trim())
    .map((s, i) => ({ seq: i, speaker: owner, speaker_label: 'supercut:unattributed', side: null, start: at(s.start), end: at(s.end), text: String(s.text).trim() }))
  const duration = typeof recording.duration_ms === 'number' ? recording.duration_ms : transcript.duration_ms
  return {
    uid: `supercut:${recording.public_id}`,
    source: 'supercut',
    title: (recording.title || 'Supercut recording').trim(),
    started_at: startedAt,
    ended_at: typeof duration === 'number' && duration > 0 ? new Date(t0 + duration).toISOString() : null,
    meeting_type: 'unknown',
    attendees: recording.owner?.name ? [{ name: recording.owner.name, side: 'internal', speaker_labels: ['supercut:unattributed'] }] : [],
    recording_url: recording.link ?? recording.public_link ?? null,
    source_url: recording.link ?? null,
    consent_basis: null,
    segments,
    ingested_by: opts.ingestedBy ?? 'supercut-import',
  }
}
