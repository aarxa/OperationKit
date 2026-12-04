/**
 * Uploaded transcript files → NormalizedCall (obj 902184, §6 "Upload").
 *
 * Reuses the readers in services/kb-wiki/conversations.ts (`.vtt`, `.srt`, `.txt`,
 * `.docx`, `.md`, `.json`). Their line offsets (`mm:ss` / `h:mm:ss`) become segment
 * times from the call's start. uid = `upload:<sha256 of the file>` (`:<n>` per call
 * when one `.json` file holds several), so uploading the same file again is a
 * duplicate, not a second call.
 */
import crypto from 'crypto'
import type { NormalizedCall } from '../../../../../shared/memory-log.js'
import { parseTranscript } from '../../kb-wiki/conversations.js'

export const UPLOAD_MAX_BYTES = 10 * 1024 * 1024

export interface UploadMeta {
  title?: string
  started_at?: string
  attendees?: NormalizedCall['attendees']
  recording_url?: string
  consent_basis?: string
  meeting_type?: string
  visibility?: string
  card_ids?: number[]
}

/** "1:02:03" / "02:03" → ms, or null. */
export function clockToMs(at: string | undefined): number | null {
  if (!at) return null
  const parts = at.trim().split(':').map(Number)
  if (parts.length < 2 || parts.length > 3 || parts.some(n => !Number.isFinite(n) || n < 0)) return null
  const [h, m, s] = parts.length === 3 ? parts : [0, parts[0], parts[1]]
  return Math.round(((h * 60 + m) * 60 + s) * 1000)
}

export function uploadToCalls(fileName: string, buf: Buffer, meta: UploadMeta = {}, opts: { ingestedBy?: string; now?: Date } = {}): NormalizedCall[] {
  if (buf.length > UPLOAD_MAX_BYTES) throw new Error(`the file is larger than ${UPLOAD_MAX_BYTES / 1024 / 1024} MB`)
  const fileSha = crypto.createHash('sha256').update(buf).digest('hex')
  const convs = parseTranscript(fileName, buf)
  return convs.map((c, i) => {
    const startIso = [meta.started_at, c.started_at].find(v => typeof v === 'string' && !Number.isNaN(Date.parse(v)))
    const started = startIso ? new Date(Date.parse(startIso)).toISOString() : (opts.now ?? new Date()).toISOString()
    const t0 = Date.parse(started)
    const segments = c.messages.filter(m => m.text.trim()).map((m, seq) => {
      const off = clockToMs(m.at) ?? (m.at && !Number.isNaN(Date.parse(m.at)) ? Date.parse(m.at) - t0 : null)
      return { seq, speaker: m.speaker, speaker_label: m.speaker, side: null, start: off !== null && off >= 0 ? new Date(t0 + off).toISOString() : null, end: null, text: m.text }
    })
    const attendees = meta.attendees?.length ? meta.attendees : c.participants.map(name => ({ name }))
    return {
      uid: convs.length > 1 ? `upload:${fileSha}:${i}` : `upload:${fileSha}`,
      source: 'upload',
      title: (convs.length === 1 && meta.title?.trim()) || c.title || 'Uploaded call',
      started_at: started,
      ended_at: null,
      meeting_type: (meta.meeting_type ?? 'unknown') as NormalizedCall['meeting_type'],
      visibility: meta.visibility as NormalizedCall['visibility'],
      attendees,
      recording_url: meta.recording_url ?? null,
      source_url: null,
      consent_basis: meta.consent_basis ?? null,
      segments,
      links: { card_ids: meta.card_ids ?? [] },
      ingested_by: opts.ingestedBy ?? 'upload',
    }
  })
}
