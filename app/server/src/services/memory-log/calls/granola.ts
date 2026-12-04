/**
 * Granola → NormalizedCall (obj 902184, §6 "Sources").
 *
 * Input is the client's `GranolaTranscript` (services/granola-client.ts), which
 * since this card keeps each line's `start_time` / `end_time` and Granola's
 * `speaker.attribution`. Granola attributes lines by AUDIO TRACK:
 * `microphone` is the note owner, `speaker` is everyone else on system audio.
 *
 *   speaker  microphone → the owner's name (side internal: the owner runs this install's
 *            Granola). Other track → the attribution when it names someone, else the one
 *            other attendee when there is exactly one, else "Other speaker".
 *   times    the call starts at the calendar event's scheduled start, else the first
 *            line's start, else the note's created_at.
 *   links    Granola keeps no recording, so `recording_url` is empty and `source_url`
 *            is the note's web link.
 *
 * `granolaWorkspaceFor` decides where the poller's call goes: the classifier's
 * workspace when it is a real board workspace (or mapped to one by
 * `memory_granola_workspace_map`), else NULL = the unsorted queue. Never a
 * default workspace (the vault-note path keeps its own 'example' fallback).
 */
import type Database from 'better-sqlite3'
import type { NormalizedCall, NormalizedCallSegment } from '../../../../../shared/memory-log.js'
import type { GranolaTranscript } from '../../granola-client.js'
import { granolaWorkspaceMap } from './directory.js'

const GENERIC_LABELS = new Set(['speaker', 'microphone', 'me', 'unknown', 'them', 'system', ''])

function validIso(v: unknown): string | null {
  return typeof v === 'string' && !Number.isNaN(Date.parse(v)) ? new Date(Date.parse(v)).toISOString() : null
}

export function granolaMeetingToCall(m: GranolaTranscript, opts: { ingestedBy?: string } = {}): NormalizedCall {
  const ownerEmail = (m.owner?.email ?? '').toLowerCase()
  const ownerName = m.owner?.name?.trim() || 'Note owner'
  const attendees = new Map<string, { name?: string; email?: string; side?: 'internal' | 'external'; speaker_labels?: string[] }>()
  const keyOf = (email?: string, name?: string) => (email || name || '').trim().toLowerCase()
  if (m.owner && (m.owner.email || m.owner.name)) {
    attendees.set(keyOf(m.owner.email, m.owner.name), { name: m.owner.name || undefined, email: m.owner.email || undefined, side: 'internal', speaker_labels: ['microphone'] })
  }
  for (const a of m.attendees ?? []) {
    const k = keyOf(a.email, a.name)
    if (!k || attendees.has(k)) continue
    attendees.set(k, { name: a.name || undefined, email: a.email || undefined })
  }
  for (const inv of m.calendar_event?.invitees ?? []) {
    const k = keyOf(inv.email, inv.name)
    if (!k || attendees.has(k)) continue
    attendees.set(k, { name: inv.name || undefined, email: inv.email || undefined })
  }
  const others = [...attendees.values()].filter(a => (a.email ?? '').toLowerCase() !== ownerEmail || !ownerEmail)
    .filter(a => !(a.speaker_labels ?? []).includes('microphone'))

  const segments: NormalizedCallSegment[] = m.segments.map((s, i) => {
    const source = (s.source ?? '').toLowerCase()
    const label = s.speaker || source || 'unknown'
    if (s.is_owner) {
      return { seq: i, speaker_label: label, speaker: ownerName, side: 'internal', start: validIso(s.start_time), end: validIso(s.end_time), text: s.text }
    }
    const named = !GENERIC_LABELS.has(label.trim().toLowerCase())
    const speaker = named ? label : others.length === 1 ? (others[0].name || others[0].email || 'Other speaker') : 'Other speaker'
    return { seq: i, speaker_label: label, speaker, side: null, start: validIso(s.start_time), end: validIso(s.end_time), text: s.text }
  })

  const firstStart = segments.find(s => s.start)?.start ?? null
  const lastEnd = [...segments].reverse().find(s => s.end)?.end ?? null
  const startedAt = validIso(m.calendar_event?.scheduled_start_time) ?? firstStart ?? validIso(m.created_at) ?? new Date().toISOString()
  const endedAt = validIso(m.calendar_event?.scheduled_end_time) ?? lastEnd

  return {
    uid: `granola:${m.id}`,
    source: 'granola',
    title: (m.title || m.calendar_event?.event_title || 'Granola meeting').trim(),
    started_at: startedAt,
    ended_at: endedAt,
    meeting_type: 'unknown',
    attendees: [...attendees.values()],
    recording_url: null,
    source_url: m.web_url ?? null,
    consent_basis: null,
    segments,
    ingested_by: opts.ingestedBy ?? 'granola-poller',
  }
}

/**
 * The board workspace for a Granola meeting, or null (→ unsorted queue).
 * `classified` is the classifier's workspace; `fromModel` is false when the
 * classifier's output was not a known workspace (its 'example' fallback).
 */
export function granolaWorkspaceFor(db: Database.Database, classified: string | null, fromModel: boolean): string | null {
  if (!classified || !fromModel) return null
  const map = granolaWorkspaceMap(db)
  const target = map[classified] ?? classified
  try {
    const row = db.prepare('SELECT slug FROM workspaces WHERE slug = ? AND archived = 0').get(target) as { slug: string } | undefined
    return row?.slug ?? null
  } catch {
    return null
  }
}

// ── Poller hook ─────────────────────────────────────────────────────────────

export type GranolaLogOutcome =
  | { outcome: 'off' }
  | { outcome: 'unsorted'; inbox_id: number; reason: string }
  | { outcome: 'ingested' | 'duplicate'; workspace: string; call_ref: string }
  | { outcome: 'failed'; code: string; error: string }

/**
 * Write one Granola meeting to the event log, for the poller (scripts/granola-ingest.ts).
 * Off unless `memory_call_ingest_enabled='1'`. A meeting with no board workspace goes
 * to the unsorted queue. Never throws: the vault-note path must not depend on it.
 */
export async function logGranolaMeeting(db: Database.Database, meeting: GranolaTranscript, classified: string | null, fromModel: boolean): Promise<GranolaLogOutcome> {
  try {
    const [{ callIngestEnabled }, { ingestCall }, { queueUnsortedCall }] = await Promise.all([
      import('./directory.js'), import('./ingest.js'), import('./intake-store.js'),
    ])
    if (!callIngestEnabled(db)) return { outcome: 'off' }
    const call = granolaMeetingToCall(meeting)
    if (call.segments.length === 0) return { outcome: 'failed', code: 'no_transcript', error: 'the note has no transcript lines' }
    const workspace = granolaWorkspaceFor(db, classified, fromModel)
    if (!workspace) {
      const reason = !fromModel ? 'classifier_output_invalid' : `no_board_workspace:${classified ?? ''}`
      return { outcome: 'unsorted', inbox_id: queueUnsortedCall(db, call, reason, classified), reason }
    }
    const r = ingestCall(workspace, call, { db, ingestedBy: 'granola-poller' })
    if (!r.ok) return { outcome: 'failed', code: r.code, error: r.error }
    return { outcome: r.outcome, workspace, call_ref: r.call.ref }
  } catch (err) {
    return { outcome: 'failed', code: 'error', error: err instanceof Error ? err.message.slice(0, 200) : 'error' }
  }
}
