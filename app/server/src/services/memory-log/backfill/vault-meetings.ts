/**
 * Vault meeting notes → calls in the event log (obj 902189, docs/design/EVENT-LOG-MEMORY.md
 * §6 "Vault backfill"). Import only: the meeting notes stay where they are.
 *
 * Reads `workspaces/<ws>/meetings/*.md`, the notes the Granola poller writes
 * (front matter `workspace`, `date`, `attendees`, `granola_id`; sections
 * Summary / Key Decisions / Action Items / Attendees / Transcript). Each note
 * becomes ONE `NormalizedCall` for that same workspace, written through
 * `ingestCall` (validation, card links only inside the workspace, the
 * visibility setting, dedupe across the workspace AND restricted files, and the
 * redacting writer `appendCall`).
 *
 *   uid      `granola:<granola_id>` when the note has one — the SAME uid the live
 *            poller uses, so a meeting already logged by the poller is not added
 *            again, and one imported here is not added again by the poller.
 *            Otherwise `other:vault-meeting:<sha of the path>`.
 *   source   The Granola API wins when the caller passes a fetcher and the note
 *            is still there (full transcript with speakers and times). Otherwise
 *            the vault text is used: no speakers, no times, cut at 12,000
 *            characters by the poller, so the header event carries
 *            `meta.truncated_source = true` (and `meta.vault_path`).
 *
 * A note whose front matter names another workspace than its folder is skipped
 * (counted): the folder decides, and a mismatch is not guessed at.
 */
import path from 'path'
import type { NormalizedCall, NormalizedCallSegment } from '../../../../../shared/memory-log.js'
import type { GranolaTranscript } from '../../granola-client.js'
import { granolaMeetingToCall } from '../calls/granola.js'
import { validateCallInput } from '../calls/ingest.js'
import {
  bump,
  fmString,
  isoFromDateText,
  markdownFilesIn,
  readFrontMatter,
  readNoteFile,
  sha256,
  splitFrontMatter,
  workspaceFolder,
  type NoteFile,
} from './common.js'

/** Looks a Granola note up by id; null when the API no longer has it. Injected (tests pass a fake). */
export type GranolaFetcher = (id: string) => Promise<GranolaTranscript | null>

export interface PlannedCall {
  call: NormalizedCall
  /** Server-set meta for the header event. */
  headerMeta: Record<string, unknown>
  rel: string
}

export interface VaultMeetingsPlan {
  calls: PlannedCall[]
  files: number
  skipped: Record<string, number>
}

const SEGMENT_MAX = 2_000
const NO_TRANSCRIPT = /^_No transcript available\._$/i
const GRANOLA_ID = /^[A-Za-z0-9_-]{1,200}$/

/** `## Heading` sections of a note body, by lower-case heading. */
export function sections(body: string): Map<string, string> {
  const out = new Map<string, string>()
  let cur: string | null = null
  let buf: string[] = []
  const flush = () => { if (cur !== null) out.set(cur, buf.join('\n').trim()) }
  for (const line of body.split('\n')) {
    const h = /^##\s+(.+?)\s*$/.exec(line)
    if (h) { flush(); cur = h[1].toLowerCase(); buf = []; continue }
    if (cur !== null) buf.push(line)
  }
  flush()
  return out
}

/** Cut text into segments of at most SEGMENT_MAX characters: paragraphs first, then sentences, then hard cuts. */
export function textSegments(text: string): string[] {
  const out: string[] = []
  for (const para of text.split(/\n\s*\n/).map(p => p.replace(/\s+/g, ' ').trim()).filter(Boolean)) {
    if (para.length <= SEGMENT_MAX) { out.push(para); continue }
    let cur = ''
    for (const sentence of para.split(/(?<=[.!?])\s+/)) {
      if (cur && cur.length + 1 + sentence.length > SEGMENT_MAX) { out.push(cur); cur = '' }
      if (sentence.length > SEGMENT_MAX) {
        for (let i = 0; i < sentence.length; i += SEGMENT_MAX) out.push(sentence.slice(i, i + SEGMENT_MAX))
        continue
      }
      cur = cur ? `${cur} ${sentence}` : sentence
    }
    if (cur) out.push(cur)
  }
  return out
}

function attendeesFrom(list: unknown): NonNullable<NormalizedCall['attendees']> {
  if (!Array.isArray(list)) return []
  const out: NonNullable<NormalizedCall['attendees']> = []
  const seen = new Set<string>()
  for (const raw of list.slice(0, 200)) {
    const v = String(raw ?? '').trim().slice(0, 200)
    if (!v || /^unknown$/i.test(v) || seen.has(v.toLowerCase())) continue
    seen.add(v.toLowerCase())
    out.push(/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(v) ? { email: v } : { name: v })
  }
  return out
}

/** The call a vault meeting note describes (vault text only), or a skip reason. */
export function vaultMeetingToCall(file: NoteFile, workspace: string): { call: NormalizedCall; granolaId: string | null; textFrom: 'transcript' | 'summary' } | string {
  const { front, body } = splitFrontMatter(file.text)
  const fm = readFrontMatter(front)
  const fmWs = fmString(fm, 'workspace')
  if (fmWs && fmWs !== workspace) return 'workspace_mismatch'
  const gid = fmString(fm, 'granola_id')
  const granolaId = gid && GRANOLA_ID.test(gid) ? gid : null
  const parts = sections(body)
  const transcript = parts.get('transcript') ?? ''
  const summary = parts.get('summary') ?? ''
  const useTranscript = !!transcript && !NO_TRANSCRIPT.test(transcript)
  const texts = textSegments(useTranscript ? transcript : summary)
  if (texts.length === 0) return 'no_text'
  const name = path.posix.basename(file.rel, '.md')
  const when = isoFromDateText(fmString(fm, 'date')) ?? isoFromDateText(/^(\d{4}-\d{2}-\d{2})/.exec(name)?.[1])
  const segments: NormalizedCallSegment[] = texts.map((text, seq) => ({ seq, speaker: null, speaker_label: 'vault-note', side: null, text }))
  const title = (/^#\s+(.+)$/m.exec(body)?.[1] ?? name).trim().slice(0, 500) || name
  return {
    granolaId,
    textFrom: useTranscript ? 'transcript' : 'summary',
    call: {
      uid: granolaId ? `granola:${granolaId}` : `other:vault-meeting:${sha256(file.rel).slice(0, 32)}`,
      source: granolaId ? 'granola' : 'other',
      title,
      started_at: when?.iso ?? file.mtime,
      ended_at: null,
      meeting_type: 'unknown',
      attendees: attendeesFrom(fm.attendees),
      recording_url: null,
      source_url: null,
      consent_basis: null,
      segments,
      ingested_by: 'vault-backfill',
    },
  }
}

/**
 * Plan the calls of one workspace's meeting notes. With `granola`, a note that
 * still exists in the Granola API is taken from the API instead (that is a
 * network read; nothing is written either way).
 */
export async function planVaultMeetings(workspace: string, kbRoot: string, opts: { granola?: GranolaFetcher | null } = {}): Promise<VaultMeetingsPlan> {
  const plan: VaultMeetingsPlan = { calls: [], files: 0, skipped: {} }
  const ws = workspaceFolder(kbRoot, workspace)
  if (!ws) { bump(plan.skipped, 'no_workspace_folder'); return plan }
  const uids = new Set<string>()
  for (const abs of markdownFilesIn(path.join(ws.abs, 'meetings'))) {
    const file = readNoteFile(abs, ws.root, ws.abs)
    if (typeof file === 'string') { bump(plan.skipped, `file_${file}`); continue }
    plan.files++
    const fromVault = vaultMeetingToCall(file, workspace)
    if (typeof fromVault === 'string') { bump(plan.skipped, fromVault); continue }
    let call = fromVault.call
    const headerMeta: Record<string, unknown> = { imported_by: 'vault-backfill', vault_path: file.rel }
    let fromApi = false
    if (fromVault.granolaId && opts.granola) {
      try {
        const m = await opts.granola(fromVault.granolaId)
        if (m && m.id === fromVault.granolaId && m.segments.length > 0) {
          call = { ...granolaMeetingToCall(m, { ingestedBy: 'vault-backfill' }), ingested_by: 'vault-backfill' }
          fromApi = true
        }
      } catch {
        bump(plan.skipped, 'granola_api_error_used_vault_text')
      }
    }
    if (fromApi) headerMeta.transcript_from = 'granola_api'
    else {
      headerMeta.transcript_from = `vault_${fromVault.textFrom}`
      headerMeta.truncated_source = true
    }
    const v = validateCallInput(call)
    if (!v.ok) { bump(plan.skipped, 'invalid_call'); continue }
    if (uids.has(call.uid)) { bump(plan.skipped, 'duplicate_note'); continue }
    uids.add(call.uid)
    plan.calls.push({ call: v.call, headerMeta, rel: file.rel })
  }
  return plan
}
