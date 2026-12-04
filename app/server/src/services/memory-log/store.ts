/**
 * The event-log store (obj 902180, docs/design/EVENT-LOG-MEMORY.md §4).
 *
 * `appendEvents` and `appendCall` are the ONLY writers of the memory files.
 * `memory-log-writer.guard.test.ts` fails if any other source file inserts into
 * the log tables, or if any file (this one included) tries REPLACE / UPSERT
 * DO UPDATE / UPDATE against them.
 *
 * Files (one owner per file, so the workspace wall holds even for raw SQL):
 *   <memoryDir>/<ws>.db              one workspace's events and calls
 *   <memoryDir>/<ws>.restricted.db   every row about that workspace's restricted calls
 *   <memoryDir>/people/<userId>.db   one person's bot chats
 * `memoryDir()` = $CC_MEMORY_DIR, else `memory/` next to the main database
 * (production: /app/data/memory). Folders are 0700, files 0600, WAL mode.
 *
 * Append-only is enforced by the DATABASE (triggers in schema.ts), not by this
 * module: every handle runs `PRAGMA recursive_triggers = ON`, so even
 * `INSERT OR REPLACE` aborts instead of silently swapping a row. A write that
 * repeats a `uid` is ignored (idempotent re-ingest), never an update. A
 * correction is a NEW row whose `supersedes` names the old id.
 *
 * Redaction: every string a writer stores passes the hardened `redactForLog`
 * of `./redact.ts` (card 902182, §7) first, and `meta` passes `redactJsonForLog`
 * (secret-named fields are replaced whole). It FAILS CLOSED: when a field cannot
 * be cleaned it throws `LogRedactionError` while the batch is being prepared,
 * before the transaction, so nothing of that batch is stored (obj 902181).
 * A call's structured `attendees` field is NOT passed through it (§7 step 5).
 */
import Database from 'better-sqlite3'
import crypto from 'crypto'
import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'
import {
  CALL_SIDES,
  MEMORY_ACTOR_TYPES,
  MEMORY_BODY_CAP_DEFAULTS,
  MEMORY_BODY_CAP_SETTINGS,
  MEMORY_TOOL_RESULT_TAIL,
  TOOL_RESULT_KINDS,
  isMemoryEventKind,
  kindAllowedInFile,
  type MemoryEventInput,
  type MemoryFileRef,
  type NormalizedCall,
} from '../../../../shared/memory-log.js'
import { redactForLog as redactForLogHardened, redactJsonForLog } from './redact.js'
import { readSetting } from '../../lib/install-defaults.js'
import { applyMemoryPragmas, migrateMemoryDb } from './schema.js'

// ── Paths ───────────────────────────────────────────────────────────────────

/** Workspace slugs a memory file may be named after. No dots or slashes: a slug can never
 *  reach another file (`../x`) or collide with a restricted file (`x.restricted`). */
const WORKSPACE_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/

const DEFAULT_MAIN_DB = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../data/command-center.db')

/** Where the memory files live. Read at call time so tests and scratch servers can point it elsewhere. */
export function memoryDir(): string {
  const explicit = (process.env.CC_MEMORY_DIR || '').trim()
  if (explicit) return path.resolve(explicit)
  return path.join(path.dirname(path.resolve(process.env.DB_PATH || DEFAULT_MAIN_DB)), 'memory')
}

/** Normalize a target: a bare string is a workspace slug. Throws on anything that is not a valid ref. */
export function toMemoryFileRef(target: string | MemoryFileRef): MemoryFileRef {
  const ref: MemoryFileRef = typeof target === 'string' ? { kind: 'workspace', workspace: target } : target
  if (ref.kind === 'person') {
    if (!Number.isSafeInteger(ref.userId) || ref.userId <= 0) throw new Error(`memory-log: invalid person file user id ${String(ref.userId)}`)
    return { kind: 'person', userId: ref.userId }
  }
  if (ref.kind !== 'workspace' && ref.kind !== 'restricted') throw new Error('memory-log: unknown memory file kind')
  if (typeof ref.workspace !== 'string' || !WORKSPACE_SLUG_RE.test(ref.workspace)) {
    throw new Error(`memory-log: invalid workspace slug ${JSON.stringify(ref.workspace)}`)
  }
  return { kind: ref.kind, workspace: ref.workspace }
}

export function memoryFilePath(target: string | MemoryFileRef): string {
  const ref = toMemoryFileRef(target)
  const dir = memoryDir()
  switch (ref.kind) {
    case 'workspace': return path.join(dir, `${ref.workspace}.db`)
    case 'restricted': return path.join(dir, `${ref.workspace}.restricted.db`)
    case 'person': return path.join(dir, 'people', `${ref.userId}.db`)
  }
}

// ── Handles ─────────────────────────────────────────────────────────────────

const writers = new Map<string, Database.Database>()

function tightenMode(p: string): void {
  for (const f of [p, `${p}-wal`, `${p}-shm`]) {
    try { fs.chmodSync(f, 0o600) } catch { /* not there yet */ }
  }
}

/**
 * The one read-write handle for a memory file (created and migrated on first use).
 * Internal: only appendEvents / appendCall write through it.
 */
function writerFor(ref: MemoryFileRef): Database.Database {
  const file = memoryFilePath(ref)
  const cached = writers.get(file)
  if (cached?.open) return cached
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  const db = new Database(file)
  try {
    applyMemoryPragmas(db)
    migrateMemoryDb(db)
  } catch (err) {
    db.close()
    throw err
  }
  tightenMode(file)
  writers.set(file, db)
  return db
}

/** Open (create + migrate) a memory file without writing a row. Used by backfill / tests / health checks. */
export function ensureMemoryFile(target: string | MemoryFileRef): string {
  const ref = toMemoryFileRef(target)
  writerFor(ref)
  return memoryFilePath(ref)
}

/**
 * A READ-ONLY handle on one memory file, or null when the file does not exist
 * yet (= it holds no rows). The caller must close it. A query on it can only
 * see that one file: there is no way to reach another workspace's rows.
 */
export function openMemoryReader(target: string | MemoryFileRef): Database.Database | null {
  const file = memoryFilePath(target)
  if (!fs.existsSync(file)) return null
  const db = new Database(file, { readonly: true, fileMustExist: true })
  applyMemoryPragmas(db, { readonly: true })
  db.pragma('query_only = ON')
  return db
}

/** Run `fn` on a read-only handle and close it. A missing file gives `fallback`. */
export function withMemoryReader<T>(target: string | MemoryFileRef, fn: (db: Database.Database) => T, fallback: T): T {
  const db = openMemoryReader(target)
  if (!db) return fallback
  try { return fn(db) } finally { db.close() }
}

/**
 * Run `fn` on the read-write handle of an EXISTING memory file, for the DERIVED
 * index tables only (`entity_refs`, `digests`, `index_cursors`; obj 902186,
 * index-layer.ts). The log tables stay appendEvents / appendCall only: the
 * database refuses UPDATE / DELETE on them, and memory-log-writer.guard.test.ts
 * fails if any file but index-layer.ts calls this or writes the index tables.
 * A missing file holds no events, so there is nothing to index: returns null
 * without creating it.
 */
export function withIndexWriter<T>(target: string | MemoryFileRef, fn: (db: Database.Database) => T): T | null {
  const ref = toMemoryFileRef(target)
  if (!fs.existsSync(memoryFilePath(ref))) return null
  return fn(writerFor(ref))
}

/** Close every cached writer (shutdown, tests). */
export function closeMemoryStore(): void {
  for (const db of writers.values()) {
    try { db.close() } catch { /* already closed */ }
  }
  writers.clear()
}

// ── Redaction + caps ────────────────────────────────────────────────────────

/** The write-time scrubber: the hardened §7 redactor (throws `LogRedactionError` when it cannot clean the text). */
export function redactForLog(text: string): { text: string; count: number } {
  if (!text) return { text: text ?? '', count: 0 }
  return redactForLogHardened(text)
}

/** Every string (and key) of a JSON value; a field named like a credential is replaced whole. */
function redactValue(v: unknown, counter: { n: number }): unknown {
  const r = redactJsonForLog(v)
  counter.n += r.count
  return r.value
}

function redactString(v: string | null | undefined, counter: { n: number }): string | null {
  if (v === null || v === undefined) return null
  const r = redactForLog(String(v))
  counter.n += r.count
  return r.text
}

export interface MemoryBodyCaps { body: number; toolResult: number }

function capSetting(key: string, fallback: number): number {
  const n = Number(readSetting(key))
  return Number.isFinite(n) && n >= 2_000 ? Math.floor(n) : fallback
}

/** The caps, read at point of use (settings `memory_body_max_chars`, `memory_tool_result_max_chars`). */
export function memoryBodyCaps(): MemoryBodyCaps {
  return {
    body: capSetting(MEMORY_BODY_CAP_SETTINGS.body, MEMORY_BODY_CAP_DEFAULTS.body),
    toolResult: capSetting(MEMORY_BODY_CAP_SETTINGS.toolResult, MEMORY_BODY_CAP_DEFAULTS.toolResult),
  }
}

const sha256 = (s: string) => crypto.createHash('sha256').update(s, 'utf8').digest('hex')

/**
 * Cap a (redacted) body. Messages keep the head; tool results keep the head and the
 * last MEMORY_TOOL_RESULT_TAIL chars. The hash is always of the FULL redacted body.
 */
export function capBody(body: string, kind: string, caps: MemoryBodyCaps): { body: string; truncated: boolean; sha: string | null } {
  if (!body) return { body: '', truncated: false, sha: null }
  const sha = sha256(body)
  const isTool = (TOOL_RESULT_KINDS as readonly string[]).includes(kind)
  const max = isTool ? caps.toolResult : caps.body
  if (body.length <= max) return { body, truncated: false, sha }
  if (!isTool) return { body: body.slice(0, max), truncated: true, sha }
  const marker = `\n…[${body.length - max} chars cut]…\n`
  const tail = body.slice(-MEMORY_TOOL_RESULT_TAIL)
  const head = body.slice(0, Math.max(0, max - MEMORY_TOOL_RESULT_TAIL - marker.length))
  return { body: head + marker + tail, truncated: true, sha }
}

// ── appendEvents ────────────────────────────────────────────────────────────

const ACTOR_TYPES = new Set<string>(MEMORY_ACTOR_TYPES)

function isoUtc(v: string, field: string): string {
  const t = Date.parse(v)
  if (typeof v !== 'string' || !v || Number.isNaN(t)) throw new Error(`memory-log: ${field} is not a valid time: ${JSON.stringify(v)}`)
  return new Date(t).toISOString()
}

function optInt(v: unknown, field: string): number | null {
  if (v === null || v === undefined) return null
  if (!Number.isSafeInteger(v)) throw new Error(`memory-log: ${field} must be an integer`)
  return v as number
}

interface PreparedEvent {
  uid: string; occurred_at: string; kind: string; actor_type: string; actor: string | null
  card_id: number | null; session_id: string | null; chat_lane: string | null; call_id: number | null
  decision_id: number | null; title: string; body: string; body_sha256: string | null
  body_truncated: number; raw_ref: string | null; meta: string; redactions: number; supersedes: number | null
}

function prepareEvent(ev: MemoryEventInput, ref: MemoryFileRef, caps: MemoryBodyCaps): PreparedEvent {
  if (!ev || typeof ev !== 'object') throw new Error('memory-log: event must be an object')
  if (typeof ev.uid !== 'string' || !ev.uid.trim() || ev.uid.length > 512) throw new Error('memory-log: uid is required (1-512 chars)')
  if (!isMemoryEventKind(ev.kind)) throw new Error(`memory-log: unknown event kind ${JSON.stringify(ev.kind)} (add it to MEMORY_EVENT_KINDS)`)
  if (!kindAllowedInFile(ev.kind, ref.kind)) {
    throw new Error(`memory-log: kind ${ev.kind} may not be written to a ${ref.kind} file (bot chats go to the person's file only)`)
  }
  if (!ACTOR_TYPES.has(ev.actor_type)) throw new Error(`memory-log: invalid actor_type ${JSON.stringify(ev.actor_type)}`)
  const counter = { n: 0 }
  const title = (redactString(ev.title ?? '', counter) ?? '').replace(/[\r\n]+/g, ' ').slice(0, 500)
  const capped = capBody(redactString(ev.body ?? '', counter) ?? '', ev.kind, caps)
  const meta = JSON.stringify(redactValue(ev.meta ?? {}, counter) ?? {})
  return {
    uid: ev.uid,
    occurred_at: isoUtc(ev.occurred_at, 'occurred_at'),
    kind: ev.kind,
    actor_type: ev.actor_type,
    actor: redactString(ev.actor, counter),
    card_id: optInt(ev.card_id, 'card_id'),
    session_id: redactString(ev.session_id, counter),
    chat_lane: redactString(ev.chat_lane, counter),
    call_id: optInt(ev.call_id, 'call_id'),
    decision_id: optInt(ev.decision_id, 'decision_id'),
    title,
    body: capped.body,
    body_sha256: capped.sha,
    body_truncated: capped.truncated ? 1 : 0,
    raw_ref: redactString(ev.raw_ref, counter),
    meta,
    redactions: counter.n,
    supersedes: optInt(ev.supersedes, 'supersedes'),
  }
}

const EVENT_COLUMNS = [
  'uid', 'occurred_at', 'kind', 'actor_type', 'actor', 'card_id', 'session_id', 'chat_lane', 'call_id',
  'decision_id', 'title', 'body', 'body_sha256', 'body_truncated', 'raw_ref', 'meta', 'redactions', 'supersedes',
] as const

// `ON CONFLICT(uid) DO NOTHING`, not `INSERT OR IGNORE`: OR IGNORE would also
// silently swallow a CHECK / NOT NULL / FK failure. Only a repeated uid is ignored.
const INSERT_EVENT_SQL =
  `INSERT INTO events (${EVENT_COLUMNS.join(', ')}) VALUES (${EVENT_COLUMNS.map(c => '@' + c).join(', ')}) ` +
  `ON CONFLICT(uid) DO NOTHING`

export interface AppendResult { id: number; inserted: boolean; uid: string }

function insertPrepared(db: Database.Database, rows: PreparedEvent[]): AppendResult[] {
  const ins = db.prepare(INSERT_EVENT_SQL)
  const byUid = db.prepare('SELECT id FROM events WHERE uid = ?')
  const exists = db.prepare('SELECT 1 FROM events WHERE id = ?')
  const out: AppendResult[] = []
  for (const row of rows) {
    if (row.supersedes !== null && !exists.get(row.supersedes)) {
      throw new Error(`memory-log: supersedes ${row.supersedes} names no event in this file`)
    }
    const r = ins.run(row)
    if (r.changes === 1) out.push({ id: Number(r.lastInsertRowid), inserted: true, uid: row.uid })
    else out.push({ id: (byUid.get(row.uid) as { id: number }).id, inserted: false, uid: row.uid })
  }
  return out
}

/**
 * Append events to ONE memory file, in one transaction. Every event is checked
 * (known kind, allowed in this file kind, valid actor and time) before anything
 * is written; one bad event writes nothing. A repeated uid returns the existing
 * id with `inserted: false` and changes nothing.
 *
 * `target`: a workspace slug, or a MemoryFileRef for a restricted / person file.
 */
export function appendEvents(target: string | MemoryFileRef, events: MemoryEventInput[]): AppendResult[] {
  const ref = toMemoryFileRef(target)
  if (!Array.isArray(events)) throw new Error('memory-log: events must be an array')
  if (events.length === 0) return []
  const caps = memoryBodyCaps()
  const rows = events.map(ev => prepareEvent(ev, ref, caps))
  const db = writerFor(ref)
  return db.transaction(() => insertPrepared(db, rows))()
}

// ── appendCall ──────────────────────────────────────────────────────────────

export interface AppendCallResult {
  file: MemoryFileRef
  call_id: number
  inserted: boolean
  segments: number
  event_id: number
}

const SIDES = new Set<string>(CALL_SIDES)

function offsetMs(at: string | null | undefined, start: number): number | null {
  if (!at) return null
  const t = Date.parse(at)
  return Number.isNaN(t) ? null : t - start
}

/**
 * Append one call (its row, every segment, its card links and a `call.recorded`
 * header event) in one transaction. A restricted call goes, whole, to
 * `<ws>.restricted.db`; anything else to `<ws>.db`. A call is fixed at ingest:
 * a repeated uid returns the existing call and writes nothing.
 */
export interface AppendCallOptions {
  /**
   * Extra keys for the `call.recorded` header event's meta, set by a SERVER caller
   * (the vault backfill marks `truncated_source`, `vault_path`). Never taken from an
   * intake body. The header's own keys (source, meeting_type, …) win on a clash.
   */
  headerMeta?: Record<string, unknown>
}

export function appendCall(workspace: string, call: NormalizedCall, opts: AppendCallOptions = {}): AppendCallResult {
  if (!call || typeof call !== 'object') throw new Error('memory-log: call must be an object')
  const visibility = call.visibility ?? 'workspace'
  const ref = toMemoryFileRef({ kind: visibility === 'restricted' ? 'restricted' : 'workspace', workspace })
  if (typeof call.uid !== 'string' || !call.uid.trim() || call.uid.length > 512) throw new Error('memory-log: call uid is required (1-512 chars)')
  if (typeof call.ingested_by !== 'string' || !call.ingested_by.trim()) throw new Error('memory-log: call ingested_by is required')
  if (!Array.isArray(call.segments)) throw new Error('memory-log: call segments must be an array')
  const startedAt = isoUtc(call.started_at, 'started_at')
  const startMs = Date.parse(startedAt)
  const endedAt = call.ended_at ? isoUtc(call.ended_at, 'ended_at') : null

  const counter = { n: 0 }
  const title = (redactString(call.title ?? '', counter) ?? '').replace(/[\r\n]+/g, ' ').slice(0, 500)
  const segments = call.segments.map(s => {
    if (!Number.isSafeInteger(s.seq) || s.seq < 0) throw new Error('memory-log: segment seq must be a non-negative integer')
    if (s.side && !SIDES.has(s.side)) throw new Error(`memory-log: invalid segment side ${JSON.stringify(s.side)}`)
    const segCount = { n: 0 }
    const text = redactString(String(s.text ?? ''), segCount) ?? ''
    counter.n += segCount.n
    return {
      seq: s.seq,
      speaker: s.speaker ?? null,
      speaker_label: s.speaker_label ?? null,
      side: s.side ?? null,
      start_ms: offsetMs(s.start, startMs),
      end_ms: offsetMs(s.end, startMs),
      text,
      redactions: segCount.n,
    }
  })
  const transcriptSha = segments.length ? sha256(segments.map(s => `${s.seq}\t${s.speaker ?? s.speaker_label ?? ''}\t${s.text}`).join('\n')) : null
  const cardIds = [...new Set((call.links?.card_ids ?? []).filter(n => Number.isSafeInteger(n) && n > 0))]
  const callRow = {
    uid: call.uid,
    source: call.source,
    title,
    started_at: startedAt,
    ended_at: endedAt,
    meeting_type: call.meeting_type,
    company: call.company ?? null,
    company_key: call.company_key ?? null,
    attendees: JSON.stringify(call.attendees ?? []),
    recording_url: redactString(call.recording_url, counter),
    source_url: redactString(call.source_url, counter),
    visibility,
    retention: call.retention || 'keep',
    consent_basis: redactString(call.consent_basis, counter),
    segment_count: segments.length,
    transcript_sha256: transcriptSha,
    ingested_by: call.ingested_by,
  }
  const caps = memoryBodyCaps()
  const db = writerFor(ref)
  return db.transaction((): AppendCallResult => {
    const ins = db.prepare(
      `INSERT INTO calls (uid, source, title, started_at, ended_at, meeting_type, company, company_key, attendees,
         recording_url, source_url, visibility, retention, consent_basis, segment_count, transcript_sha256, ingested_by)
       VALUES (@uid, @source, @title, @started_at, @ended_at, @meeting_type, @company, @company_key, @attendees,
         @recording_url, @source_url, @visibility, @retention, @consent_basis, @segment_count, @transcript_sha256, @ingested_by)
       ON CONFLICT(uid) DO NOTHING`,
    ).run(callRow)
    const headerUid = `call:${call.uid}`
    if (ins.changes === 0) {
      const existing = db.prepare('SELECT id, segment_count FROM calls WHERE uid = ?').get(call.uid) as { id: number; segment_count: number }
      const ev = db.prepare('SELECT id FROM events WHERE uid = ?').get(headerUid) as { id: number } | undefined
      return { file: ref, call_id: existing.id, inserted: false, segments: existing.segment_count, event_id: ev?.id ?? 0 }
    }
    const callId = Number(ins.lastInsertRowid)
    const segIns = db.prepare(
      `INSERT INTO call_segments (call_id, seq, speaker, speaker_label, side, start_ms, end_ms, text, redactions)
       VALUES (@call_id, @seq, @speaker, @speaker_label, @side, @start_ms, @end_ms, @text, @redactions)`,
    )
    for (const s of segments) segIns.run({ call_id: callId, ...s })
    const now = new Date().toISOString()
    const linkIns = db.prepare(`INSERT INTO call_links (call_id, action, card_id, value, by, at) VALUES (?, 'link', ?, NULL, ?, ?)`)
    for (const cardId of cardIds) linkIns.run(callId, cardId, call.ingested_by, now)

    const header = prepareEvent({
      uid: headerUid,
      occurred_at: startedAt,
      kind: 'call.recorded',
      actor_type: 'system',
      actor: call.ingested_by,
      call_id: callId,
      card_id: cardIds.length === 1 ? cardIds[0] : null,
      title,
      body: [call.company ? `Company: ${call.company}` : '', `Meeting type: ${call.meeting_type}`, `Segments: ${segments.length}`]
        .filter(Boolean).join('\n'),
      raw_ref: call.source_url ?? null,
      meta: { ...(opts.headerMeta ?? {}), source: call.source, meeting_type: call.meeting_type, company_key: call.company_key ?? null, visibility, card_ids: cardIds },
    }, ref, caps)
    const linkEvents = cardIds.map(cardId => prepareEvent({
      uid: `call:${call.uid}:link:${cardId}`,
      occurred_at: startedAt,
      kind: 'call.linked',
      actor_type: 'system',
      actor: call.ingested_by,
      call_id: callId,
      card_id: cardId,
      title: `Call linked to card #${cardId}`,
    }, ref, caps))
    const [h] = insertPrepared(db, [header, ...linkEvents])
    return { file: ref, call_id: callId, inserted: true, segments: segments.length, event_id: h.id }
  })()
}
