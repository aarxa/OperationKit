/**
 * One way in for every call source (obj 902184, docs/design/EVENT-LOG-MEMORY.md §6).
 *
 * Granola, Supercut, phone (Deepgram), uploads and the intake API all build a
 * `NormalizedCall` and hand it to `ingestCall(workspace, call, ctx)`, which:
 *
 *   1. refuses when call ingest is off (`memory_call_ingest_enabled`, no row = off);
 *   2. validates the call as UNTRUSTED input (an intake token holder wrote it):
 *      uid shape (`<source>:<id>`), times, sizes, links are http(s) only;
 *   3. returns the existing call when the uid is already in this workspace's
 *      memory — in the workspace file OR the restricted file — so a re-import of
 *      the same recording never makes a second call and never moves it;
 *   4. fills in what the rules know (classify.ts): attendee sides, company,
 *      meeting type, segment sides; links the call to cards named in the
 *      transcript, cards whose open title names the company, and cards the
 *      caller listed — ONLY cards in this same workspace (a card elsewhere is
 *      dropped exactly like a card that does not exist, so nothing leaks);
 *   5. takes the stricter of the caller's visibility and the workspace setting for
 *      the meeting type (§12), so a caller can tighten privacy but never loosen it;
 *   6. writes through `appendCall`, the only writer, which redacts every
 *      transcript string before the INSERT (§7) and fails closed.
 *
 * The workspace is always the CALLER's (the token's, the signed-in member's, the
 * poller's classifier); nothing in the call body can choose it.
 */
import type Database from 'better-sqlite3'
import { getDb } from '../../../db/index.js'
import {
  CALL_SIDES,
  CALL_SOURCES,
  CALL_VISIBILITIES,
  CITE_PREFIX,
  MEETING_TYPES,
  type CallVisibility,
  type MeetingType,
  type NormalizedCall,
  type NormalizedCallSegment,
} from '../../../../../shared/memory-log.js'
import { appendCall, toMemoryFileRef, withMemoryReader } from '../store.js'
import { LogRedactionError } from '../redact.js'
import {
  attendeeForSpeaker,
  classifyAttendees,
  companyFor,
  extractCardRefs,
  meetingTypeFor,
  type CallAttendee,
  type CallDirectory,
} from './classify.js'
import { buildCallDirectory, callIngestEnabled, stricterVisibility, visibilityForType } from './directory.js'

// ── Limits ──────────────────────────────────────────────────────────────────

export const CALL_LIMITS = {
  segments: 20_000,
  segmentChars: 20_000,
  transcriptChars: 4_000_000,
  attendees: 200,
  cardLinks: 50,
  titleChars: 500,
  urlChars: 2_000,
} as const

const UID_RE = /^(granola|supercut|phone|upload|other):[\x21-\x7e]{1,280}$/
const ISO_OK = (v: unknown): v is string => typeof v === 'string' && v.length <= 40 && !Number.isNaN(Date.parse(v))

// ── Validation ──────────────────────────────────────────────────────────────

export type ValidateResult = { ok: true; call: NormalizedCall } | { ok: false; error: string }

function optStr(v: unknown, max: number, field: string): string | null {
  if (v === undefined || v === null || v === '') return null
  if (typeof v !== 'string') throw new Error(`${field} must be a string`)
  if (v.length > max) throw new Error(`${field} is longer than ${max} characters`)
  return v
}

function optUrl(v: unknown, field: string): string | null {
  const s = optStr(v, CALL_LIMITS.urlChars, field)
  if (s === null) return null
  let u: URL
  try { u = new URL(s) } catch { throw new Error(`${field} is not a URL`) }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error(`${field} must be an http(s) link`)
  return u.toString()
}

function isoFromOffset(startedAt: string, ms: unknown, field: string): string | null {
  if (ms === undefined || ms === null) return null
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0 || ms > 7 * 24 * 3600_000) throw new Error(`${field} must be a non-negative offset in ms`)
  return new Date(Date.parse(startedAt) + Math.round(ms)).toISOString()
}

/**
 * Check a call from an untrusted caller and return a clean copy. Accepts segment
 * times as ISO (`start` / `end`) or as ms offsets from `started_at` (`start_ms` /
 * `end_ms`). `ingested_by` and `retention` in the input are ignored: the server
 * sets who ingested it, and retention belongs to the privacy layer (§12).
 */
export function validateCallInput(input: unknown): ValidateResult {
  try {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('the call must be a JSON object')
    const o = input as Record<string, unknown>
    const source = o.source
    if (typeof source !== 'string' || !(CALL_SOURCES as readonly string[]).includes(source)) {
      throw new Error(`source must be one of ${CALL_SOURCES.join(', ')}`)
    }
    if (typeof o.uid !== 'string' || !UID_RE.test(o.uid)) throw new Error('uid must look like "<source>:<id>" (printable, no spaces, at most 300 characters)')
    if (!o.uid.startsWith(`${source}:`)) throw new Error(`uid must start with "${source}:"`)
    const title = optStr(o.title, CALL_LIMITS.titleChars, 'title')?.trim()
    if (!title) throw new Error('title is required')
    if (!ISO_OK(o.started_at)) throw new Error('started_at must be an ISO date-time')
    const startedAt = new Date(Date.parse(o.started_at)).toISOString()
    const endedAt = o.ended_at === undefined || o.ended_at === null || o.ended_at === '' ? null : ISO_OK(o.ended_at) ? new Date(Date.parse(o.ended_at)).toISOString() : (() => { throw new Error('ended_at must be an ISO date-time') })()
    const meetingType = o.meeting_type === undefined || o.meeting_type === null || o.meeting_type === '' ? undefined : o.meeting_type
    if (meetingType !== undefined && !(MEETING_TYPES as readonly unknown[]).includes(meetingType)) throw new Error(`meeting_type must be one of ${MEETING_TYPES.join(', ')}`)
    const visibility = o.visibility === undefined || o.visibility === null || o.visibility === '' ? undefined : o.visibility
    if (visibility !== undefined && !(CALL_VISIBILITIES as readonly unknown[]).includes(visibility)) throw new Error(`visibility must be one of ${CALL_VISIBILITIES.join(', ')}`)

    const attendeesRaw = o.attendees ?? []
    if (!Array.isArray(attendeesRaw) || attendeesRaw.length > CALL_LIMITS.attendees) throw new Error(`attendees must be a list of at most ${CALL_LIMITS.attendees}`)
    const attendees: CallAttendee[] = attendeesRaw.map((a, i) => {
      if (!a || typeof a !== 'object') throw new Error(`attendees[${i}] must be an object`)
      const r = a as Record<string, unknown>
      const side = r.side === undefined || r.side === null || r.side === '' ? undefined : r.side
      if (side !== undefined && side !== 'internal' && side !== 'external') throw new Error(`attendees[${i}].side must be internal or external`)
      const labels = r.speaker_labels === undefined ? undefined : r.speaker_labels
      if (labels !== undefined && (!Array.isArray(labels) || labels.length > 20 || labels.some(l => typeof l !== 'string' || l.length > 200))) {
        throw new Error(`attendees[${i}].speaker_labels must be a list of at most 20 short strings`)
      }
      const out: CallAttendee = {}
      const name = optStr(r.name, 200, `attendees[${i}].name`)
      const email = optStr(r.email, 320, `attendees[${i}].email`)
      if (name) out.name = name
      if (email) out.email = email.trim()
      if (side) out.side = side as 'internal' | 'external'
      if (labels) out.speaker_labels = labels as string[]
      return out
    })

    if (!Array.isArray(o.segments) || o.segments.length === 0) throw new Error('segments must be a non-empty list of spoken turns')
    if (o.segments.length > CALL_LIMITS.segments) throw new Error(`a call may have at most ${CALL_LIMITS.segments} segments`)
    const seqs = new Set<number>()
    let chars = 0
    const segments: NormalizedCallSegment[] = o.segments.map((s, i) => {
      if (!s || typeof s !== 'object') throw new Error(`segments[${i}] must be an object`)
      const r = s as Record<string, unknown>
      const seq = r.seq === undefined ? i : r.seq
      if (!Number.isSafeInteger(seq) || (seq as number) < 0) throw new Error(`segments[${i}].seq must be a non-negative integer`)
      if (seqs.has(seq as number)) throw new Error(`segments[${i}].seq ${seq} is repeated`)
      seqs.add(seq as number)
      if (typeof r.text !== 'string' || !r.text.trim()) throw new Error(`segments[${i}].text is required`)
      if (r.text.length > CALL_LIMITS.segmentChars) throw new Error(`segments[${i}].text is longer than ${CALL_LIMITS.segmentChars} characters`)
      chars += r.text.length
      const side = r.side === undefined || r.side === null || r.side === '' ? null : r.side
      if (side !== null && !(CALL_SIDES as readonly unknown[]).includes(side)) throw new Error(`segments[${i}].side must be one of ${CALL_SIDES.join(', ')}`)
      const start = r.start !== undefined && r.start !== null ? (ISO_OK(r.start) ? new Date(Date.parse(r.start)).toISOString() : (() => { throw new Error(`segments[${i}].start must be an ISO date-time`) })()) : isoFromOffset(startedAt, r.start_ms, `segments[${i}].start_ms`)
      const end = r.end !== undefined && r.end !== null ? (ISO_OK(r.end) ? new Date(Date.parse(r.end)).toISOString() : (() => { throw new Error(`segments[${i}].end must be an ISO date-time`) })()) : isoFromOffset(startedAt, r.end_ms, `segments[${i}].end_ms`)
      return {
        seq: seq as number,
        speaker: optStr(r.speaker, 200, `segments[${i}].speaker`),
        speaker_label: optStr(r.speaker_label, 200, `segments[${i}].speaker_label`),
        side: side as NormalizedCallSegment['side'],
        start,
        end,
        text: r.text,
      }
    })
    if (chars > CALL_LIMITS.transcriptChars) throw new Error(`the transcript is longer than ${CALL_LIMITS.transcriptChars} characters`)

    let cardIds: number[] = []
    const links = o.links
    if (links !== undefined && links !== null) {
      const ids = (links as Record<string, unknown>).card_ids
      if (ids !== undefined && (!Array.isArray(ids) || ids.length > CALL_LIMITS.cardLinks || ids.some(n => !Number.isSafeInteger(n) || (n as number) <= 0))) {
        throw new Error(`links.card_ids must be a list of at most ${CALL_LIMITS.cardLinks} card numbers`)
      }
      cardIds = (ids as number[] | undefined) ?? []
    }

    return {
      ok: true,
      call: {
        uid: o.uid,
        source: source as NormalizedCall['source'],
        title,
        started_at: startedAt,
        ended_at: endedAt,
        meeting_type: (meetingType as MeetingType | undefined) ?? 'unknown',
        company: optStr(o.company, 200, 'company')?.trim() || null,
        company_key: optStr(o.company_key, 253, 'company_key')?.trim().toLowerCase() || null,
        attendees,
        recording_url: optUrl(o.recording_url, 'recording_url'),
        source_url: optUrl(o.source_url, 'source_url'),
        visibility: visibility as CallVisibility | undefined,
        consent_basis: optStr(o.consent_basis, 500, 'consent_basis')?.trim() || null,
        segments,
        links: { card_ids: cardIds },
        ingested_by: 'unset',
      },
    }
  } catch (err) {
    return { ok: false, error: (err as Error).message }
  }
}

// ── Enrichment ──────────────────────────────────────────────────────────────

export interface CallIngestContext {
  /** Who ingested it: "intake-token:7", "user:3", "granola-poller", "supercut-import:user:3". */
  ingestedBy: string
  db?: Database.Database
  /** Tests pass a directory; otherwise it is built from the database. */
  directory?: CallDirectory
  /** Server-set extra meta for the call's header event (the vault backfill, obj 902189). Never from a request body. */
  headerMeta?: Record<string, unknown>
}

/** Cards that exist in THIS workspace, among `ids` (order kept). */
function cardsInWorkspace(db: Database.Database, workspace: string, ids: number[]): number[] {
  if (ids.length === 0) return []
  const found = new Set((db.prepare(
    `SELECT id FROM objectives WHERE workspace = ? AND id IN (${ids.map(() => '?').join(',')})`,
  ).all(workspace, ...ids) as Array<{ id: number }>).map(r => r.id))
  return ids.filter(id => found.has(id))
}

/** Open cards in this workspace whose title names the company (at most 5, newest first). */
function cardsNamingCompany(db: Database.Database, workspace: string, company: string | null): number[] {
  const name = (company ?? '').trim()
  if (name.length < 4) return []
  const like = `%${name.replace(/[\\%_]/g, c => `\\${c}`)}%`
  try {
    return (db.prepare(
      `SELECT id FROM objectives WHERE workspace = ? AND status NOT IN ('done', 'cancelled') AND title LIKE ? ESCAPE '\\'
        ORDER BY updated_at DESC, id DESC LIMIT 5`,
    ).all(workspace, like) as Array<{ id: number }>).map(r => r.id)
  } catch {
    return []
  }
}

export interface PreparedCall {
  call: NormalizedCall
  /** Card numbers the caller or the transcript named that are not cards of this workspace (dropped). */
  dropped_links: number
}

/** Apply the §6 rules to a validated call. Pure apart from reading the directory and card ids. */
export function prepareCall(workspace: string, call: NormalizedCall, ctx: CallIngestContext): PreparedCall {
  const db = ctx.db ?? getDb()
  const dir = ctx.directory ?? buildCallDirectory(db, workspace)
  const attendees = classifyAttendees(call.attendees ?? [], dir)
  const derived = companyFor(attendees, dir)
  const company = call.company ?? derived.company
  const companyKey = call.company_key ?? derived.company_key
  const ruleType = meetingTypeFor(attendees, dir, company)
  const meetingType: MeetingType = ruleType !== 'unknown' ? ruleType : call.meeting_type ?? 'unknown'

  const segments = call.segments.map((s): NormalizedCallSegment => {
    if (s.side) return s
    const who = attendeeForSpeaker(s.speaker ?? s.speaker_label, attendees)
    const side: NonNullable<NormalizedCallSegment['side']> = who?.side ?? (meetingType === 'internal' ? 'internal' : 'unknown')
    return { ...s, side }
  })

  const named = [
    ...(call.links?.card_ids ?? []),
    ...extractCardRefs(call.title),
    ...segments.flatMap(s => extractCardRefs(s.text)),
  ]
  const wanted = [...new Set(named)].slice(0, CALL_LIMITS.cardLinks)
  const linked = cardsInWorkspace(db, workspace, wanted)
  const byCompany = cardsNamingCompany(db, workspace, company)
  const cardIds = [...new Set([...linked, ...byCompany])].slice(0, CALL_LIMITS.cardLinks)

  const visibility = stricterVisibility(call.visibility, visibilityForType(db, workspace, meetingType))
  return {
    call: {
      ...call,
      attendees,
      company,
      company_key: companyKey,
      meeting_type: meetingType,
      segments,
      visibility,
      retention: 'keep',
      links: { card_ids: cardIds },
      ingested_by: ctx.ingestedBy,
    },
    dropped_links: wanted.length - linked.length,
  }
}

// ── Dedupe ──────────────────────────────────────────────────────────────────

export interface ExistingCall { file: 'workspace' | 'restricted'; id: number; segments: number }

/** The call with this uid in the workspace's memory (either file), or null. */
export function findExistingCall(workspace: string, uid: string): ExistingCall | null {
  for (const file of ['workspace', 'restricted'] as const) {
    const hit = withMemoryReader(toMemoryFileRef({ kind: file, workspace }), db => {
      const row = db.prepare('SELECT id, segment_count FROM calls WHERE uid = ?').get(uid) as { id: number; segment_count: number } | undefined
      return row ? { file, id: row.id, segments: row.segment_count } : null
    }, null)
    if (hit) return hit
  }
  return null
}

// ── Ingest ──────────────────────────────────────────────────────────────────

export type CallIngestResult =
  | {
    ok: true
    outcome: 'ingested' | 'duplicate'
    workspace: string
    call: {
      ref: string; id: number; file: 'workspace' | 'restricted'; uid: string; segments: number
      meeting_type?: MeetingType; company?: string | null; visibility?: CallVisibility; card_ids?: number[]
    }
    dropped_links?: number
  }
  | { ok: false; status: number; code: string; error: string }

const fail = (status: number, code: string, error: string): CallIngestResult => ({ ok: false, status, code, error })

function workspaceRowExists(db: Database.Database, workspace: string): boolean {
  try { return !!db.prepare('SELECT 1 FROM workspaces WHERE slug = ?').get(workspace) } catch { return false }
}

/**
 * Validate, enrich and append one call to `workspace`'s memory. `input` is
 * untrusted (a NormalizedCall-shaped object). Never throws for bad input.
 */
export function ingestCall(workspace: string, input: unknown, ctx: CallIngestContext): CallIngestResult {
  const db = ctx.db ?? getDb()
  if (!callIngestEnabled(db)) {
    return fail(403, 'call_ingest_disabled', 'Call ingest is switched off on this install (settings.memory_call_ingest_enabled)')
  }
  try { toMemoryFileRef({ kind: 'workspace', workspace }) } catch { return fail(400, 'bad_workspace', 'workspace is not a valid workspace slug') }
  if (!workspaceRowExists(db, workspace)) return fail(404, 'workspace_not_found', `No workspace '${workspace}'`)
  const v = validateCallInput(input)
  if (!v.ok) return fail(400, 'bad_call', v.error)

  const existing = findExistingCall(workspace, v.call.uid)
  if (existing) {
    return {
      ok: true,
      outcome: 'duplicate',
      workspace,
      call: { ref: `call ${CITE_PREFIX[existing.file]}${existing.id}`, id: existing.id, file: existing.file, uid: v.call.uid, segments: existing.segments },
    }
  }
  const prepared = prepareCall(workspace, v.call, ctx)
  try {
    const r = appendCall(workspace, prepared.call, { headerMeta: ctx.headerMeta })
    const file = r.file.kind === 'restricted' ? 'restricted' : 'workspace'
    return {
      ok: true,
      outcome: r.inserted ? 'ingested' : 'duplicate',
      workspace,
      call: {
        ref: `call ${CITE_PREFIX[file]}${r.call_id}`,
        id: r.call_id,
        file,
        uid: prepared.call.uid,
        segments: r.segments,
        meeting_type: prepared.call.meeting_type,
        company: prepared.call.company ?? null,
        visibility: prepared.call.visibility,
        card_ids: prepared.call.links?.card_ids ?? [],
      },
      dropped_links: prepared.dropped_links,
    }
  } catch (err) {
    if (err instanceof LogRedactionError) return fail(422, 'redaction_failed', err.message)
    const msg = err instanceof Error ? err.message : String(err)
    return fail(500, 'ingest_failed', msg.startsWith('memory-log:') ? msg : 'The call could not be written to the event log')
  }
}
